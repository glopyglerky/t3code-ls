import type { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { createIrohGatewayPool, type GatewayNative, type GatewayPeer } from "./iroh-gateway";

const native =
  Platform.OS === "ios" && typeof requireOptionalNativeModule === "function"
    ? requireOptionalNativeModule<GatewayNative>("T3Iroh")
    : null;

export const irohGateway =
  native !== null && typeof native.prepareGateway === "function"
    ? createIrohGatewayPool(native)
    : undefined;

export function configureIrohGateways(catalog: ConnectionCatalogDocument) {
  if (irohGateway === undefined) return Promise.resolve();
  const registered = new Set(
    catalog.targets.flatMap((target) =>
      target._tag === "BearerConnectionTarget" &&
      !catalog.disabledEnvironmentIds.includes(target.environmentId)
        ? [target.connectionId]
        : [],
    ),
  );
  const credentials = new Set(catalog.credentials.map((entry) => entry.connectionId));
  const peers: GatewayPeer[] = [];
  for (const profile of catalog.profiles) {
    if (
      profile._tag !== "BearerConnectionProfile" ||
      profile.iroh === undefined ||
      profile.learned === true ||
      !registered.has(profile.connectionId) ||
      !credentials.has(profile.connectionId)
    )
      continue;
    if (peers.some((peer) => peer.endpoint === profile.iroh?.endpointId)) continue;
    peers.push({
      endpoint: profile.iroh.endpointId,
      environment: profile.environmentId,
      addresses: profile.iroh.addresses,
      relay: profile.iroh.relay,
    });
  }
  return irohGateway.configure(peers);
}
