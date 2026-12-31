import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { bundleHash, options } from "./collect-storage-performance.mjs";
import {
  accept, requireAdvantage, collectorHash, compareMetric, minimumPairs, order, protocol, qualify, roles, summaries, summarize,
} from "./check-storage-performance-parity.mjs";
import {
  checkCanary, checkLabs, digest, readCanary, requested, seedHistory, threshold, usedBytes,
} from "./storage-performance-workload.mjs";

function directory(t) {
  const dir = fs.mkdtempSync(join(process.env.T3_CODE_LS_TEST_TMPDIR ?? os.tmpdir(), "t3-perf-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const seal = (report) => ({ report,
  signature: sign(null, Buffer.from(JSON.stringify(report)), privateKey).toString("base64") });
const hash = digest("controlled-fixture");
const effective = { ...requested, supportsDeletion: true, retention: { days: 30 }, durability: { mode: "full" } };
const canary = {
  initial: { ids: ["perf:old", "perf:protected"], messages: hash, protected: hash, usedBytes: threshold },
  control: { ids: ["perf:old", "perf:protected"], messages: hash, protected: hash, usedBytes: threshold,
    completed: 1, config: { ...effective, deleteOldToolCalls: false } },
  final: { ids: ["perf:protected"], messages: hash, protected: hash, usedBytes: threshold,
    completed: 2, config: effective },
};

// Test-only ephemeral authority. The CLI does not accept a key or build pins in the receipt.
function fixture() {
  const policy = { publicKey: publicKey.export({ format: "pem", type: "spki" }), platform: "linux", arch: "x64" };
  const builds = {};
  for (const [index, role] of roles.entries()) {
    const commit = String(index + 1).repeat(40);
    const build = { commit, tree: commit, server: hash, bundle: hash, runtime: hash, nativeDatabase: hash,
      integrated: "1".repeat(40), compiler: { node: "test", v8: "test" } };
    builds[role] = build;
    policy[role] = { commit, buildSha256: digest(build) };
  }
  const report = { protocol, scope: "application", pairs: minimumPairs, builds, collector: collectorHash(),
    hardware: { platform: "linux", arch: "x64", cpu: "test", cores: 4, ramBytes: 1024, host: hash },
    labs: { ...structuredClone(canary), build: digest(builds.upstream), effective: structuredClone(effective) },
    trials: [], summary: {} };
  return { report, policy };
}

test("old configuration claims, missing signer, substitutions and diagnostic scope fail closed", (t) => {
  const forged = { upstream: { labsVerified: true, labsOldToolCallDeletion: true } };
  assert.throws(() => qualify(forged), /signed/);
  const { report, policy } = fixture();
  const receipt = seal(report);
  assert.throws(() => qualify(receipt, {}), /signed/);
  report.labs.effective.deleteOldToolCalls = false;
  assert.throws(() => qualify(receipt, policy), /signature/);
  assert.throws(() => qualify(seal(report), policy), /disabled/);
  report.labs.effective.deleteOldToolCalls = true;
  report.scope = "server";
  assert.throws(() => qualify(seal(report), policy), /server-only/);
  const path = join(directory(t), "unsigned.json");
  fs.writeFileSync(path, JSON.stringify(forged));
  const cli = fileURLToPath(new URL("./check-storage-performance-parity.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, path], { encoding: "utf8", env: {} });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /"passed":false/);
});

test("freshly signed reports cannot substitute source, executable, collector or Labs evidence", () => {
  for (const [mutate, error] of [
    [(r) => { r.builds.previous.commit = "f".repeat(40); }, /revision/],
    [(r) => { r.builds.candidate.nativeDatabase = "b".repeat(64); }, /binding/],
    [(r) => { r.collector = hash; }, /collector/],
    [(r) => { r.labs.initial.usedBytes--; }, /threshold/],
    [(r) => { r.labs.final.ids = r.labs.initial.ids; }, /scheduled/],
    [(r) => { r.labs.control.ids = r.labs.final.ids; }, /disabled/],
    [(r) => { delete r.labs.control; }, /control/],
    [(r) => { r.labs.final.messages = "f".repeat(64); }, /changed/],
    [(r) => { r.labs.effective.supportsDeletion = false; }, /support/],
    [(r) => { r.labs.effective.backgroundCompactionEnabled = false; }, /disabled/],
    [() => {}, /incomplete/],
  ]) {
    const { report, policy } = fixture();
    mutate(report);
    assert.throws(() => qualify(seal(report), policy), error);
  }
});

test("trial ordering, tails, uncertainty, throughput and invalid inputs", () => {
  assert.deepEqual([0, 1, 2].map((index) => order(index)[0]), roles);
  const flat = Array(100).fill(10);
  const fast = Array(100).fill(9);
  assert.deepEqual(summarize(flat), { count: 100, p50: 10, p95: 10, p99: 10, median95: [10, 10] });
  assert.equal(summarize([1]).median95, null);
  assert.deepEqual(compareMetric("latencyMs", flat, flat).regressions, []);
  assert.deepEqual(compareMetric("eligiblePerSecond", flat, fast).regressions, []);
  assert.ok(compareMetric("bytesPerSecond", fast, flat).regressions.includes("p50"));
  assert.ok(compareMetric("latencyMs", flat, fast).regressions.includes("p95"));
  assert.deepEqual(compareMetric("latencyMs", fast.with(98, 11).with(99, 12), flat).regressions, ["p99"]);
  const alternating = flat.map((x, i) => x + (i % 2 ? 1 : -1));
  assert.ok(compareMetric("latencyMs", alternating, flat).upper95 > 0);
  assert.throws(() => compareMetric("cpuMs", flat.slice(1), flat), /unpaired/);
  assert.throws(() => summarize([NaN]));
  assert.throws(() => summaries([{ dataset: { threads: 100 }, metrics: { send: { latencyMs: -1 } } }]));
});

test("synthetic fixtures normalize only disposable paths and expose bounded batches", (t) => {
  const dir = directory(t);
  const first = seedHistory(dir, 100);
  const second = seedHistory(directory(t), 100);
  assert.deepEqual(first.dataset, second.dataset);
  const large = directory(t);
  const third = seedHistory(large, 1000);
  assert.notEqual(first.dataset.sha256, third.dataset.sha256);
  assert.equal(fs.readdirSync(join(large, "batch-9/2026/11/01")).length, 100);
  assert.throws(() => seedHistory(directory(t), 101));
  assert.throws(() => checkLabs(requested), /support/);
  assert.throws(() => options(["file", "--candidate", dir, "--probe-labs"]));
  assert.throws(() => options(["file", "--candidate", dir, "--pairs", "-1"]));
  const out = options(["file", "--candidate", dir]);
  assert.deepEqual(out.sizes, [100]);
  const file = join(dir, "userdata/settings.json");
  const before = bundleHash(join(dir, "userdata"));
  fs.appendFileSync(file, " ");
  assert.notEqual(before, bundleHash(join(dir, "userdata")));
  fs.symlinkSync(file, join(dir, "userdata/linked"));
  assert.throws(() => bundleHash(join(dir, "userdata")), /link/);
});

test("live SQLite accounting excludes freed pages and rejects protected-record loss", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_messages(thread_id TEXT, message_id TEXT, payload_json TEXT);
      INSERT INTO orchestration_v2_projection_turn_items VALUES ('perf:old','expired'),('perf:protected','keep');
      INSERT INTO orchestration_v2_projection_messages VALUES
        ('import:codex:0251af00-0000-4000-8000-000000000000','user','keep');
      CREATE TABLE filler (data BLOB);
      INSERT INTO filler VALUES (zeroblob(262144));`);
    const before = readCanary(db);
    db.exec("DROP TABLE filler");
    assert.ok(usedBytes(db) < before.usedBytes);
    assert.ok(db.prepare("PRAGMA freelist_count").get().freelist_count > 0);
    db.exec("DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id='perf:old'");
    assert.throws(() => checkCanary(before, readCanary(db)), /threshold/);
    db.exec("DELETE FROM orchestration_v2_projection_messages");
    assert.throws(() => readCanary(db), /protected/);
  } finally { db.close(); }
});

test("kill an owned writer mid-transaction, reopen, reject over-capacity writes and retry", async (t) => {
  const path = join(directory(t), "fault.sqlite");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE history (id TEXT PRIMARY KEY, content BLOB);" +
      "INSERT INTO history VALUES ('user','preserve'), ('old','expired'); BEGIN IMMEDIATE;" +
      "DELETE FROM history WHERE id='old'");
    process.stdout.write("ready");
    process.stdin.resume();
  `, path], { env: {}, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  try {
    const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    assert.equal(ready.toString(), "ready");
    const competing = new DatabaseSync(path);
    try {
      assert.throws(() => competing.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"), /locked/);
      assert.equal(competing.prepare("SELECT COUNT(*) AS n FROM history").get().n, 2);
    } finally { competing.close(); }
  } finally {
    child.kill("SIGKILL");
    assert.equal((await closed)[1], "SIGKILL");
  }
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM history").get().n, 2);
    db.exec("PRAGMA max_page_count=4");
    assert.throws(() => db.exec("INSERT INTO history VALUES ('overflow',zeroblob(1048576))"), /full/);
    const remove = db.prepare("DELETE FROM history WHERE id='old'");
    assert.equal(remove.run().changes, 1);
    assert.equal(remove.run().changes, 0);
    assert.equal(db.prepare("SELECT content FROM history WHERE id='user'").get().content, "preserve");
  } finally { db.close(); }
});

test("a complete signed matrix is checked against each baseline from raw, ordered trials", () => {
  const { report, policy } = fixture();
  const metrics = Object.fromEntries(Object.entries(protocol.required).map(([name, keys]) => [
    name, Object.fromEntries(["latencyMs", ...keys, ...protocol.resources].map((key) => [key, 10])),
  ]));
  const evidence = { shell: hash, reopenedShell: hash, opened: hash, recovered: hash, signal: "SIGKILL" };
  for (const threads of protocol.histories) {
    const dataset = { threads, logicalBytes: threads * 1024, sha256: digest(threads) };
    for (let pair = 0; pair < minimumPairs; pair++) {
      for (const role of order(pair))
        report.trials.push({ role, pair, build: digest(report.builds[role]), dataset, effective, metrics, evidence });
    }
  }
  report.summary = summaries(report.trials);
  assert.deepEqual(qualify(seal(report), policy), []);
  const target = { scenario: "thread-open", metric: "latencyMs", minimumBasisPoints: 500 };
  assert.throws(() => requireAdvantage(report, undefined), /application metric/);
  assert.throws(() => requireAdvantage(report, { ...target, minimumBasisPoints: 0 }), /positive/);
  assert.throws(() => requireAdvantage(report, target), /insufficient application advantage/);
  const better = structuredClone(report);
  for (const trial of better.trials.filter((t) => t.role === "candidate")) {
    trial.metrics = { ...metrics, "thread-open": { ...metrics["thread-open"], latencyMs: 9 } };
  }
  better.summary = summaries(better.trials);
  const detected = { main: policy.upstream.commit, nightly: "f".repeat(40), tag: "tag", releaseId: 1 };
  const release = { ...policy, detected, advantage: target };
  const signed = seal(better);
  assert.ok(accept(signed, release, () => detected).passed);
  assert.throws(() => accept(signed, release, () => ({ ...detected, nightly: "e".repeat(40) })), /upstream changed/);
  for (const t of better.trials.filter((t) => t.role === "candidate" && t.dataset.threads === 100).slice(0, 49))
    t.metrics = metrics;
  assert.throws(() => requireAdvantage(better, target), /insufficient application advantage/);
  const first = report.trials[0];
  first.metrics = { ...metrics, sync: { ...metrics.sync, bytesPerSecond: 11 } };
  report.summary["100/upstream/sync/bytesPerSecond"].p99++;
  assert.throws(() => qualify(seal(report), policy), /summary/);
  const last = report.trials.filter((trial) => trial.role === "previous" && trial.dataset.threads === 100);
  for (const trial of last.slice(-2)) trial.metrics = first.metrics;
  report.summary = summaries(report.trials);
  const failures = qualify(seal(report), policy);
  assert.deepEqual(failures.map(({ baseline, scenario, metric }) => [baseline, scenario, metric]),
    [["previous", "sync", "bytesPerSecond"]]);
  first.evidence = { ...evidence, recovered: "b".repeat(64) };
  assert.throws(() => qualify(seal(report), policy));
  first.evidence = evidence;
  first.pair = 1;
  assert.throws(() => qualify(seal(report), policy));
});
