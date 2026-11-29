import { expect, it } from "vite-plus/test";
import { subscribeNetworkConnectivity, subscribeNetworkPathWakeups } from "./network-path-wakeups";

it("wakes recovery when a path changes without changing the interface type", () => {
  let record = (_state: { isConnected: boolean; type: string }) => {};
  const wakeups: Array<string> = [];
  let nativePathChanged = () => {};
  const stop = subscribeNetworkPathWakeups(
    {
      addNetworkStateListener: (listener) => {
        record = listener;
        return { remove() {} };
      },
    },
    () => wakeups.push("network-changed"),
    {
      addListener: (_event, listener) => {
        nativePathChanged = listener;
        return { remove() {} };
      },
    },
  );
  record({ isConnected: true, type: "WIFI" });
  expect(wakeups).toHaveLength(1);
  record({ isConnected: false, type: "NONE" });
  expect(wakeups).toHaveLength(1);
  record({ isConnected: true, type: "WIFI" });
  expect(wakeups).toHaveLength(2);
  record({ isConnected: true, type: "CELLULAR" });
  expect(wakeups).toHaveLength(3);
  nativePathChanged();
  expect(wakeups).toHaveLength(4);
  stop();
  record({ isConnected: true, type: "WIFI" });
  nativePathChanged();
  expect(wakeups).toHaveLength(4);
});

type NetworkState = { isConnected?: boolean };

function connectivityHarness() {
  let networkChanged = (_state: NetworkState) => {};
  let applicationChanged = (_state: string) => {};
  let nativePathChanged = () => {};
  const snapshots: Array<{
    resolve: (state: NetworkState) => void;
    reject: (error: unknown) => void;
  }> = [];
  const published: Array<boolean | undefined> = [];
  const removed = { network: 0, application: 0, native: 0 };
  const stop = subscribeNetworkConnectivity(
    {
      addNetworkStateListener: (listener) => {
        networkChanged = listener;
        return {
          remove: () => {
            removed.network += 1;
          },
        };
      },
      getNetworkStateAsync: () =>
        new Promise<NetworkState>((resolve, reject) => {
          snapshots.push({ resolve, reject });
        }),
    },
    {
      addEventListener: (_event, listener) => {
        applicationChanged = listener;
        return {
          remove: () => {
            removed.application += 1;
          },
        };
      },
    },
    (state) => published.push(state.isConnected),
    {
      addListener: (_event, listener) => {
        nativePathChanged = listener;
        return {
          remove: () => {
            removed.native += 1;
          },
        };
      },
    },
  );
  const snapshot = (index: number) => {
    const pending = snapshots[index];
    if (pending === undefined) throw new Error(`No connectivity snapshot at ${index}`);
    return pending;
  };
  return {
    published,
    removed,
    snapshots,
    stop,
    snapshot,
    networkChanged: (state: NetworkState) => networkChanged(state),
    applicationChanged: (state: string) => applicationChanged(state),
    nativePathChanged: () => nativePathChanged(),
  };
}

it("publishes recovered connectivity from a native path event when Expo misses the return", async () => {
  const source = connectivityHarness();
  source.networkChanged({ isConnected: false });
  source.nativePathChanged();
  expect(source.snapshots).toHaveLength(1);
  source.snapshot(0).resolve({ isConnected: true });
  await Promise.resolve();
  expect(source.published).toEqual([false, true]);
  source.stop();
});

it("keeps offline truth when foreground and native notifications have no connection", async () => {
  const source = connectivityHarness();
  source.networkChanged({ isConnected: false });
  source.applicationChanged("background");
  expect(source.snapshots).toHaveLength(0);
  source.applicationChanged("active");
  source.snapshot(0).resolve({ isConnected: false });
  await Promise.resolve();
  source.nativePathChanged();
  source.snapshot(1).resolve({ isConnected: false });
  await Promise.resolve();
  expect(source.published).toEqual([false, false, false]);
  source.stop();
});

it.each([false, true])(
  "does not replace a newer Expo state (%s) with an older snapshot",
  async (isConnected) => {
    const source = connectivityHarness();
    source.nativePathChanged();
    source.networkChanged({ isConnected });
    source.snapshot(0).resolve({ isConnected: !isConnected });
    await Promise.resolve();
    expect(source.published).toEqual([isConnected]);
    source.stop();
  },
);

it("ignores an earlier snapshot that completes after the latest refresh", async () => {
  const source = connectivityHarness();
  source.nativePathChanged();
  source.applicationChanged("active");
  source.snapshot(1).resolve({ isConnected: true });
  await Promise.resolve();
  source.snapshot(0).resolve({ isConnected: false });
  await Promise.resolve();
  expect(source.published).toEqual([true]);
  source.stop();
});

it("ignores pending snapshots and queued callbacks after the subscription closes", async () => {
  const source = connectivityHarness();
  source.nativePathChanged();
  source.stop();
  source.snapshot(0).resolve({ isConnected: true });
  source.networkChanged({ isConnected: false });
  source.applicationChanged("active");
  source.nativePathChanged();
  await Promise.resolve();
  expect(source.published).toEqual([]);
  expect(source.snapshots).toHaveLength(1);
  expect(source.removed).toEqual({ network: 1, application: 1, native: 1 });
});

it("retains the last known state on read failure and recovers on the next path event", async () => {
  const source = connectivityHarness();
  source.networkChanged({ isConnected: false });
  source.nativePathChanged();
  source.snapshot(0).reject(new Error("Network state unavailable"));
  await Promise.resolve();
  await Promise.resolve();
  expect(source.published).toEqual([false]);
  source.nativePathChanged();
  source.snapshot(1).resolve({ isConnected: true });
  await Promise.resolve();
  expect(source.published).toEqual([false, true]);
  source.stop();
});
