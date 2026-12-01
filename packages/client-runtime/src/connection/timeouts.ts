// Iroh may recover its relay while HTTP is waiting on the local forwarder.
export const IROH_REQUEST_TIMEOUT_MS = 45_000;
export const IROH_SETUP_TIMEOUT_MS = 60_000 + 2 * IROH_REQUEST_TIMEOUT_MS;
