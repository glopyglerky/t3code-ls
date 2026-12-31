# OMDB retention and evidence

This branch is experimental. Leave Labs off on installations with irreplaceable history. No live profile is required to run the tests.

## What changes

The ingestion adapter caps individual long text fields in command and dynamic tool events at 128 Ki UTF-16 code units, keeping both ends. Images recognized by the renderer and MCP app arguments and results keep their original shape. This write-time limit affects new events independently of historical cleanup. It does not bound the total size of an arbitrary nested object.

The default for `deleteOldToolCalls` is false. A supporting OMDB host with at least 1 GiB of database bytes minus guaranteed reclaimable bytes checks consent before each maintenance request. The native engine reports zero guaranteed shrink, so this gate currently measures file length. Only consenting hosts start the resumable background index build. Once started, projection writes maintain generation-local indexes even with cleanup paused.

The native owner considers large plain-text output from successful commands with exit code zero and from `read_file` and `list_directory`. It retains the action and marks expired output explicitly. It uses 30 idle days for ordinary threads and two for subagents. A completed compaction at least two days old can cover older ordinals of the same provider conversation, provided the output did not finish later. Unresolved work, checkpoints, side chats and fork sources can conservatively prevent removal. Each maintenance page examines at most ten migration rows or candidate bodies. OMDB backfill stops before copying a second row that would exceed a 1 MiB target. Expiry checks the transaction's staged and observed bytes between items. A large first row can exceed the target so the cursor still advances. If a page exhausts an engine budget, retention restores the transaction checkpoint and retries one row. A single row that still exceeds a hard limit returns an error. The target does not guarantee a latency bound.

The large-history regression seeds nine 2 MiB command outputs in separate transactions. It covers the 16 MiB scan failure, rollback, restart and exact retention of the other fields. A second fixture checks continuation when the compaction page reaches the byte target before the row limit. The transaction tests distinguish a byte-limited prefix from a true end of range and reject stale writes in the observed range.

The recurring status request uses `storage_footprint` and verifies the file identity without obtaining a database writer or traversing trees. Explicit detailed inspection and offline maintenance use `storage_statistics`. The reported filesystem block count can include shared extents.

Set `T3_CODE_LS_TOOL_READ_STATS=1` in a test server to log aggregate native item lookups by age on the first observation and every 256 thereafter. These counters reset on restart, include internal and explicit item lookups, and omit timeline scans. They do not measure every user interaction. The log contains no item contents or identifiers.

## Reproducing checks

- Run `cargo test --locked -p t3-code-ls-storage --lib tool_retention -- --nocapture` for expiry boundaries, concurrent dependency changes between pages, rollback, restart, verified backup and offline compaction.
- Run `node --test tools/check-storage-performance-parity.test.mjs` for the measurement protocol. Check an independently signed report with `node tools/check-storage-performance-parity.mjs receipt.json`. Set `T3_PERF_RELEASE_POLICY` to the trusted policy file containing the public key and independent build pins. See the collector header for the format.
- For an isolated Linux smoke measurement, build a clean candidate tree with the hybrid server and native helpers. In a loopback-only namespace, run `node tools/collect-storage-performance.mjs /scratch/server.json --candidate "$PWD" --histories 100 --pairs 1`. Use a fresh output file outside the tree. Give the process a private, disposable home and temporary directory. Avoid production settings and credentials. The CI diagnostic uses the server only.

A small Linux fixture with twelve 8 KiB command bodies observed these values in bytes. Allocation depends on filesystem and engine.

| Observation | Stored | File length | Allocated file blocks |
| --- | ---: | ---: | ---: |
| Before expiry | 181368 | 561152 | 446464 |
| After expiry | 76554 | 839680 | 643072 |
| After exclusive compaction | unmeasured | 188416 | 188416 |

The test reopens the verified backup and the compacted file. Backup space counts separately. The initial increase in file allocation is why a trim is never credited as physical space returned.

## Open qualification work

The reviewed upstream tree was `b5bd152def9492fca495f3869467b7ff9db4fca1`. Only selected behavior has been ported. The integrated pin remains `c7a3f02e3851923ced8ebd000db79f641e11b038`. Review remaining port conflicts before advancing it. This implementation retains more history than upstream. Investigate deleted-thread and step-node removal, replay and prompt anchors, active exports, old-writer compatibility, duplicate event and attachment retention, and foreground and disk pressure under sustained writes before enabling it on production data.

The collector produces a server diagnostic. The release checker rejects that scope. Qualification requires actual full application trials against both optimized upstream and the previous accepted LS build, including a verified Labs on/off control, matching durability, independent pins and a trusted signature. No qualification or release automation should accept a synthetic fixture, a test signature, or a single-arm run.
