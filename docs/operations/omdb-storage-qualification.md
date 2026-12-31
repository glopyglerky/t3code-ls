# OMDB retention and evidence

This branch is experimental. Leave Labs off on installations with irreplaceable history. No live profile is required to run the tests.

## What changes

The ingestion adapter caps individual long text fields in command and dynamic tool events at 128 Ki UTF-16 code units, keeping both ends. Images recognized by the renderer and MCP app arguments and results keep their original shape. This write-time limit affects new events independently of historical cleanup. It does not bound the total size of an arbitrary nested object.

The default for `deleteOldToolCalls` is false. A supporting OMDB host with at least 1 GiB of database bytes minus guaranteed reclaimable bytes checks consent before each maintenance request. The native engine reports zero guaranteed shrink, so this gate currently measures file length. Only consenting hosts start the resumable background index build. Once started, projection writes maintain generation-local indexes even with cleanup paused.

The native owner considers large plain-text output from successful commands with exit code zero and from `read_file` and `list_directory`. It retains the action and marks expired output explicitly. It uses 30 idle days for ordinary threads and two for subagents. A completed compaction at least two days old can cover older ordinals of the same provider conversation, provided the output did not finish later. Unresolved work, checkpoints, side chats and fork sources can conservatively prevent removal. Each maintenance page examines at most ten migration rows or candidate bodies. OMDB backfill stops before copying a second row that would exceed a 1 MiB target. Expiry checks the transaction's staged and observed bytes between items. A large first row can exceed the target so the cursor still advances. If a page exhausts an engine budget, retention restores the transaction checkpoint and retries one row. A single row that still exceeds a hard limit returns an error. The target does not guarantee a latency bound.

The large-history regression seeds nine 2 MiB command outputs in separate transactions. It covers the 16 MiB scan failure, rollback, restart and exact retention of the other fields. A second fixture checks continuation when the compaction page reaches the byte target before the row limit. The transaction tests distinguish a byte-limited prefix from a true end of range and reject stale writes in the observed range.

The recurring status request uses `storage_footprint` and verifies the file identity without obtaining a database writer or traversing trees. Explicit detailed inspection and offline maintenance use `storage_statistics`. The reported filesystem block count can include shared extents.

Set `T3_CODE_LS_TOOL_READ_STATS=1` in a test server to log aggregate native item lookups by age on the first observation and every 256 thereafter. These counters reset on restart, include internal and explicit item lookups, and omit timeline scans. They do not measure every user interaction. The log contains no item contents or identifiers.

## December 31 input and verdict port

The partial source batch in [the candidate inventory](../porting/candidate-f00fdfdd-storage.json)
compares actual main `f00fdfdd89cd31d163a3d894aa5915e418456b58` and published
nightly `v0.1.19-nightly.20261231.7071` at
`d2e6487045597eac7601be7837503b8e280b368d`. The three scoped upstream files
have identical blobs in those revisions. Before handoff, main advanced to
`78c70108a1e4057b0c0e4e988374b2c1683585ff`; the three scoped blobs stayed
identical. Its additional Orchestrator and RemoteDelegation changes are not
integrated here. The oracle retains its original immutable source identity.
This does not advance the integrated source pin or qualify the rest of current
upstream.

Eligible native retention now applies upstream's 4,096 UTF-16-unit input cap,
keeping both ends, and its 2,000-unit command-output tail with the truncation
marker. Nested dynamic-tool input strings retain their JSON shape and depth
limit. Image-shaped inputs remain whole conservatively, including image kinds
upstream does not recognize. Existing eligibility, consent, dependency pins,
provider scope and byte-bounded transaction ownership remain in force. The
native output-expired flag stays explicit; previously expired output is not
reconstructed. Short outputs remain exact, and a replacement that would not
reduce payload bytes is skipped.

A generation-local version marker starts a one-time, resumable item-index
rebuild for an existing completed v1 index. This recovers input-heavy candidates
that v1 consumed without trimming, using the existing ten-row/1 MiB page bounds.
It retains dependency indexes and updates the version and cursor atomically.
Rollback and restart tests cover this transition. No engine/schema pin changes.

With the pinned Lustr/BlueFe compatibility compiler, the focused Linux Forge
run passed 330 selected storage, tools and app tests (six existing storage tests
ignored), plus the standalone lifecycle fixture with its own argument protocol.
The final compact oracle fixture is independently rechecked against the same
immutable upstream functions for 13 ASCII, Unicode and surrogate-boundary cases.
This qualifies component behavior only. The input-heavy database fixture stored
324,853 bytes before and 185,147 after maintenance; the page reported 137,327
payload bytes removed. In the existing backup/reopen fixture, exclusive
compaction changed allocated bytes from 655,360 to 192,512. Neither observation
is a paired full-application performance comparison. The stored-byte observation
used the earlier four-item version of the fixture; the final test also adds an
unchanged-payload case that proves truncation markers cannot grow a row.

The complete generated plan still requires full fork qualification because no
verified successful ancestor was available. The required performance-baseline
command initially failed with HTTP 422; the subsequent complete GraphQL release
inventory repair and its fail-closed checks are documented in
[upstream-baseline-tracker.md](upstream-baseline-tracker.md). The initial Rit
attempts used ordinary CLI flags before `rit`, which selected the wrong dispatch.
The verified executables support native `forge rit --rit-snapshot ...` with
`rit` as the first argument. The subsequent orchestration batch retained a native
Rit inventory of the existing checkout, current upstream and nightly snapshots.
The Rust source guards still cannot complete against the Linux input snapshot
without Git metadata; creating another checkout was prohibited. The unchanged README
body was separately compared with the integrated Git object in the existing
checkout. Source guards and the full client/Labs performance matrix remain
integration requirements; the scoped Git inventory
and component receipts do not replace them. Private execution paths and signed
Forge evidence are retained outside this public source tree.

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
