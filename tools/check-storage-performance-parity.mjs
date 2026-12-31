import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkCanary, checkLabs, digest, histories, requested, sha256 } from "./storage-performance-workload.mjs";

export const roles = ["upstream", "previous", "candidate"];
export const minimumPairs = 100;
const baselines = roles.slice(0, 2);
const required = {
  "cold-start": [], "warm-start": [], "thread-open": ["peakRssBytes"],
  "historical-access": ["diskReadBytes"], send: [], "agent-launch": [],
  "parallel-agents": ["agentsPerSecond"], "tool-stream": ["writeAmplification"],
  "context-compaction": ["peakRssBytes", "physicalBytes"], "thread-switch": ["frameMs"],
  search: ["indexCpuMs"], "deleted-thread-cleanup": ["reclaimedBytes"],
  maintenance: ["eligiblePerSecond"], "database-compaction": ["temporaryBytes"],
  "restart-recovery": [], sync: ["bytesPerSecond", "networkBytes"],
  sustained: ["growthBytes", "peakRssBytes"], "low-space": ["foregroundMs"],
  "history-import": ["threadsPerSecond"],
};
export const scenarios = Object.keys(required);
const resources = ["cpuMs", "peakRssBytes", "physicalBytes", "diskWriteBytes", "networkBytes"];
const largerIsBetter = (key) => key.endsWith("PerSecond") || key === "reclaimedBytes";
export const protocol = {
  version: 2, histories, requested, minimumPairs, required, resources,
  order: "rotate first arm per paired trial", cache: "first and second process launches after import, seeded profile, unmanaged OS page cache",
  statistic: "nearest-rank p50/p95/p99 and one-sided 95% sign bound on paired median regression",
};

export function collectorHash() {
  return digest(["collect-storage-performance.mjs", "check-storage-performance-parity.mjs",
    "storage-performance-workload.mjs"].map((file) => sha256(readFileSync(new URL(file, import.meta.url)))));
}

export function order(pair) {
  return roles.map((_, index) => roles[(index + pair) % roles.length]);
}

