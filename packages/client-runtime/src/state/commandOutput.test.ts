import { describe, expect, it } from "vite-plus/test";

import { appendTerminalOutput, EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import { applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT } from "./commandOutput.ts";

describe("applyCommandOutputFrame", () => {
  it("continues an escape and a redraw split across appends", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "install\n12%\u001b[3",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("install\n12%");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "2m\r100%\u001b[0m\n",
      truncated: false,
      running: true,
    });
    // The colour opened before the redraw survives it.
    expect(view.output.text).toBe("install\n\u001b[0;32m100%\u001b[0m\n");
    expect(view.running).toBe(true);
  });

  it("takes the preview marker from the current frame and releases a stale path", () => {
    const frame = { kind: "replace", text: "done", truncated: true, running: false } as const;
    const view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      ...frame,
      savedOutputPath: "/out",
    });
    expect(view.savedOutputPath).toBe("/out");
    expect(
      applyCommandOutputFrame(view, { ...frame, savedOutputPath: null }).savedOutputPath,
    ).toBeNull();
    expect(applyCommandOutputFrame(view, frame).savedOutputPath).toBeUndefined();
  });

  it("removes the old server's scroll padding only from a running replacement", () => {
    const padding = "\n".repeat(63);
    const text = `before\n${padding}\u001b[2Jafter`;
    const frame = { kind: "replace", text, truncated: false, running: true } as const;
    expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, frame).output.text).toBe("before\nafter");
    // LS also emulates screen erasure. For other frames keep its original cursor state,
    // since the next chunk can move up into the visible screen.
    const original = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text);
    for (const other of [
      { ...frame, kind: "append" as const },
      { ...frame, running: false },
    ]) {
      expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, other).output).toEqual(original);
    }
  });
});
