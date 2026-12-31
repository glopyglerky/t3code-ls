# Remote delegation integration candidate

This batch applies selected orchestration behavior from upstream
`aaed0c432bcd04ff67ed95ebccec4b7706c238ae` on top of `28bcaccd04`.
The observed main subsequently advanced to `4d64be3f18a5f1497c3848f3ed7e0501983e40ab`;
that delta changes web sidebar/thread state, client thread-shell state and shared
favicon-color helpers. The selected server/contracts source inputs are unchanged. The latest published nightly
was `v0.1.19-nightly.20261231.7071` at
`d2e6487045597eac7601be7837503b8e280b368d`. The integrated pin remains
`c7a3f02e3851923ced8ebd000db79f641e11b038`. This is partial integration.

Queued remote follow-ups now create pending task, node and turn-item records.
A running observation promotes all three through the existing serialized event
transaction. Replayed commands preserve receipts and final results. Restarting
the same remote run reuses its task; a different remote run receives its own task
even when an earlier task is open or the parent's foreground run has ended.
Authorization, cancellation, stop barriers and native persistence ownership stay
on their existing execution paths. The pending follower uses a bounded 15-second
wait to observe promotion. Run metrics omit impossible elapsed durations while
retaining completed outcomes and existing publication ordering.

Forge's final controlled peer/orchestration run passed 45 tests across three
files with both pinned native Rust policy and guest-share helpers. The final
three follow-up cases also passed an added exact duplicate-count assertion.
The frozen dependency install used Node 26.15.1 and pnpm 12.30.1; native helpers
were built offline and locked using the verified packaged Lustr/BlueFe
compatibility route. This does not establish native Lust coverage.

The additive `tools/remote-delegation-tsconfig.json` passes production and test
typechecking for these modules. The full server typecheck fails with 117
diagnostics; the same diagnostics were independently reproduced from
`28bcaccd04` under the same compiler and dependencies, with no additions or
removals after normalizing source line/column offsets. The complete gate remains
failed; the focused configuration does not replace it.

The native Rit inventory and partial classification are recorded in
[the source inventory](../porting/candidate-aaed0c43-orchestration.json).
Remote question forwarding, remaining orchestration changes and native
translation of upstream prepared SQL batches remain separate dependent work.
No OMDB source or installed state changed. Full source guards and full-fork
qualification remain required, including the signed paired application/Labs
performance matrix. Component correctness does not establish an application
performance win or release acceptance. Private first-failure logs, compiler and
runtime hashes, diagnostic comparison and Forge provenance are retained outside
the public source tree.
