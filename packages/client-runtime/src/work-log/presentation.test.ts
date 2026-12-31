import { describe, expect, it, vi } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  collapseWorkEntryWhitespace,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
} from "./presentation.js";

describe("liveThoughtLine", () => {
  it.each([
    [
      "Use **bold**, ***both***, 这是**重点**内容 and **Read**/**Write**.",
      "Use bold, both, 这是重点内容 and Read/Write.",
    ],
    ["Use foo**bar**baz now.", "Use foobarbaz now."],
    [
      "Use **API**s, (**a note**) and **npm test**(ci) now.",
      "Use APIs, (a note) and npm test(ci) now.",
    ],
    ["Check **/usr/bin/** now.", "Check /usr/bin/ now."],
    ["Check **/usr/bin** now.", "Check /usr/bin now."],
    [
      "Check **/path with spaces/** now, then **/my dir/**.",
      "Check /path with spaces/ now, then /my dir/.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the rows.", "Exploring apps/web/"],
    ["Use **multiple\nlines** now.", "Use multiple lines now."],
    ["**Inspecting the repo\n\nCheck packages/**", "Inspecting the repo Check packages/**"],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    [
      "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
      "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
    ],
    ["Ignore **\\node_modules and build\\** here.", "Ignore **\\node_modules and build\\** here."],
    [
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
    ],
    [
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
    ],
    ["Redacted ****1234 here.", "Redacted ****1234 here."],
    ["Search `**/foo/**` and `2**3` next.", "Search **/foo/** and 2**3 next."],
    ["Check **the `**/*.ts` glob** in dist/** now.", "Check the **/*.ts glob in dist/** now."],
  ])("strips bold markers and keeps literal double asterisks in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["**First**\n\nBody.\n\n**Second**\n\nMore.\n\n**Third**\n", "Third"],
    ["**First**\r\n\r\nBody.\r\n\r\n**Second**\r\n", "Second"],
    ["**First**\n\n**Note:**", "First"],
    ["**First**\n\n```md\n**Not a heading**\n```\n", "First"],
    ["**First**\n\n````\n```\n**Still code**\n````\n\n**Second**\n", "Second"],
    ["**First**\n\n```inline```\n\n**Second**\n", "Second"],
  ])("follows the latest completed heading outside fenced code in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it("tracks completed headings across streamed fences and corrections to earlier lines", () => {
    const start = "**First**\n" + "Still working.\n".repeat(700);
    const fenced = start + "```md\n**Example**\n";
    expect(liveThoughtLine(fenced)).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**")).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**\n")).toBe("Next");
    expect(liveThoughtLine(start + "Intro\n**Example**\n```\n**Next**\nMore")).toBe("Example");
  });

  it("reuses a stable heading without skipping transforms or retaining a rewritten heading", () => {
    const line = "**Read [the file](a.md)**\n";
    expect(liveThoughtLine(line)).toBe("Read the file");
    const replace = vi.spyOn(String.prototype, "replace");
    let label: string;
    let calls: number;
    try {
      label = liveThoughtLine(line + "Reading");
      calls = replace.mock.calls.length;
    } finally {
      replace.mockRestore();
    }
    expect(label).toBe("Read the file");
    expect(calls).toBe(0);
    let suffix = "now";
    const transform = (text: string) => text + " " + suffix;
    expect(liveThoughtLine(line + "Reading", transform)).toBe("Read the file now");
    suffix = "later";
    expect(liveThoughtLine(line + "Reading", transform)).toBe("Read the file later");
    expect(liveThoughtLine(line + "Reading\n**Next**\n")).toBe("Next");
    expect(liveThoughtLine("**Corrected**\nReading\n")).toBe("Corrected");
  });

  it("extends a long unfinished sentence and drops it when an earlier line is rewritten", () => {
    const lines = "still working\n".repeat(700);
    const text = "still working ".repeat(700);
    expect(liveThoughtLine(lines + "on it")).toBe(text + "on it");
    expect(liveThoughtLine(lines + "on it\n- now. Later")).toBe(text + "on it now.");
    expect(liveThoughtLine("Now " + lines + "on it")).toBe("Now " + text + "on it");
  });

  it.each([
    ["an early one with an identifier", "I checked user_id.\n"],
    ["a late one", "still working\n".repeat(200) + "I checked user_id.\n"],
  ])("does not rescan a growing thought after its first sentence: %s", (_name, start) => {
    const thought = start + "Checking [field] references\n".repeat(2000);
    const expected = start.trim().replaceAll("\n", " ");
    using replace = vi.spyOn(String.prototype, "replace");
    for (let end = 200; end < thought.length; end += 200) {
      const line = liveThoughtLine(thought.slice(0, end));
      if (end >= start.length) expect(line).toBe(expected);
    }
    const scanned = replace.mock.contexts.map((text) => String(text).length);
    expect(Math.max(...scanned)).toBeLessThanOrEqual(4096);
  });

  it.each([
    ["See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now.", "See Foo now."],
    ["See [Foo](https://example.com/a\\)b) now.", "See Foo now."],
    ["See ![diagram](img_(1).png) and [docs](https://x.dev).", "See diagram and docs."],
  ])("keeps only the label of a markdown link in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });
});

describe("streamed work entry whitespace", () => {
  it("handles appended runs, corrections and switches between threads", () => {
    for (const input of ["foo    ", "foo  bar  ", "foo  bar b", "bob", "", "a \r\n b", "a b   c"]) {
      expect(collapseWorkEntryWhitespace(input)).toBe(input.trim().replace(/\s+/g, " "));
    }
  });
});

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("command"),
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
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
    [{ output: `${"x".repeat(32_768)} command not found` }, true],
    [{ output: `${"x".repeat(32_768)} command not found${"x".repeat(32_768)}` }, false],
    [{ outputExpired: true, outputIndicatesFailure: true }, true],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each([
    "logs/app.log:12: Error: ENOENT: no such file or directory",
    "fixtures/ci.txt:3: Process exited with exit code 2",
  ])("trusts a zero exit code over failure text in the output and command: %s", (output) => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: 'rg -n "ENOENT|exit code" logs fixtures',
      structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("ignores failure phrases in reasoning text", () => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: "That exit code 2 is just from listing the deleted directory, which is expected.",
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      ...base,
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);

    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });

  it.each([
    ["file_search", "ENOENT"],
    ["subagent", "Fixed the bug where process exited with exit code 1"],
  ] as const)("reads %s failure from its status, not from its detail", (itemType, detail) => {
    const completed: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType,
      detail,
      toolLifecycleStatus: "completed",
    };
    expect(workEntryDisplayIndicatesToolFailure(completed)).toBe(false);
    expect(
      workEntryDisplayIndicatesToolFailure({ ...completed, toolLifecycleStatus: "failed" }),
    ).toBe(true);
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "T3-code.t3_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "T3-code.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__t3_code__preview_click",
    "mcp__t3code__preview_click",
    "T3-code.preview_click",
    "t3-code · preview_click completed",
    "t3_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "t3-code", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "T3-code.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["https://github.com/acme/web/pull/7", "PR #7"],
    ["https://gitlab.com/acme/web/-/merge_requests/7", "MR #7"],
  ])("names a linked change request with its host's term (%s)", (url, target) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "T3-code.link_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { arguments: { url } },
      })?.displayName,
    ).toMatch(new RegExp(` ${target}$`));
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "t3-code.unknown_tool",
      "t3-code.toString",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });
});
