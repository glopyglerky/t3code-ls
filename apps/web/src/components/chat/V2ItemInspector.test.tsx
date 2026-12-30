import { EnvironmentId, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { V2ItemInspector } from "./V2ItemInspector";

const state = vi.hoisted(() => ({
  detail: vi.fn(),
  stream: vi.fn(),
  streaming: true,
}));

vi.mock("../../state/queries", () => ({ useTurnItemDetail: state.detail }));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      ["test-env", { environment: { capabilities: { commandOutputStreaming: state.streaming } } }],
    ]),
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { v2: { commandOutput: state.stream } },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (data: unknown) => ({ data, error: null }),
}));
vi.mock("../../hooks/useTheme", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
vi.mock("./ShellCommandBlock", () => ({
  ShellCommandBlock: ({ command }: { command: string }) => command,
}));
vi.mock("../ChatMarkdown", () => ({ default: () => null }));
vi.mock("./ChatMarkdownMedia", () => ({ ChatMarkdownAssetImage: () => "image" }));
vi.mock("./externalLinkContextMenu", () => ({}));
vi.mock("../../lib/syntaxHighlighting", () => ({}));
vi.mock("../../lib/diffRendering", () => ({}));

const row = makeStreamingTimelineFixture().visibleTurnItems[1]!;
function render(item: OrchestrationV2ProjectedTurnItem["item"]) {
  return renderToStaticMarkup(
    <V2ItemInspector
      environmentId={EnvironmentId.make("test-env")}
      projectedItem={{ ...row, item }}
    />,
  );
}
if (row.item.type !== "command_execution") throw new Error("Expected a command fixture");
const command = {
  ...row.item,
  type: "command_execution" as const,
  status: "completed" as const,
  input: "pwd",
  output: undefined,
  exitCode: 0,
  outputOmitted: true,
};

describe("expanded retained output", () => {
  beforeEach(() => {
    state.detail.mockReset().mockReturnValue({ data: null, error: null, isPending: false });
    state.stream.mockReset();
    state.streaming = true;
  });

  it("does not subscribe or show cached output after the item expires", () => {
    state.detail.mockReturnValue({ data: { item: { ...command, output: "stale body" } } });
    const html = render({ ...command, outputExpired: true, savedOutputPath: "/stale" });
    expect(html).toContain("Tool output expired.");
    expect(html).not.toContain("stale");
    expect(html).not.toContain("Copy log path");
    expect(state.detail).toHaveBeenCalledWith(null, undefined);
    expect(state.stream).not.toHaveBeenCalled();
  });

  it("keeps a deleted dynamic result distinct from a pending fetch", () => {
    const tool = {
      ...command,
      type: "dynamic_tool" as const,
      toolName: "read_file",
      input: { path: "a.ts" },
    };
    state.detail.mockReturnValue({ data: null, isPending: true });
    expect(render(tool)).toContain("Loading output");
    expect(state.detail).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: row.sourceThreadId, itemId: row.sourceItemId }),
      undefined,
    );
    const html = render({ ...tool, outputExpired: true });
    expect(html).toContain("Tool output expired.");
    expect(html).not.toContain("Loading output");
    expect(state.detail).toHaveBeenLastCalledWith(null, undefined);
  });

  it.each([null, "/tmp/build.log"])(
    "shows truncation for an empty stream with path %s",
    (savedOutputPath) => {
      state.stream.mockReturnValue({
        output: { text: "", truncated: true },
        savedOutputPath,
        running: false,
      });
      const html = render(command);
      expect(html).toContain("Output truncated");
      expect(html.includes("Copy log path")).toBe(savedOutputPath !== null);
      expect(html).not.toContain("No output.");
    },
  );

  it("shows the saved log path from an on-demand detail on a legacy host", () => {
    state.streaming = false;
    state.detail.mockReturnValue({
      data: { item: { ...command, output: "partial", savedOutputPath: "/log" } },
    });
    const html = render(command);
    expect(html).toContain("partial");
    expect(html).toContain("Copy log path");
    expect(state.stream).not.toHaveBeenCalled();
  });
});
