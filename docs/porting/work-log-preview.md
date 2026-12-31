# Work log presentation

The source for this batch is upstream main `d5ce5eace1a11bb422041dffd4e011465f1a63f8`
and nightly `v0.1.19-nightly.20261231.7058` at `9bdbccaac5675f2a318cf3b4e77591fcc32b36b1`.
Main includes changes to the work log since that nightly. Re-resolve both
before qualification. This batch does not move the global integration pin.

* `packages/client-runtime/src/work-log/presentation.ts` and its tests port
  `e7411818a4` and `a878642617` from the main presentation blob
  `ef2856968e14e060e11304c2d6b374af5a586a90`. Streaming previews follow
  complete headings outside fences, preserve identifiers and paths, and
  handle earlier edits. Search terms, subagent prompts and other input
  details are excluded from output failure detection. Explicit failed and
  declined statuses still take precedence.
* `apps/web/src/components/chat/MessagesTimeline.logic.ts` uses the shared
  whitespace handling for thought labels and skips empty preview entries.
* LS reuses the rendered heading within the existing scan when the source
  prefix and heading match. A custom transform always executes. A correction
  invalidates the scan. There is no per-thread cache.

Run the presentation tests for rewrite, new-section, custom transform and
bounded work checks. These changes cover preview and error detection only.
Approval handling, the rest of timeline parity and full client performance
against both required applications are separate gates.
