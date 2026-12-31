# Pull request watch and checkout integration

## Source comparison

Forge resolved main to `1a2d9908ece3a92f5e1c75e7bfc3622ffa35a21a` and
`v0.1.19-nightly.20261231.7058` to `9bdbccaac5675f2a318cf3b4e77591fcc32b36b1`
for this batch. The evaluator, reactor and registration service match across
these snapshots. The evaluator blob is `db2c739a31695cf552bdcab393de9f8b6bcbf303`.
Recheck both upstream identities before application qualification. The global
integration pin remains `c7a3f02e3851923ced8ebd000db79f641e11b038`.

## Dispositions

- Ported watcher behavior keeps the prior pass through pending reruns, clears
  it on failure, and tracks approvals and newly required checks separately.
  A check known to be running at registration can fail before the first
  complete read. Surface that failure and any initial merge conflict.
- The LS reactor persists routine advisory completions and missing-check
  timeouts quietly. Set `T3CODE_PR_WATCH_ACTIONABLE_ONLY=false` for the
  full completion feed. Required readiness, new failures, reviews, conflicts,
  approval holds and terminal transitions still use the existing owner.
  The optional `passedRequiredChecks` field distinguishes legacy watches
  from a known empty gate. Direct evaluator calls retain the full feed.
- Adapted upstream `302df5608b` to the LS checkout monitor. When the first
  remote lookup races with a checkout, notify local subscribers immediately
  and queue the new branch's PR read under the existing remote writer lock.
  The follow-up does no fetch. Local-only subscribers need no remote work.
- Still open in this area are provider attempt ordering, per-job approval
  holds, bot-progress filtering, rebase and checks-finished notices, and
  watch-until-merge behavior. No native persistence or source pins move here.

## Component coverage

The watcher fixtures cover the evaluator, schema and reactor, with host and
persistence boundaries replaced. Six reactor cases cover default, explicit
quiet and full notification modes on merge and close. The VCS suite runs
the actual broadcaster and shared code with fixture service identities.
The upstream race test timed out before the fix. After the fix it also
checks both reads requested no fetch. Forge recorded 60 watcher and contract
tests and 38 broadcaster tests. Full workspace, application, migration and
paired performance qualification remain open.
