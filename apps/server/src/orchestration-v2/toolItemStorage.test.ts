import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { capToolItemForStorage } from "./toolItemStorage.ts";

const base = {
  id: TurnItemId.make("item"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
} as const;
const tool = (input: unknown, output: unknown): OrchestrationV2TurnItem =>
  ({ ...base, type: "dynamic_tool", toolName: null, input, output });

describe("tool storage limits", () => {
  it("preserves images, nested shape and both ends on repeat ingestion", () => {
    const image = { type: "image", mimeType: "image/png", data: "A".repeat(200_000) };
    const text = "start " + "x".repeat(200_000) + " end";
    const capped = capToolItemForStorage(
      tool({ content: text, path: "a.ts" }, { content: [{ type: "text", text }, image] }),
    );
    expect(capped).toMatchObject({
      input: { content: expect.stringMatching(/^start x[^]*x end$/), path: "a.ts" },
      output: { content: [{ type: "text", text: expect.stringContaining("removed") }, image] },
    });
    expect(capToolItemForStorage(capped)).toBe(capped);
    expect(JSON.stringify({ ...capped, output: null }).length).toBeLessThan(140_000);
  });

  it("leaves small JSON, MCP app arguments and results intact", () => {
    const text = JSON.stringify({ thread: { threadId: "thread", title: "Read" }, items: ["x".repeat(120_000)] });
    const read = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(read)).toBe(read);
    const app = tool({ html: "x".repeat(200_000) }, { t3McpApp: {}, result: "x".repeat(200_000) });
    expect(capToolItemForStorage(app)).toBe(app);
  });

  it("keeps the final verdict and avoids broken Unicode at both cuts", () => {
    const input = "x".repeat(128 * 1024);
    const output = "x".repeat(65503) + "🌳" + "y".repeat(32_768) + "🌳" + "x".repeat(65499) + "DONE";
    const item = capToolItemForStorage({ ...base, type: "command_execution", input, output, exitCode: 1 });
    if (item.type !== "command_execution") throw new Error("missing command");
    expect(item.input).toBe(input);
    expect(item.exitCode).toBe(1);
    expect(item.output?.length).toBeLessThanOrEqual(128 * 1024);
    expect(item.output?.endsWith("DONE")).toBe(true);
    expect(item.output?.isWellFormed()).toBe(true);
    expect(capToolItemForStorage(item)).toBe(item);
  });
});
