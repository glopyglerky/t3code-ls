import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const scenarios = ["cold-start","warm-start","thread-open","send","agent-launch","parallel-agents","tool-stream","thread-switch","search","context-compaction","maintenance","restart-recovery","disk-bytes","cpu","rss","disk-write-bytes","sync"];
export function qualify(report) {
  const { upstream, previous, candidate } = report;
  assert.equal(upstream.labsOldToolCallDeletion, true, "Upstream Labs deletion must be enabled");
  assert.equal(upstream.labsVerified, true, "Applicable Labs settings must be verified");
  for (const run of [upstream, previous, candidate]) {
    assert.match(run.commit, /^[a-f0-9]{40}$/);
    for (const key of ["hardware","dataset","workload","durability","retention","platform"]) {
      assert.ok(typeof run[key] === "string" && run[key].length, key);
      assert.equal(run[key], upstream[key], "Mismatched " + key);
    }
    assert.equal(run.correctnessPassed, true);
    assert.equal(run.recoveryPassed, true);
  }
  const failures = [];
  for (const scenario of scenarios) {
    for (const metric of ["p50","p95","p99"]) {
      const values = [upstream, previous, candidate].map(run => run.results?.[scenario]?.[metric]);
      for (const value of values) assert.ok(Number.isFinite(value) && value >= 0, scenario + "/" + metric);
      if (values[2] > Math.min(values[0], values[1])) failures.push({scenario, metric, upstream:values[0], previous:values[1], candidate:values[2]});
    }
  }
  return failures;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 3, "Usage: node tools/check-storage-performance-parity.mjs report.json");
  const failures = qualify(JSON.parse(readFileSync(process.argv[2], "utf8")));
  console.log(JSON.stringify({passed: failures.length === 0, failures}, null, 2));
  if (failures.length) process.exitCode = 1;
}
