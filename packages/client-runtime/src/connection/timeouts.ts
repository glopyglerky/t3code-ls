import type { ConnectionTarget } from "./model.ts";

// A saved loopback address can be a forward over a cellular or relay path.
// Connection identity, rather than the address spelling, selects its budget.
export const isConfiguredRemoteTarget = (target: ConnectionTarget): boolean =>
  target._tag !== "PrimaryConnectionTarget";

export const REMOTE_REQUEST_TIMEOUT_MS = 45_000;
// Descriptor, token renewal, socket ticket, and socket opening can be serial.
export const REMOTE_SETUP_TIMEOUT_MS = 4 * REMOTE_REQUEST_TIMEOUT_MS;
export const REMOTE_RETRY_MAX_DELAY_MS = 5_000;
