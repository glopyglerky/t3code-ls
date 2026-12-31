import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { capToolItemForStorage, expireToolItemOutput } from "./toolItemStorage.ts";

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
const tool = (input: unknown, output: unknown): OrchestrationV2TurnItem => ({
  ...base,
  type: "dynamic_tool",
  toolName: null,
  input,
  output,
});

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
    const text = JSON.stringify({
      thread: { threadId: "thread", title: "Read" },
      items: ["x".repeat(120_000)],
    });
    const read = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(read)).toBe(read);
    const app = tool({ html: "x".repeat(200_000) }, { t3McpApp: {}, result: "x".repeat(200_000) });
    expect(capToolItemForStorage(app)).toBe(app);
  });

  it("keeps the final verdict and avoids broken Unicode at both cuts", () => {
    const input = "x".repeat(128 * 1024);
    const output =
      "x".repeat(65503) + "🌳" + "y".repeat(32_768) + "🌳" + "x".repeat(65499) + "DONE";
    const item = capToolItemForStorage({
      ...base,
      type: "command_execution",
      input,
      output,
      exitCode: 1,
    });
    if (item.type !== "command_execution") throw new Error("missing command");
    expect(item.input).toBe(input);
    expect(item.exitCode).toBe(1);
    expect(item.output?.length).toBeLessThanOrEqual(128 * 1024);
    expect(item.output?.endsWith("DONE")).toBe(true);
    expect(item.output?.isWellFormed()).toBe(true);
    expect(capToolItemForStorage(item)).toBe(item);
  });
});

describe("bounded provider history", () => {
  it("retains failure evidence even when only the command tail fits", () => {
    const output = "exit code: 7\n" + "x".repeat(65_535) + "🌳" + "z".repeat(1999);
    const original = {
      ...base,
      type: "command_execution",
      input: "i".repeat(8192),
      output,
    } as const;
    const expired = expireToolItemOutput(original);
    if (expired.type !== "command_execution") throw new Error("expected command");
    expect(expired.outputIndicatesFailure).toBe(true);
    expect(expired.output).toBe("[truncated]\n" + "z".repeat(1999));
    expect(expired.output?.isWellFormed()).toBe(true);
    expect(expired.input.length).toBeLessThanOrEqual(4096);
    expect(original.output).toBe(output);
    expect(expireToolItemOutput({ ...original, exitCode: 0 })).not.toHaveProperty(
      "outputIndicatesFailure",
    );
  });

  it("keeps dynamic tool links and removes unneeded results without changing the source", () => {
    const input = { path: "a.ts", content: "i".repeat(8192) };
    const call = {
      ...base,
      type: "dynamic_tool",
      toolName: "t3_thread_read",
      input,
      output: [
        {
          type: "text",
          text: JSON.stringify({
            thread: { threadId: "thread:read", title: "Read" },
            items: ["x".repeat(120_000)],
          }),
        },
      ],
    } as const;
    const expired = expireToolItemOutput(call);
    expect(expired).toMatchObject({
      input: { path: "a.ts", content: expect.stringContaining("removed") },
      output: { thread: { title: "Read" } },
      outputExpired: true,
    });
    expect(JSON.stringify(expired).length).toBeLessThan(6000);
    expect(call.input.content).toHaveLength(8192);
    expect(expireToolItemOutput({ ...call, output: "private plain text" })).not.toHaveProperty(
      "output",
    );
  });

  it("copies only changed branches, including own special keys", () => {
    const unchanged = Object.freeze({ message: "short" });
    const input = Object.freeze({
      ...JSON.parse('{"__proto__":{"kind":"data"}}'),
      list: Object.freeze([unchanged, "x".repeat(200_000), unchanged]),
      sibling: unchanged,
    });
    const capped = capToolItemForStorage(tool(input, undefined));
    if (capped.type !== "dynamic_tool") throw new Error("expected tool");
    const changed = capped.input as typeof input;
    expect(Object.getPrototypeOf(changed)).toBe(Object.prototype);
    expect(Object.hasOwn(changed, "__proto__")).toBe(true);
    expect(changed["__proto__"]).toEqual({ kind: "data" });
    expect(changed.list[0]).toBe(unchanged);
    expect(changed.list[2]).toBe(unchanged);
    expect(changed.sibling).toBe(unchanged);
    expect(changed.list[1]).toContain("removed");
    expect(input.list[1]).toHaveLength(200_000);
    expect(capToolItemForStorage(capped)).toBe(capped);
  });
});
