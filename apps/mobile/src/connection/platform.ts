import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Clock from "effect/Clock";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import * as Network from "expo-network";
import { AppState, Platform } from "react-native";

import { authClientMetadata } from "../lib/authClientMetadata";
import * as Runtime from "../lib/runtime";
import * as MobileStorage from "../persistence/mobile-storage";
import { appAtomRegistry } from "../state/atom-registry";
import { mobileApplicationActiveWakeup } from "./app-state-wakeups";
import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";
import * as ConnectionStorage from "./storage";
import { irohGateway } from "./iroh-gateway-platform";
import { subscribeNetworkConnectivity, subscribeNetworkPathWakeups } from "./network-path-wakeups";

function networkStatus(state: Network.NetworkState): "unknown" | "offline" | "online" {
  if (state.isConnected === false) {
    return "offline";
  }
  if (state.isConnected === true) {
    return "online";
  }
  return "unknown";
}

const layerConnectivity = Connectivity.layer({
  status: Effect.tryPromise({
    try: () => Network.getNetworkStateAsync(),
    catch: () => undefined,
  }).pipe(
    Effect.match({
      onFailure: () => "unknown" as const,
      onSuccess: networkStatus,
    }),
  ),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        subscribeNetworkConnectivity(
          Network,
          AppState,
          (state) => Queue.offerUnsafe(queue, networkStatus(state)),
          nativeIroh?.networkChanged === undefined ? null : nativeIroh,
        ),
      ),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.asVoid),
  ),
});

/** Wake connections on network path changes; online/offline misses Wi-Fi-to-cellular moves. */
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      subscribeNetworkPathWakeups(
        Network,
        () => {
          void irohGateway?.refresh(true);
          Queue.offerUnsafe(queue, "network-changed");
        },
        nativeIroh?.networkChanged === undefined ? null : nativeIroh,
      ),
    ),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

const layerWakeups = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      Stream.callback<"application-active-probe" | "application-active-long">((queue) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            let backgroundedAtMs = AppState.currentState === "background" ? nowMs : null;
            return AppState.addEventListener("change", (state) => {
              if (state === "background") {
                backgroundedAtMs = Date.now();
                return;
              }
              if (state === "active") {
                const wakeup = mobileApplicationActiveWakeup(backgroundedAtMs, Date.now());
                if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
                backgroundedAtMs = null;
              }
            });
          }),
          (subscription) => Effect.sync(() => subscription.remove()),
        ).pipe(Effect.asVoid),
      ),
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
      networkPathChanges,
    ],
    { concurrency: "unbounded" },
  ),
});

interface NativeIrohModule {
  readonly deviceEndpointId: () => Promise<string>;
  readonly networkChanged?: () => Promise<void>;
  readonly addListener?: (event: "networkPathChanged", listener: () => void) => { remove(): void };
  readonly connectionRetryDelay?: (
    failureCount: number,
    random: number,
    firstLoss: boolean,
  ) => number | null;
  readonly open: (
    endpoint: string,
    addresses: ReadonlyArray<string>,
    relay: string | null,
  ) => Promise<{
    readonly handle: string;
    readonly port: string;
  }>;
  readonly close: (handle: string) => Promise<void>;
}

const nativeIroh =
  Platform.OS === "ios" && typeof requireOptionalNativeModule === "function"
    ? requireOptionalNativeModule<NativeIrohModule>("T3Iroh")
    : null;

export const readIrohDeviceId =
  nativeIroh !== null && typeof nativeIroh.deviceEndpointId === "function"
    ? () => nativeIroh.deviceEndpointId()
    : undefined;

