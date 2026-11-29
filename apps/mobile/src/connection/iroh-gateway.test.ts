import { describe, expect, it, vi } from "vite-plus/test";
import { createIrohGatewayPool, type GatewayPeer, type GatewayTarget } from "./iroh-gateway";

const first = {
  endpoint: "first",
  environment: "A",
  relay: null,
  addresses: [],
} satisfies GatewayPeer;
const second = {
  endpoint: "second",
  environment: "B",
  relay: null,
  addresses: [],
} satisfies GatewayPeer;

function fakeNative() {
  return {
    prepareGateway: vi.fn(async (endpoint: string) => ({
      handle: endpoint,
      targets: [first, second] as ReadonlyArray<GatewayTarget>,
    })),
    refreshGateway: vi.fn(async (_handle: string): Promise<ReadonlyArray<GatewayTarget>> => [
      first,
      second,
    ]),
    openGatewayTarget: vi.fn(async (handle: string, endpoint: string, _environment: string) => ({
      handle: handle + "/" + endpoint,
      port: "1234",
    })),
    closeGateway: vi.fn(async (_handle: string) => undefined),
    close: vi.fn(async (_handle: string) => undefined),
  };
}

describe("mobile Iroh gateway", () => {
  it("shares the admitted gateway and switches only after gateway health fails", async () => {
    const native = fakeNative();
    const pool = createIrohGatewayPool(native, () => 0);
    await pool.configure([first, second]);

    await expect(pool.open(first)).resolves.toMatchObject({ handle: "first/first" });
    await expect(pool.open(second)).resolves.toMatchObject({ handle: "first/second" });
    await expect(
      pool.open({ endpoint: second.endpoint, environment: "wrong" }),
    ).resolves.toBeUndefined();
    expect(native.prepareGateway).toHaveBeenCalledTimes(1);

    native.openGatewayTarget.mockRejectedValueOnce(new Error("a target failed"));
    await expect(pool.open(first)).resolves.toBeUndefined();
    await pool.refresh(true);
    await expect(pool.open(second)).resolves.toMatchObject({ handle: "first/second" });
    expect(native.closeGateway).not.toHaveBeenCalled();

    native.refreshGateway.mockRejectedValueOnce(new Error("gateway lost"));
    await pool.refresh(true);
    expect(native.closeGateway).toHaveBeenCalledExactlyOnceWith("first");
    expect(native.prepareGateway.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      "first",
      "second",
    ]);
    await expect(pool.open(first)).resolves.toMatchObject({ handle: "second/first" });
    await expect(pool.open(second)).resolves.toMatchObject({ handle: "second/second" });
  });

  it("uses direct fallback when none respond and upgrades only admitted matches", async () => {
    const native = fakeNative();
    native.prepareGateway.mockRejectedValue(new Error("offline"));
    const pool = createIrohGatewayPool(native, () => 0);
    await pool.configure([first, second]);
    await expect(pool.open(second)).resolves.toBeUndefined();
    pool.trackFallback("fallback-first", first);
    pool.trackFallback("fallback-second", second);

    native.prepareGateway.mockResolvedValue({
      handle: "first",
      targets: [first, { endpoint: second.endpoint, environment: "wrong" }],
    });
    await pool.refresh(true);

    expect(native.close).toHaveBeenCalledExactlyOnceWith("fallback-first");
    await expect(pool.open(first)).resolves.toMatchObject({ handle: "first/first" });
    await expect(pool.open(second)).resolves.toBeUndefined();
  });

  it("discards a gateway that responds after its saved route was removed", async () => {
    const native = fakeNative();
    const reply = Promise.withResolvers<Awaited<ReturnType<typeof native.prepareGateway>>>();
    native.prepareGateway.mockReturnValueOnce(reply.promise);
    const pool = createIrohGatewayPool(native, () => 0);
    const initial = pool.configure([first, second]);
    const changed = pool.configure([second]);
    reply.resolve({ handle: "stale", targets: [first, second] });
    await Promise.all([initial, changed]);

    expect(native.closeGateway).toHaveBeenCalledExactlyOnceWith("stale");
    await expect(pool.open(first)).resolves.toBeUndefined();
    await expect(pool.open(second)).resolves.toMatchObject({ handle: "second/second" });
  });
});
