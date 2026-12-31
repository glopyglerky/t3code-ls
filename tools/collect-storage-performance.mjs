#!/usr/bin/env node
// node tools/collect-storage-performance.mjs REPORT [--upstream DIR] [--previous DIR]
//   [--candidate DIR] [--pairs 1..1000] [--histories 100,1000,10000,100000] [--probe-labs]
// Use clean, separately built trees in a loopback-only namespace. The Labs control needs
// 4 GiB free in T3_CODE_LS_TEST_TMPDIR. Never use installed application profiles.
// A single-arm run is diagnostic. A comparison always exercises the upstream Labs canary.
// Only a protected runner may set T3_PERF_SIGNING_KEY to an Ed25519 PEM file. The checker
// requires a separate T3_PERF_RELEASE_POLICY JSON file with publicKey (PEM), platform, arch,
// and {commit, buildSha256} per role from the latest upstream, last accepted LS and candidate
// build jobs. Never derive the expected pins or verification key from the report being tested.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collectorHash, order, protocol, roles, summaries } from "./check-storage-performance-parity.mjs";
import { digest, histories, runTrial, sha256 } from "./storage-performance-workload.mjs";

const json = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const buffer = Buffer.allocUnsafe(256 * 1024);
function fileHash(path) {
  const hash = createHash("sha256");
  const fd = fs.openSync(path, "r");
  try {
    for (;;) {
      const count = fs.readSync(fd, buffer);
      if (!count) return hash.digest("hex");
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function bundleHash(path) {
  const entries = fs.readdirSync(path, { recursive: true }).sort().flatMap((name) => {
    const file = join(path, name);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isDirectory() || stat.isFile(), "unexpected link or special file in server bundle");
    return stat.isFile() ? [[name, fileHash(file)]] : [];
  });
  assert.ok(entries.length);
  return digest(entries);
}

export function identifyBuild(root, role) {
  const git = (...args) => execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
  assert.equal(fs.realpathSync(git("rev-parse", "--show-toplevel")), root);
  assert.equal(git("status", "--porcelain", "--untracked-files=normal"), "", "dirty source tree");
  const dist = join(root, "apps/server/dist");
  assert.equal(fs.realpathSync(dist), dist, "unexpected server bundle location");
  const build = {
    commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
    server: fileHash(join(dist, "bin.mjs")), bundle: bundleHash(dist),
    runtime: fileHash(process.execPath), compiler: { node: process.version, v8: process.versions.v8 },
    dependencies: fileHash(join(root, "pnpm-lock.yaml")),
  };
  // Record source policy separately from runtime settings. Never equate a source default
  // with the actual durability of a writer connection.
  const policyPath = join(root, role === "upstream"
    ? "apps/server/src/persistence/Sqlite.ts" : "crates/storage/src/backend.rs");
  const policy = fs.readFileSync(policyPath, "utf8");
  build.writerSource = { sha256: sha256(policy), declarations: [...new Set(
    policy.match(/PRAGMA (?:synchronous|journal_mode|checkpoint_fullfsync) = [A-Z]+|set_durability\(Durability::\w+\)/g) ?? [],
  )] };
  if (role === "upstream") {
    assert.ok(!fs.existsSync(join(dist, "native-bin/t3-code-ls-db")));
    const retention = fs.readFileSync(join(root, "apps/server/src/orchestration-v2/StepRetention.ts"), "utf8");
    build.retentionSource = { sha256: sha256(retention),
      ageLimits: retention.match(/^const [A-Z_]+_DAYS = \d+;/gm) ?? [] };
    build.storageSource = fileHash(join(root, "apps/server/src/persistence/DatabaseStorage.ts"));
  } else {
    const db = join(dist, "native-bin/t3-code-ls-db");
    fs.accessSync(db, fs.constants.X_OK);
    build.nativeDatabase = fileHash(db);
    const manifest = json(join(dist, "native-bin/manifest.json"));
    assert.equal(manifest.files["t3-code-ls-db"], build.nativeDatabase);
    build.integrated = json(join(root, "upstream.lock.json")).upstream.commit;
    const lock = join(root, "toolchain.lock.json");
    const pin = json(lock).compatibility;
    // This identifies the locked compiler, not evidence of its use. The trusted build pin
    // must come from the build job that verified its compiler installation and invocation.
    build.compiler.lock = { sha256: fileHash(lock), compiler: pin.compiler_revision,
      coordinator: pin.coordinator_revision, release: pin.release };
  }
  return build;
}

function hardware(tmp) {
  const cpus = os.cpus();
  const disk = fs.statfsSync(tmp);
  return { host: sha256(os.hostname()), platform: process.platform, arch: process.arch,
    kernel: os.release(), cpu: cpus[0].model, cores: cpus.length, ramBytes: os.totalmem(),
    filesystem: disk.type, blockBytes: disk.bsize, device: fs.statSync(tmp).dev };
}

export function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    upstream: { type: "string" }, previous: { type: "string" }, candidate: { type: "string" },
    histories: { type: "string", default: "100" }, pairs: { type: "string", default: "1" },
    "probe-labs": { type: "boolean" },
  } });
  assert.equal(positionals.length, 1, "pass a new receipt path and one or all three build roots");
  const selected = roles.filter((role) => values[role]);
  assert.ok(selected.length === 1 || selected.length === roles.length);
  assert.ok(!values["probe-labs"] || selected.includes("upstream"));
  const pairs = Number(values.pairs);
  assert.ok(Number.isInteger(pairs) && pairs >= 1 && pairs <= 1000);
  const sizes = values.histories.split(",").map(Number);
  assert.ok(sizes.every((n, i) => histories.includes(n) && (i === 0 || n > sizes[i - 1])));
  const roots = Object.fromEntries(selected.map((role) => [role, fs.realpathSync(values[role])]));
  assert.equal(new Set(Object.values(roots)).size, selected.length, "each role needs its own build");
  return { file: resolve(positionals[0]), roots, sizes, pairs, probe: selected.length === 3 || values["probe-labs"] };
}