const rank = (sorted, fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
function binomialRank(count, coverage) {
  assert.ok(count > 0 && count <= 1000);
  let probability = 2 ** -count;
  let cumulative = probability;
  let index = 0;
  while (cumulative < coverage) {
    probability *= (count - index) / (index + 1);
    index++;
    cumulative += probability;
  }
  return index;
}

export function summarize(samples) {
  assert.ok(samples.length && samples.every(Number.isFinite), "invalid sample");
  const values = [...samples].sort((a, b) => a - b);
  const upper = binomialRank(values.length, 0.975);
  // A small smoke sample cannot provide a finite two-sided 95% median interval.
  const median95 = upper >= values.length ? null : [values[values.length - 1 - upper], values[upper]];
  return { count: samples.length, median95, p50: rank(values, 0.50), p95: rank(values, 0.95), p99: rank(values, 0.99) };
}

// Under a null median, the number of pairs on one side is Binomial(n, 1/2).
// The first order statistic with at least 95% cumulative coverage gives the upper bound.
// Positive deltas always mean worse. Regressing tails fail even if the median improves.
export function compareMetric(key, candidate, baseline) {
  const count = candidate.length;
  assert.ok(count === baseline.length && count >= minimumPairs && count <= 1000, "insufficient or unpaired trials");
  const direction = largerIsBetter(key) ? -1 : 1;
  const reference = summarize(baseline);
  const observed = summarize(candidate);
  const deltas = candidate.map((value, i) => direction * (value - baseline[i])).sort((a, b) => a - b);
  const upper95 = deltas[binomialRank(count, 0.95)];
  assert.ok(Number.isFinite(upper95));
  const regressions = ["p50", "p95", "p99"].filter((p) => direction * (observed[p] - reference[p]) > 0);
  if (upper95 > 0) regressions.push("paired-median-upper95");
  return { observed, reference, upper95, regressions };
}

export function summaries(trials) {
  const samples = {};
  for (const { role, dataset, metrics } of trials) {
    for (const [name, measurements] of Object.entries(metrics)) {
      for (const [key, value] of Object.entries(measurements)) {
        assert.ok(Number.isFinite(value) && value >= 0, "invalid measurement");
        const path = [dataset.threads, role, name, key].join("/");
        (samples[path] ??= []).push(value);
      }
    }
  }
  return Object.fromEntries(Object.entries(samples).map(([path, values]) => [path, summarize(values)]));
}

function checkIdentity(report, policy) {
  assert.deepEqual(report.protocol, protocol, "different measurement protocol");
  assert.equal(report.scope, "application", "server-only measurements cannot establish application parity");
  assert.equal(report.collector, collectorHash(), "different collector");
  assert.equal(report.hardware.platform, policy.platform);
  assert.equal(report.hardware.arch, policy.arch);
  assert.ok(report.hardware.cpu && report.hardware.cores > 0 && report.hardware.ramBytes > 0);
  assert.match(report.hardware.host, /^[a-f0-9]{64}$/);
  for (const role of roles) {
    // These pins come from independent trusted builds, never the receipt or the working tree.
    const build = report.builds[role];
    assert.match(build.commit, /^[a-f0-9]{40}$/);
    assert.match(build.tree, /^[a-f0-9]{40}$/);
    for (const key of ["server", "bundle", "runtime"]) assert.match(build[key], /^[a-f0-9]{64}$/);
    if (role !== "upstream") assert.match(build.nativeDatabase, /^[a-f0-9]{64}$/);
    assert.ok(build.compiler?.node && build.compiler.v8);
    assert.equal(build.commit, policy[role].commit, "unexpected " + role + " revision");
    assert.equal(digest(build), policy[role].buildSha256, "untrusted " + role + " executable/source binding");
  }
  assert.equal(new Set(roles.map((role) => report.builds[role].commit)).size, roles.length);
  assert.equal(report.builds.candidate.integrated, report.builds.upstream.commit, "stale upstream integration");
  assert.equal(report.labs.build, digest(report.builds.upstream));
  checkLabs(report.labs.effective);
  checkCanary(report.labs.initial, report.labs.final, report.labs.control);
  assert.deepEqual(report.labs.final.config, report.labs.effective, "different Labs probe configuration");
}

function checkTrials(report) {
  assert.ok(Number.isInteger(report.pairs) && report.pairs >= minimumPairs && report.pairs <= 1000);
  assert.equal(report.trials.length, histories.length * report.pairs * roles.length, "incomplete comparison");
  assert.deepEqual(report.summary, summaries(report.trials), "summary does not match raw trials");
  const groups = new Map();
  const configs = new Map();
  let position = 0;
  for (const threads of histories) {
    const arms = Object.fromEntries(roles.map((role) => [role, []]));
    groups.set(threads, arms);
    let dataset;
    for (let pair = 0; pair < report.pairs; pair++) {
      for (const role of order(pair)) {
        const trial = report.trials[position++];
        assert.equal(trial.role, role);
        assert.equal(trial.pair, pair);
        assert.equal(trial.build, digest(report.builds[role]));
        assert.equal(trial.dataset.threads, threads);
        assert.ok(trial.dataset.logicalBytes > 0);
        assert.match(trial.dataset.sha256, /^[a-f0-9]{64}$/);
        dataset ??= trial.dataset;
        assert.deepEqual(trial.dataset, dataset, "unpaired datasets");
        if (!configs.has(role)) configs.set(role, trial.effective);
        assert.deepEqual(trial.effective, configs.get(role), "configuration drift");
        if (role === "upstream") assert.deepEqual(trial.effective, report.labs.effective);
        const { shell, reopenedShell, opened, recovered, signal } = trial.evidence;
        assert.match(shell, /^[a-f0-9]{64}$/);
        assert.match(opened, /^[a-f0-9]{64}$/);
        assert.equal(signal, "SIGKILL");
        assert.equal(shell, reopenedShell);
        assert.equal(opened, recovered);
        for (const [name, keys] of Object.entries(required)) {
          for (const key of ["latencyMs", ...keys, ...resources]) {
            const value = trial.metrics[name]?.[key];
            assert.ok(Number.isFinite(value) && value >= 0, "missing " + name + "/" + key);
            if (key === "latencyMs" || key.endsWith("PerSecond") || key === "peakRssBytes" || key === "physicalBytes")
              assert.ok(value > 0, "empty " + name + "/" + key);
          }
        }
        arms[role].push(trial.metrics);
      }
    }
  }
  for (const key of ["retention", "durability"]) {
    const value = configs.get("upstream")[key];
    assert.ok(value && typeof value === "object" && Object.keys(value).length > 0, "unverified " + key);
    for (const role of roles) assert.deepEqual(configs.get(role)[key], value, "mismatched " + key);
  }
  return groups;
}

export function qualify(receipt, policy) {
  assert.ok(receipt?.report && receipt.signature && policy?.publicKey, "requires signed measurements and independent release pins");
  const key = createPublicKey(policy.publicKey);
  assert.equal(key.asymmetricKeyType, "ed25519");
  const { report, signature } = receipt;
  assert.ok(verify(null, Buffer.from(JSON.stringify(report)), key, Buffer.from(signature, "base64")),
    "invalid measurement signature");
  checkIdentity(report, policy);
  const groups = checkTrials(report);
  const failures = [];
  for (const [threads, arms] of groups) {
    for (const scenario of scenarios) {
      for (const metric of new Set(["latencyMs", ...required[scenario], ...resources])) {
        const values = (role) => arms[role].map((measurements) => measurements[scenario][metric]);
        for (const baseline of baselines) {
          const result = compareMetric(metric, values("candidate"), values(baseline));
          if (result.regressions.length) failures.push({ threads, scenario, metric, baseline, ...result });
        }
      }
    }
  }
  return failures;
}

// Parity is a necessary diagnostic. Product acceptance also needs a prespecified,
// statistically supported application gain and a fresh upstream comparison.
export function requireAdvantage(report, target) {
  const { scenario, metric, minimumBasisPoints } = target ?? {};
  assert.ok(scenarios.includes(scenario) && ["latencyMs", ...required[scenario], ...resources].includes(metric),
    "select an application metric in the protected release policy");
  assert.ok(Number.isSafeInteger(minimumBasisPoints) && minimumBasisPoints > 0 && minimumBasisPoints <= 10000,
    "predeclare a positive minimum gain");
  for (const threads of histories) {
    const values = (role) => report.trials.filter((trial) => trial.dataset.threads === threads && trial.role === role)
      .map((trial) => trial.metrics[scenario][metric]);
    const baseline = values("upstream");
    const candidate = values("candidate");
    const direction = largerIsBetter(metric) ? 1 : -1;
    const improvement = (observed, reference) => {
      assert.ok(reference > 0, "zero comparison denominator");
      const bps = direction * (observed - reference) / reference * 10000;
      assert.ok(Number.isFinite(bps), "nonfinite gain");
      return bps;
    };
    const gains = candidate.map((value, i) => improvement(value, baseline[i])).sort((a, b) => b - a);
    const lower95 = gains[binomialRank(gains.length, 0.95)];
    const medianGain = improvement(summarize(candidate).p50, summarize(baseline).p50);
    assert.ok(Math.min(lower95, medianGain) >= minimumBasisPoints,
      "insufficient application advantage at " + threads + " threads");
  }
}

function liveFloor(policy) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = execFileSync("python3", ["-IB", "tools/nightly.py", "performance-baseline",
    "--repo-root", root, "--measured", policy.upstream.commit, "--candidate", policy.candidate.commit],
    { cwd: root, encoding: "utf8", timeout: 180000, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } });
  return JSON.parse(result);
}

export function accept(receipt, policy, refresh = liveFloor) {
  const failures = qualify(receipt, policy);
  if (failures.length) return { passed: false, failures };
  requireAdvantage(receipt.report, policy.advantage);
  const detected = refresh(policy);
  assert.deepEqual(detected, policy.detected, "upstream changed after preflight");
  return { passed: true, failures, detected, integrated: receipt.report.builds.candidate.integrated,
    qualifiedAgainst: receipt.report.builds.upstream.commit, advantage: policy.advantage };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 3, "Usage: node tools/check-storage-performance-parity.mjs receipt.json");
    const receipt = JSON.parse(readFileSync(process.argv[2], "utf8"));
    assert.ok(process.env.T3_PERF_RELEASE_POLICY, "Missing protected T3_PERF_RELEASE_POLICY file");
    const result = accept(receipt, JSON.parse(readFileSync(process.env.T3_PERF_RELEASE_POLICY, "utf8")));
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ passed: false, reason: error.message }));
    process.exitCode = 1;
  }
}