const layerCapabilities = Layer.effectContext(
  Effect.gen(function* () {
    const storage = yield* MobileStorage.MobileStorage;
    return Context.make(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.sync(() =>
          Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
        ),
        clerkToken: Effect.gen(function* () {
          const session = appAtomRegistry.get(managedRelaySessionAtom);
          if (session === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: m(
                msg("Sign in to {product} to connect this environment.", { product: "T3 Connect" }),
              ),
            });
          }
          const token = yield* session.readClerkToken().pipe(
            Effect.mapError(
              (error) =>
                new ConnectionTransientError({
                  reason: "network",
                  detail: error.message,
                }),
            ),
          );
          if (token === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: m(msg("The {product} session is unavailable.", { product: "T3 Connect" })),
            });
          }
          return token;
        }),
      }),
    ).pipe(
      Context.add(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.succeedNone,
        }),
      ),
      Context.add(ClientCapabilities.AnalyticsDevice, {
        id: storage.loadOrCreateAnalyticsDeviceId.pipe(Effect.option),
      }),
      Context.add(
        ClientCapabilities.RelayDeviceIdentity,
        ClientCapabilities.RelayDeviceIdentity.of({
          deviceId: storage.loadOrCreateAgentAwarenessDeviceId.pipe(
            Effect.mapError(
              (cause) =>
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: m(
                    msg("Could not load the mobile device identity: {cause}", {
                      cause: String(cause),
                    }),
                  ),
                }),
            ),
            Effect.asSome,
          ),
        }),
      ),
      Context.add(
        ClientCapabilities.ConnectionRetryDelay,
        (failures, random, firstLoss) =>
          nativeIroh?.connectionRetryDelay?.(failures, random, firstLoss) ?? null,
      ),
      Context.add(ClientCapabilities.IrohTransport, {
        available: nativeIroh !== null,
        open: (peer, options) => {
          const module = nativeIroh;
          const unavailable = () =>
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: m(msg("The Iroh tunnel is unavailable on this device.")),
            });
          if (module === null) return Effect.fail(unavailable());
          const target =
            options?.directOnly || options === undefined
              ? undefined
              : { endpoint: peer.endpointId, environment: options.expectedEnvironmentId };
          return Effect.acquireRelease(
            Effect.tryPromise({
              try: async () => {
                const canUpgrade = target !== undefined && !irohGateway?.covers(target);
                const gatewayLease =
                  target === undefined ? undefined : await irohGateway?.open(target);
                if (gatewayLease !== undefined)
                  return { ...gatewayLease, viaGateway: true as const };

                const direct = await module.open(peer.endpointId, peer.addresses, peer.relay);
                if (canUpgrade && target !== undefined)
                  irohGateway?.trackFallback(direct.handle, target);
                return direct;
              },
              catch: unavailable,
            }),
            (lease) =>
              Effect.promise(() => {
                irohGateway?.forgetFallback(lease.handle);
                return module.close(lease.handle).catch(() => undefined);
              }),
          ).pipe(
            Effect.flatMap((lease) => {
              const port = Number(lease.port);
              return Number.isInteger(port) && port > 0 && port <= 65535
                ? Effect.succeed({
                    httpBaseUrl: `http://127.0.0.1:${port}`,
                    wsBaseUrl: `ws://127.0.0.1:${port}`,
                    ...("viaGateway" in lease ? { viaGateway: true as const } : {}),
                  })
                : Effect.fail(unavailable());
            }),
          );
        },
      }),
      Context.add(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: authClientMetadata(Constants.expoConfig?.version),
        }),
      ),
      Context.add(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                detail: m(
                  msg("{feature} environments are only available in the desktop app.", {
                    feature: "SSH",
                  }),
                ),
              }),
            ),
          ),
          prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                detail: m(
                  msg("{feature} environments are only available in the desktop app.", {
                    feature: "SSH",
                  }),
                ),
              }),
            ),
          ),
          disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
            () => Effect.void,
          ),
        }),
      ),
    );
  }),
);

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.empty,
  }),
);

const layerProvidedConnectionStorage = ConnectionStorage.layer.pipe(Layer.provide(Runtime.layer));
const layerProvidedCapabilities = layerCapabilities.pipe(Layer.provide(Runtime.layer));

type ConnectionPlatformLayerSource =
  | typeof layerProvidedConnectionStorage
  | typeof Runtime.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerProvidedCapabilities
  | typeof layerPlatformConnectionSource
  | typeof EnvironmentOwnedDataCleanup.layer;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  layerProvidedConnectionStorage,
  Runtime.layer,
  layerConnectivity,
  layerWakeups,
  layerProvidedCapabilities,
  layerPlatformConnectionSource,
  EnvironmentOwnedDataCleanup.layer,
);
