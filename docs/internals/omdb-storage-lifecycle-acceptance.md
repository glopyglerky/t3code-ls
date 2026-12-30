# OMDB storage lifecycle acceptance

PR 41 is incomplete until the following work is implemented and qualified.
Existing event pruning is not equivalent to expiration of projected tool bodies.

- [ ] Pin latest upstream and verify actual Labs settings; map each retention rule to native behavior.
- [ ] Attribute stored bytes and reads by record class, including projections, events, provider files, backups and indexes. Use bounded sampling without logging private payloads.
- [ ] Expire obsolete tool bodies and completed subagent execution data while preserving user messages, active execution, forks, checkpoints, exports and recovery semantics. Test concurrent readers, writers, restart and interrupted maintenance.
- [ ] Bound oversized disposable payloads at ingestion with upstream-compatible truncation semantics.
- [ ] Use ordered expiration indexes and transactional dependency checks; qualify index migration, foreground write overhead and bounded memory.
- [ ] Measure duplicate payloads; implement transactional references only where net performance and capacity improve.
- [ ] Reclaim deleted-thread records and orphaned artifacts with ownership and reachability checks.
- [ ] Serialize maintenance, pace it under foreground load and bound each transaction.
- [ ] Implement verified backup lifecycle and low-space physical reclamation; preserve migration sources and rollback copies. Never remove the exclusive compaction requirement without a proven replacement.
- [ ] Expose allocator statistics and distinguish reusable capacity, pinned pages and measured physical shrinkage.
- [ ] Qualify long-running storage growth, crash recovery and actual file sizes on synthetic large histories; never test against installed user data.
- [ ] Collect paired repeated trials against latest upstream Labs and previous accepted LS with matched retention, durability, hardware and workloads. Bind reports to executable identities and raw measurements; include throughput, latency tails, CPU, memory, disk writes and storage growth.
- [ ] Integrate the comparison into mandatory CI and run affected platform and native client gates.

No unchecked item is established by a passing report-checker unit test.
No merge or release until all applicable gates pass.
