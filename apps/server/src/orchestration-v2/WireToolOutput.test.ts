import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { projectTurnItemForWire } from "./WireProjection.ts";

const base = {
  id: TurnItemId.make("tool-1"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: "MCP tool",
  toolName: "mcp__github__fetch_pr",
  input: { pr: 42 },
  startedAt: DateTime.makeUnsafe("2026-08-13T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
};

describe("tool output wire projection", () => {
  it("keeps command failures at the tail and never advertises an internal file path", () => {
    const command = {
      ...base,
      type: "command_execution" as const,
      input: "test",
      output: "a".repeat(90000) + "\nNo such file or directory",
      savedOutputPath: "/private/output.txt",
    };
    const result = projectTurnItemForWire(command);
    expect(result).toMatchObject({ outputOmitted: true, outputIndicatesFailure: true });
    expect(result).not.toHaveProperty("savedOutputPath");
    expect(result).not.toHaveProperty("output");
    expect(projectTurnItemForWire(result)).toEqual(result);
    const success = projectTurnItemForWire({ ...command, exitCode: 0 });
    expect(success).not.toHaveProperty("outputIndicatesFailure");
    const fileOnly = projectTurnItemForWire({ ...command, output: "" });
    expect(fileOnly).toMatchObject({ outputOmitted: true });
    expect(fileOnly).not.toHaveProperty("savedOutputPath");
  });

  it("retains identity metadata on large thread reads without forwarding the private page", () => {
    const thread = { threadId: "t", title: "A title", link: "t3-thread://v2/env/t" };
    const output = JSON.stringify({ thread, privatePage: "界".repeat(35000) });
    const item = { ...base, toolName: "mcp__t3-code__t3_thread_read", output };
    const result = projectTurnItemForWire(item);
    expect(result).toMatchObject({ outputOmitted: true, output: { thread } });
    expect(JSON.stringify(result)).not.toContain("privatePage");
    expect(projectTurnItemForWire(result)).toEqual(result);
    expect(projectTurnItemForWire({ ...base, output })).not.toHaveProperty("output");
    expect(
      projectTurnItemForWire({ ...item, output: { thread }, outputExpired: true }),
    ).not.toHaveProperty("outputOmitted");
  });
});