async function collect({ file, roots, sizes, pairs, probe }) {
  assert.notEqual(process.platform, "win32", "requires isolated POSIX process groups");
  assert.ok(!fs.existsSync(file), "refusing to replace an existing receipt");
  assert.ok(Object.values(os.networkInterfaces()).flat().every((address) => address.internal),
    "run in an isolated loopback-only network namespace");
  const tmp = fs.realpathSync(process.env.T3_CODE_LS_TEST_TMPDIR ?? os.tmpdir());
  const builds = {};
  for (const [role, root] of Object.entries(roots)) {
    assert.ok(tmp !== root && !tmp.startsWith(root + sep), "use a scratch volume outside source");
    builds[role] = identifyBuild(root, role);
  }
  const report = { protocol, scope: "server", pairs, builds, hardware: hardware(tmp), collector: collectorHash(),
    resourceScope: "server PID CPU/IO and lifetime peak RSS, namespace loopback TX, database and WAL allocation after close",
    started: new Date().toISOString(), trials: [] };
  const sample = async (role, threads, probe = false) => {
    const profile = fs.mkdtempSync(join(tmp, "t3-perf-"));
    try {
      const bundle = join(roots[role], "apps/server/dist/bin.mjs");
      const build = builds[role];
      assert.equal(fileHash(bundle), build.server);
      const result = await runTrial({ role, bundle, threads, profile, probe });
      assert.equal(fileHash(bundle), build.server);
      return { role, build: digest(build), ...result };
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  };
  if (probe) report.labs = await sample("upstream", histories[0], true);
  for (const threads of sizes) {
    for (let pair = 0; pair < pairs; pair++) {
      for (const role of order(pair)) {
        if (roots[role]) report.trials.push({ pair, ...await sample(role, threads) });
      }
    }
  }
  for (const [role, root] of Object.entries(roots))
    assert.deepEqual(identifyBuild(root, role), builds[role], "build or source changed during collection");
  assert.deepEqual(hardware(tmp), report.hardware);
  assert.equal(collectorHash(), report.collector);
  report.finished = new Date().toISOString();
  report.summary = summaries(report.trials);
  const receipt = { report };
  if (process.env.T3_PERF_SIGNING_KEY) {
    const key = createPrivateKey(fs.readFileSync(process.env.T3_PERF_SIGNING_KEY));
    assert.equal(key.asymmetricKeyType, "ed25519");
    receipt.signature = sign(null, Buffer.from(JSON.stringify(report)), key).toString("base64");
  }
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ measuredTrials: report.trials.length, reportSha256: digest(report),
    scope: "server import, startup, history, search, crash recovery. No release qualification." }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await collect(options(process.argv.slice(2)));
