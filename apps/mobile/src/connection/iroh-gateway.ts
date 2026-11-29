export interface GatewayTarget {
  readonly endpoint: string;
  readonly environment: string;
}

export interface GatewayPeer extends GatewayTarget {
  readonly addresses: ReadonlyArray<string>;
  readonly relay: string | null;
}

export interface GatewayLease {
  readonly handle: string;
  readonly port: string;
}

export interface GatewayNative {
  readonly prepareGateway: (
    endpoint: string,
    addresses: ReadonlyArray<string>,
    relay: string | null,
  ) => Promise<{ readonly handle: string; readonly targets: ReadonlyArray<GatewayTarget> }>;
  readonly refreshGateway: (handle: string) => Promise<ReadonlyArray<GatewayTarget>>;
  readonly openGatewayTarget: (
    handle: string,
    endpoint: string,
    environment: string,
  ) => Promise<GatewayLease>;
  readonly closeGateway: (handle: string) => Promise<void>;
  readonly close: (handle: string) => Promise<void>;
}

const PROBE_INTERVAL_MS = 5_000;

const sameTarget = (left: GatewayTarget, right: GatewayTarget) =>
  left.endpoint === right.endpoint && left.environment === right.environment;

interface SelectedGateway {
  readonly peer: GatewayPeer;
  readonly handle: string;
  readonly targets: ReadonlyArray<GatewayTarget>;
}

export function createIrohGatewayPool(native: GatewayNative, now: () => number = Date.now) {
  let peers: ReadonlyArray<GatewayPeer> = [];
  let revision = 0;
  let preferred: GatewayPeer | undefined;
  let selected: SelectedGateway | undefined;
  let nextProbeAt = 0;
  let probing: Promise<void> | undefined;
  const fallbacks = new Map<string, GatewayTarget>();

  const knownTargets = (targets: ReadonlyArray<GatewayTarget>) =>
    targets.filter((target) => peers.some((peer) => sameTarget(peer, target)));

  const covers = (target: GatewayTarget) =>
    selected !== undefined &&
    peers.some((peer) => selected !== undefined && sameTarget(peer, selected.peer)) &&
    peers.some((peer) => sameTarget(peer, target)) &&
    selected.targets.some((allowed) => sameTarget(allowed, target));

  const migrateFallbacks = () => {
    for (const [handle, target] of fallbacks) {
      if (!covers(target)) continue;
      fallbacks.delete(handle);
      void native.close(handle).catch(() => undefined);
    }
  };

  const retire = async () => {
    const previous = selected;
    selected = undefined;
    if (previous !== undefined) await native.closeGateway(previous.handle).catch(() => undefined);
  };

  const probe = async (atRevision: number) => {
    let failed: GatewayPeer | undefined;
    if (selected !== undefined) {
      const existing = selected;
      if (peers.some((peer) => sameTarget(peer, existing.peer))) {
        const listed = await native.refreshGateway(existing.handle).catch(() => []);
        if (atRevision !== revision) return;
        const targets = knownTargets(listed);
        if (targets.length > 0) {
          selected = { ...existing, targets };
          migrateFallbacks();
          return;
        }
      }
      failed = existing.peer;
      await retire();
    }
    const eligible = peers.filter((peer) => preferred !== undefined && sameTarget(peer, preferred));
    const candidates = [
      ...eligible,
      ...peers.filter((peer) => !eligible.some((candidate) => sameTarget(candidate, peer))),
    ];
    for (const peer of candidates) {
      if (atRevision !== revision) return;
      if (failed !== undefined && sameTarget(peer, failed)) continue;
      const result = await native
        .prepareGateway(peer.endpoint, peer.addresses, peer.relay)
        .catch(() => undefined);
      if (result === undefined) continue;
      const targets = knownTargets(result.targets);
      if (atRevision === revision && targets.length > 0) {
        preferred = peer;
        selected = { peer, handle: result.handle, targets };
        migrateFallbacks();
        return;
      }
      await native.closeGateway(result.handle).catch(() => undefined);
    }
  };

  const refresh = (force = false): Promise<void> => {
    if (probing !== undefined) return probing;
    if (!force && now() < nextProbeAt) return Promise.resolve();
    const atRevision = revision;
    probing = probe(atRevision).finally(() => {
      probing = undefined;
      nextProbeAt = now() + PROBE_INTERVAL_MS;
      if (atRevision !== revision) return refresh(true);
    });
    return probing;
  };

  const configure = (knownPeers: ReadonlyArray<GatewayPeer>) => {
    if (JSON.stringify(peers) === JSON.stringify(knownPeers)) return probing ?? Promise.resolve();
    peers = knownPeers;
    revision += 1;
    return refresh(true);
  };

  return {
    configure,
    refresh,
    covers,
    trackFallback(handle: string, target: GatewayTarget) {
      fallbacks.set(handle, target);
      migrateFallbacks();
    },
    forgetFallback(handle: string) {
      fallbacks.delete(handle);
    },
    async open(target: GatewayTarget) {
      void refresh();
      const gateway = selected;
      if (gateway === undefined || !covers(target)) return undefined;
      const lease = await native
        .openGatewayTarget(gateway.handle, target.endpoint, target.environment)
        .catch(() => undefined);
      if (lease === undefined) return undefined;
      if (selected?.handle !== gateway.handle || !covers(target)) {
        await native.close(lease.handle).catch(() => undefined);
        return undefined;
      }
      return lease;
    },
  };
}
