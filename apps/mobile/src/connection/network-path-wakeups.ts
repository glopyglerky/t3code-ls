interface NetworkState {
  readonly isConnected?: boolean;
}

interface NetworkSource {
  readonly addNetworkStateListener: (listener: (state: NetworkState) => void) => { remove(): void };
}

interface NativePathSource {
  readonly addListener?: (event: "networkPathChanged", listener: () => void) => { remove(): void };
}

export function subscribeNetworkPathWakeups(
  network: NetworkSource,
  wake: () => void,
  native?: NativePathSource | null,
) {
  let active = true;
  const notify = () => {
    if (active) wake();
  };
  const subscription = network.addNetworkStateListener((state) => {
    // Network callbacks also report Wi-Fi changes and recovery to the same interface type.
    if (state.isConnected === true) notify();
  });
  const nativeSubscription = native?.addListener?.("networkPathChanged", notify);
  return () => {
    active = false;
    subscription.remove();
    nativeSubscription?.remove();
  };
}

interface ConnectivitySource extends NetworkSource {
  readonly getNetworkStateAsync: () => Promise<NetworkState>;
}

interface AppStateSource {
  readonly addEventListener: (
    event: "change",
    listener: (state: string) => void,
  ) => { remove(): void };
}

export function subscribeNetworkConnectivity(
  network: ConnectivitySource,
  application: AppStateSource,
  publish: (state: NetworkState) => void,
  native?: NativePathSource | null,
) {
  let active = true;
  let revision = 0;
  const refresh = () => {
    if (!active) return;
    const requestedAt = ++revision;
    // Native notifications also fire on foregrounding; read the actual current state.
    void network
      .getNetworkStateAsync()
      .then((current) => {
        if (active && revision === requestedAt) publish(current);
      })
      .catch(() => undefined);
  };
  const networkSubscription = network.addNetworkStateListener((state) => {
    if (!active) return;
    // A newer path event supersedes any snapshot already in flight.
    revision += 1;
    publish(state);
  });
  const appStateSubscription = application.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  const nativeSubscription = native?.addListener?.("networkPathChanged", refresh);
  return () => {
    active = false;
    networkSubscription.remove();
    appStateSubscription.remove();
    nativeSubscription?.remove();
  };
}
