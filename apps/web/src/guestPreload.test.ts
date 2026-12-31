import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { getRouter } from "./router";
import "./routes/pair";

type Gate = { status: string };
type PairOptions = {
  beforeLoad: (input: { context: { authGateState: Gate } }) => Promise<unknown>;
  component: () => unknown;
};

const captured = vi.hoisted<{ pair?: PairOptions; page: { authGateState: Gate } }>(() => ({
  page: { authGateState: { status: "guest" } },
}));

vi.mock("./routeTree.gen", async () => {
  const { createRootRoute } = await import("@tanstack/react-router");
  return { routeTree: createRootRoute() };
});

vi.mock("./components/auth/PairingRouteSurface", () => ({
  HostedPairingRouteSurface: () => null,
  PairingPendingSurface: () => null,
  PairingRouteSurface: () => null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: (path: string) => (options: PairOptions) => {
      if (path === "/pair") captured.pair = options;
      return { useRouteContext: () => captured.page };
    },
    useRouter: () => ({}),
  };
});

function pairOptions() {
  if (!captured.pair) throw new Error("Pair route did not register");
  return captured.pair;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("guest link preloads", () => {
  it.each([
    ["/guest?token=example", false],
    ["/", "intent"],
    ["/pair", "intent"],
    ["/guestbook", "intent"],
  ] as const)("chooses the preload policy for %s", (path, preload) => {
    vi.stubGlobal("window", { location: new URL(path, "https://example.test") });
    const history = createMemoryHistory({ initialEntries: [path] });
    const router = getRouter(history);
    expect(router.options.defaultPreload).toBe(preload);
  });

  it("ends a guest preload at /pair without redirecting or mounting pairing", async () => {
    const route = pairOptions();
    await expect(route.beforeLoad({ context: captured.page })).resolves.toEqual(captured.page);
    expect(route.component()).toBeNull();
  });

  it.each(["authenticated", "hosted-static"])("still redirects %s users home", async (status) => {
    const enter = pairOptions().beforeLoad({ context: { authGateState: { status } } });
    await expect(enter).rejects.toMatchObject({ options: { to: "/", replace: true } });
  });

  it("keeps the hosted pairing request in the pairing flow", async () => {
    const context = { authGateState: { status: "hosted-pairing" } };
    await expect(pairOptions().beforeLoad({ context })).resolves.toEqual(context);
  });
});
