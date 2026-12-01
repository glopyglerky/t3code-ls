import { describe, expect, it } from "@effect/vitest";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  type ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  registerConnectionInCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

const gateway = vi.hoisted(() => ({
  configure: vi.fn(async (_catalog: ConnectionCatalogDocument): Promise<void> => undefined),
}));

vi.mock("./iroh-gateway-platform", () => ({
  configureIrohGateways: async (catalog: ConnectionCatalogDocument) => gateway.configure(catalog),
}));

import { CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY, make } from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values };
}

describe("mobile connection catalog storage", () => {
  it.effect("loads and updates saved routes while gateway discovery is pending", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("slow-gateway-environment");
      const connectionId = "slow-gateway-connection";
      const saved = registerConnectionInCatalog(
        EMPTY_CONNECTION_CATALOG_DOCUMENT,
        new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId,
            connectionId,
            label: "Slow gateway",
          }),
          profile: new BearerConnectionProfile({
            environmentId,
            connectionId,
            label: "Slow gateway",
            httpBaseUrl: "http://127.0.0.1:1",
            wsBaseUrl: "ws://127.0.0.1:1",
            iroh: {
              endpointId: "ab".repeat(32),
              addresses: [],
              relay: "https://relay.example.test",
            },
          }),
          credential: new BearerConnectionCredential({ token: "saved-token" }),
        }),
      );
      const memory = makeStorage({ [CONNECTION_CATALOG_KEY]: JSON.stringify(saved) });
      const pending = Promise.withResolvers<void>();
      gateway.configure.mockClear();
      gateway.configure.mockReturnValueOnce(pending.promise);
      yield* Effect.addFinalizer(() => Effect.sync(() => pending.resolve()));
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const access = yield* Effect.gen(function* () {
        const initial = yield* catalog.read;
        yield* catalog.update((document) => ({
          ...document,
          disabledEnvironmentIds: [environmentId],
        }));
        return { initial, updated: yield* catalog.read };
      }).pipe(Effect.timeout("1 second"), Effect.exit, Effect.forkScoped);

      yield* TestClock.adjust("1 second");

      expect(gateway.configure).toHaveBeenCalledWith(saved);
      expect(yield* Fiber.join(access)).toMatchObject({
        _tag: "Success",
        value: {
          initial: saved,
          updated: { ...saved, disabledEnvironmentIds: [environmentId] },
        },
      });
      expect(JSON.parse(memory.values.get(CONNECTION_CATALOG_KEY) ?? "null")).toMatchObject({
        disabledEnvironmentIds: [environmentId],
      });
    }),
  );

  it.effect("keeps saved routes usable when background gateway discovery fails", () =>
    Effect.gen(function* () {
      const memory = makeStorage({});
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const discovery = Promise.withResolvers<void>();
      gateway.configure.mockReturnValueOnce(discovery.promise);
      expect(yield* catalog.read).toEqual(EMPTY_CONNECTION_CATALOG_DOCUMENT);
      discovery.reject(new Error("gateway discovery failed"));
      yield* Effect.promise(() => discovery.promise.catch(() => undefined));

      const refresh = Promise.withResolvers<void>();
      gateway.configure.mockReturnValueOnce(refresh.promise);
      yield* catalog.update((document) => document);
      refresh.reject(new Error("gateway refresh failed"));
      yield* Effect.promise(() => refresh.promise.catch(() => undefined));
      expect(yield* catalog.read).toEqual(EMPTY_CONNECTION_CATALOG_DOCUMENT);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
    }),
  );

  it.effect("recovers from a corrupt current catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY]);
    }),
  );

  it.effect("replaces and removes a corrupt legacy catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({ connections: [{ invalid: true }] }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([LEGACY_CONNECTIONS_KEY]);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
    }),
  );

  it.effect("falls back to valid legacy data when the current catalog is corrupt", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
          connections: [
            {
              environmentId: "legacy-environment",
              environmentLabel: "Legacy",
              pairingUrl: "https://legacy.example.test/pair",
              displayUrl: "https://legacy.example.test",
              httpBaseUrl: "https://legacy.example.test",
              wsBaseUrl: "wss://legacy.example.test",
              bearerToken: "legacy-token",
              authenticationMethod: "bearer",
            },
          ],
        }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toHaveLength(1);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY]);

      yield* catalog.update((document) => document);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
      expect(memory.values.has(LEGACY_CONNECTIONS_KEY)).toBe(false);
    }),
  );
});
