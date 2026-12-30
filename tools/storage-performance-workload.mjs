// Exercise the same bundled server and local import path as the hybrid client acceptance test.
// The controller owns the profile, process group and all timing. No executable supplies timings.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const digest = (value) => sha256(JSON.stringify(value));
export const histories = [100, 1_000, 10_000, 100_000];
export const requested = { deleteOldToolCalls: true, backgroundCompactionEnabled: true };
const id = (index) => "0251af00-0000-4000-8000-" + String(index).padStart(12, "0");
const selected = "import:codex:" + id(0);
const target = "/api/orchestration/threads/" + encodeURIComponent(selected);
const prompt = (index, turn) => `Synthetic storageperf${index} entry ${turn} ` + "Saved history. ".repeat(8).trim();
const projectId = "storage-performance";
const now = () => process.hrtime.bigint();
const elapsed = (start) => Number(now() - start) / 1e6;

export function seedHistory(profile, threads) {
  assert.ok(histories.includes(threads), "unsupported history size");
  const workspaceRoot = join(profile, "workspace");
  const homePath = join(profile, "synthetic-codex");
  fs.mkdirSync(workspaceRoot);
  fs.mkdirSync(join(profile, "bin"));
  fs.symlinkSync("/usr/bin/git", join(profile, "bin", "git"));
  fs.mkdirSync(homePath);
  fs.mkdirSync(join(profile, "userdata"));
  const settings = {
    ...requested,
    providerInstances: {
      codex: {
        driver: "codex", enabled: true,
        config: { setupMode: "existing", homePath, binaryPath: join(homePath, "absent-codex") },
      },
    },
  };
  fs.writeFileSync(join(profile, "userdata", "settings.json"), JSON.stringify(settings), { flag: "wx" });
  const hash = createHash("sha256");
  let logicalBytes = 0;
  for (let index = 0; index < threads; index++) {
    const directory = join(profile, "batch-" + Math.floor(index / 100), "2026", "11", "01");
    if (index % 100 === 0) fs.mkdirSync(directory, { recursive: true });
    const records = [{ type: "session_meta", payload: { id: id(index), cwd: workspaceRoot, source: "cli" } }];
    for (let turn = 0; turn < (index === 0 ? 200 : 2); turn++) {
      const text = prompt(index, turn);
      const timestamp = new Date(Date.UTC(2026, 10, 1, 0, 0, turn)).toISOString();
      records.push(turn % 2 === 0
        ? { timestamp, type: "event_msg", payload: { type: "user_message", message: text } }
        : { timestamp, type: "response_item", payload: {
            type: "message", role: "assistant", content: [{ type: "output_text", text }],
          } });
    }
    const transcript = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    fs.writeFileSync(join(directory, `rollout-2026-11-01T00-00-00-${id(index)}.jsonl`), transcript, { flag: "wx" });
    // Only the disposable root varies between arms. Hash every normalized record.
    const canonical = transcript.replace(JSON.stringify(workspaceRoot), '"<workspace>"');
    hash.update(canonical);
    logicalBytes += Buffer.byteLength(canonical);
  }
  return { workspaceRoot, dataset: { threads, logicalBytes, sha256: hash.digest("hex") } };
}

async function rpc(url, tag, payload) {
  const socket = new WebSocket(url);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${tag} timed out`)), 120_000);
      socket.onclose = socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`${tag} disconnected`));
      };
      socket.onopen = () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
      socket.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          for (const frame of Array.isArray(data) ? data : [data]) {
            if (frame._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
            if (frame.requestId !== "1" || frame._tag !== "Exit") continue;
            clearTimeout(timer);
            assert.equal(frame.exit?._tag, "Success", tag + " failed");
            resolve(frame.exit.value);
          }
        } catch (error) {
          clearTimeout(timer);
          reject(error);
        }
      };
    });
  } finally {
    socket.close();
  }
}

async function connect(origin, credential) {
  let cookie;
  const request = async (path, body) => {
    const response = await fetch(origin + path, {
      redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { "content-type": "application/json", "x-t3-orchestration-protocol": "2",
        ...(cookie ? { cookie } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200, path + " failed");
    if (!cookie) {
      cookie = response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
      assert.ok(cookie, "missing local session");
    }
    const buffer = await response.arrayBuffer();
    return { data: JSON.parse(Buffer.from(buffer).toString()), responseBytes: buffer.byteLength };
  };
  await request("/api/auth/browser-session", { credential });
  const call = async (tag, payload = {}) => {
    const { data } = await request("/api/auth/websocket-ticket", {});
    assert.ok(data.ticket);
    const url = new URL("/ws", origin);
    url.protocol = "ws:";
    url.searchParams.set("wsTicket", data.ticket);
    url.searchParams.set("orchestrationProtocol", "2");
    return rpc(url, tag, payload);
  };
  const { environment, settings } = await call("server.getConfig");
  // Keep only the relevant fields. ServerConfig also includes private paths and provider settings.
  const effective = {
    deleteOldToolCalls: settings.deleteOldToolCalls ?? null,
    backgroundCompactionEnabled: settings.backgroundCompactionEnabled ?? null,
    supportsDeletion: environment.capabilities.deleteOldToolCalls ?? null,
    storageCleanup: settings.storageCleanup ?? null,
    databaseMigration: environment.databaseMigration,
  };
  return { call, request, effective };
}

// Measurements are scoped to the server PID. A missing platform counter is never zero-filled.
// Native helper or browser accounting requires a process-tree monitor for qualification.
const clockTicks = process.platform === "linux"
  ? Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })) : null;
function loopbackBytes() {
  if (process.platform !== "linux") return {};
  // An isolated network namespace carries the measured server and its client only.
  // Count TX once, as every loopback packet also appears in RX.
  const row = fs.readFileSync("/proc/net/dev", "utf8").match(/^\s*lo:\s*(.+)$/m);
  assert.ok(row, "missing loopback counters");
  return { networkBytes: Number(row[1].trim().split(/\s+/)[8]) };
}

function counters(pid) {
  if (process.platform !== "linux") return {};
  const read = (name) => fs.readFileSync(`/proc/${pid}/${name}`, "utf8");
  const io = read("io");
  const stat = read("stat");
  // After the closing command name, fields 14 and 15 are process-wide user and system ticks.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    ...loopbackBytes(),
    cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / clockTicks,
    peakRssBytes: Number(read("status").match(/^VmHWM:\s+(\d+)/m)[1]) * 1024,
    diskReadBytes: Number(io.match(/^read_bytes: (\d+)/m)[1]),
    diskWriteBytes: Number(io.match(/^write_bytes: (\d+)/m)[1]),
  };
}

function record(metrics, name, pid, start, before = {}) {
  const latencyMs = elapsed(start);
  const after = counters(pid);
  const values = { latencyMs };
  for (const [key, value] of Object.entries(after))
    values[key] = key === "peakRssBytes" ? value : value - (before[key] ?? 0);
  metrics[name] = values;
}

// Match the running helper and database, as in verify-provider-import-recovery.ts.
// An existing file or environment setting alone cannot establish native selection.
function verifyNativeHelper(pid, executable, database) {
  assert.equal(process.platform, "linux", "native process verification requires Linux");
  const tasks = `/proc/${pid}/task`;
  for (const task of fs.readdirSync(tasks)) {
    try {
      const children = fs.readFileSync(join(tasks, task, "children"), "utf8").trim().split(/\s+/);
      for (const child of children.filter(Boolean)) {
        try {
          if (fs.readlinkSync(`/proc/${child}/exe`) !== executable) continue;
          const [, mode, path] = fs.readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0");
          if (mode === "local" && path === database) return;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  assert.fail("no running packaged native helper for this profile");
}

async function launch(profile, bundle, native) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  listener.close();
  await once(listener, "close");
  const origin = "http://127.0.0.1:" + port;
  const initial = loopbackBytes();
  const start = now();
  const child = spawn(process.execPath, [bundle, "serve", "--base-dir", profile, "--no-browser",
    "--host", "127.0.0.1", "--port", String(port)], {
    cwd: profile, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: profile, TMPDIR: profile, T3CODE_HOME: profile, T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_DEV_SEED: "0", T3CODE_NO_BROWSER: "1", T3_CODE_LS_IMPLEMENTATION: native ? "native" : "upstream",
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false", T3CODE_OTEL_SDK_DISABLED: "true",
      CODEX_HOME: join(profile, "synthetic-codex"), GIT_CONFIG_NOSYSTEM: "1",
      PATH: join(profile, "bin"), NO_COLOR: "1" },
  });
  const closed = once(child, "close");
  const interrupt = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const stop = async (signal = "SIGTERM") => {
    const kill = (value) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, value); } catch (e) { if (e.code !== "ESRCH") throw e; }
    };
    kill(signal);
    const timer = setTimeout(() => kill("SIGKILL"), 10_000);
    try {
      const [code, actual] = await closed;
      assert.ok(signal === actual || (signal === "SIGTERM" && code === 0), "unexpected application exit");
    } finally {
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  };
  let timeout;
  try {
    const credential = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Bundled server startup timed out")), 120_000);
      closed.then(() => reject(new Error("Bundled server exited before startup")), reject);
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on("line", (line) => {
          const match = stripVTControlCharacters(line).match(/http:\/\/127\.0\.0\.1:\d+\/pair#token=[^\s"'<>]+/u);
          if (!match) return;
          const url = new URL(match[0]);
          if (url.origin !== origin) return reject(new Error("unexpected pairing origin"));
          resolve(new URLSearchParams(url.hash.slice(1)).get("token"));
        });
      }
    });
    assert.ok(credential);
    const state = join(profile, "userdata");
    const runtimePath = join(state, "server-runtime.json");
    const readyBy = Date.now() + 10_000;
    while (!fs.existsSync(runtimePath) && Date.now() < readyBy) await delay(10);
    const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    assert.equal(runtime.pid, child.pid);
    assert.equal(runtime.origin, origin);
    const api = await connect(origin, credential);
    if (native) verifyNativeHelper(child.pid, join(dirname(bundle), "native-bin/t3-code-ls-db"),
      join(state, "statev2.omdb"));
    assert.ok(fs.lstatSync(join(state, native ? "statev2.omdb" : "statev2.sqlite")).isFile());
    if (!native) assert.ok(!fs.existsSync(join(state, "statev2.omdb")));
    return { ...api, start, initial, pid: child.pid, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export const threshold = 1024 ** 3;
export function usedBytes(db) {
  const pragma = (name) => db.prepare("PRAGMA " + name).get()[name];
  return (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
}

export function readCanary(db) {
  const rows = db.prepare(`SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
    WHERE turn_item_id IN ('perf:old','perf:protected') ORDER BY turn_item_id`).all();
  const messages = db.prepare(`SELECT message_id, payload_json FROM orchestration_v2_projection_messages
    WHERE thread_id=? ORDER BY message_id`).all(selected);
  assert.ok(messages.length > 0 && rows.some((row) => row.turn_item_id === "perf:protected"),
    "lost protected data");
  return { ids: rows.map((row) => row.turn_item_id), messages: digest(messages),
    protected: digest(rows.find((row) => row.turn_item_id === "perf:protected")), usedBytes: usedBytes(db) };
}

export function checkCanary(before, after, control) {
  assert.ok(before.usedBytes >= threshold, "Labs size threshold was not exercised");
  assert.deepEqual(before.ids, ["perf:old", "perf:protected"]);
  assert.ok(control?.usedBytes >= threshold, "missing disabled Labs control");
  assert.deepEqual(control.ids, before.ids, "deletion ran while disabled");
  assert.ok(control.completed > 0 && after.completed > control.completed, "invalid maintenance order");
  checkLabs(after.config);
  assert.deepEqual(control.config, { ...after.config, deleteOldToolCalls: false });
  assert.equal(control.messages, before.messages);
  assert.equal(control.protected, before.protected);
  assert.deepEqual(after.ids, ["perf:protected"], "scheduled cleanup did not remove the expired step");
  for (const key of ["messages", "protected"]) {
    assert.match(before[key], /^[a-f0-9]{64}$/);
    assert.equal(after[key], before[key], "maintenance changed " + key);
  }
}

// A separate, unmeasured activation check. An isolated server must do the deletion itself.
// Reclaimable pages and a sparse/truncated file would not exercise the production size guard.
function prepareCanary(database) {
  assert.ok(fs.lstatSync(database).isFile());
  const space = fs.statfsSync(database);
  assert.ok(space.bavail * space.bsize >= 4 * threshold, "need 4 GiB of free fixture space for Labs");
  const db = new DatabaseSync(database);
  try {
    const age = "2000-01-01T00:00:00.000Z";
    assert.equal(db.prepare(`UPDATE orchestration_v2_projection_threads SET updated_at=?,
      payload_json=json_set(payload_json,'$.updatedAt',?) WHERE thread_id=?`).run(age, age, selected).changes, 1);
    const insert = db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output)
      VALUES (?, ?, ?, 'dynamic_tool', ?, ?, ?, 0)`);
    for (const [key, ordinal, status] of [["perf:old", 10001, "completed"], ["perf:protected", 10002, "failed"]]) {
      insert.run(key, selected, ordinal, status, age, JSON.stringify({
        id: key, threadId: selected, ordinal, status, type: "dynamic_tool", toolName: "mcp__test_tool",
        input: {}, output: { ok: true }, startedAt: age, updatedAt: age, completedAt: age,
        runId: null, nodeId: null, providerThreadId: null, providerTurnId: null,
        nativeItemRef: null, parentItemId: null, title: null,
      }));
    }
    db.exec("CREATE TABLE perf_resident (payload BLOB NOT NULL)");
    const add = db.prepare("INSERT INTO perf_resident VALUES (zeroblob(1048576))");
    for (let page = 0; page < 1024 && usedBytes(db) < threshold; page++) add.run();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return readCanary(db);
  } finally {
    db.close();
  }
}

async function importHistory(app, workspaceRoot, threads) {
  await app.request("/api/projects/mutate", { type: "project.create", projectId,
    commandId: "perf:create", title: projectId, workspaceRoot });
  // The scanner imports at most 100 transcripts per call. Expose one batch at a time,
  // then verify the complete history from the server with the original files offline.
  const profile = dirname(workspaceRoot);
  const sessions = join(profile, "synthetic-codex", "sessions");
  for (let batch = 0; batch < threads / 100; batch++) {
    fs.renameSync(join(profile, "batch-" + batch), sessions);
    const scan = await app.call("agentSessions.scan");
    const candidate = scan.candidates.find((row) => row.path === workspaceRoot);
    assert.ok(!scan.truncated && candidate?.threadCount === 100 && candidate.sources.includes("codex"),
      "Incomplete application import scan. Do not qualify a truncated history.");
    const imported = await app.call("agentSessions.import", { projectId, expectedWorkspaceRoot: workspaceRoot });
    assert.equal(imported.importedCount, 100);
    assert.equal(imported.skippedCount, 0);
    fs.renameSync(sessions, join(profile, "imported-" + batch));
  }
  const { data } = await app.request("/api/orchestration/shell");
  const all = data.threads.filter((row) => row.projectId === projectId);
  assert.equal(all.length, threads);
  const actual = new Set(all.map((row) => row.id));
  for (let index = 0; index < threads; index++) assert.ok(actual.has("import:codex:" + id(index)));
  return digest(all.map((row) => row.id).sort());
}

async function snapshot(app, metrics) {
  const before = counters(app.pid);
  const start = now();
  const { data, responseBytes } = await app.request(target + "/bounded");
  record(metrics, "thread-open", app.pid, start, before);
  metrics["thread-open"].responseBytes = responseBytes;
  const rows = data.projection.messages.map(({ id, text, streaming }) => ({ id, text, streaming }));
  assert.ok(rows.some((row) => row.text === prompt(0, 199) && !row.streaming));
  assert.ok(data.hasMoreHistory && data.historyCursor);
  const historyBefore = counters(app.pid);
  const historyStart = now();
  const page = await app.request(target + "/history?cursor=" + encodeURIComponent(data.historyCursor));
  record(metrics, "historical-access", app.pid, historyStart, historyBefore);
  metrics["historical-access"].responseBytes = page.responseBytes;
  assert.ok(page.data.items.length > 0);
  return digest({ rows, history: page.data.items });
}

export function checkLabs(settings) {
  assert.equal(settings.supportsDeletion, true, "application does not support Labs deletion");
  for (const key of Object.keys(requested)) assert.equal(settings[key], true, "disabled " + key);
}

export async function runTrial({ role, bundle, threads, profile, probe }) {
  const native = role !== "upstream";
  const { workspaceRoot, dataset } = seedHistory(profile, threads);
  const state = join(profile, "userdata");
  const database = join(state, native ? "statev2.omdb" : "statev2.sqlite");
  const metrics = {};
  let app;
  let effective;
  const start = async () => {
    app = await launch(profile, bundle, native);
    if (!native) checkLabs(app.effective);
    effective ??= app.effective;
    assert.deepEqual(app.effective, effective, "runtime settings changed on reopen");
  };
  const stop = async (signal) => {
    const current = app;
    app = null;
    await current.stop(signal);
  };
  try {
    await start();
    const before = counters(app.pid);
    const begin = now();
    const shell = await importHistory(app, workspaceRoot, threads);
    record(metrics, "history-import", app.pid, begin, before);
    metrics["history-import"].threadsPerSecond = threads * 1000 / metrics["history-import"].latencyMs;
    await stop();
    if (probe) {
      assert.ok(!native);
      const initial = prepareCanary(database);
      // Observe completed scheduled passes on the same database, first disabled and then
      // enabled. A change independent of the switch must not be counted as Labs evidence.
      const settingsPath = join(state, "settings.json");
      const settings = fs.readFileSync(settingsPath, "utf8");
      const stamp = join(state, "compacted-at-v2");
      const pass = async (enabled) => {
        fs.rmSync(stamp, { force: true });
        fs.writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(settings), deleteOldToolCalls: enabled }));
        app = await launch(profile, bundle, native);
        assert.deepEqual(app.effective, { ...effective, deleteOldToolCalls: enabled });
        const deadline = Date.now() + 180_000;
        while (!fs.existsSync(stamp)) {
          assert.ok(Date.now() < deadline, "no completed scheduled maintenance pass");
          await delay(500);
        }
        const completed = Number(fs.readFileSync(stamp, "utf8"));
        assert.ok(Number.isSafeInteger(completed) && completed > 0);
        const config = app.effective;
        await stop();
        const db = new DatabaseSync(database, { readOnly: true });
        try {
          return { ...readCanary(db), completed, config };
        } finally {
          db.close();
        }
      };
      const control = await pass(false);
      const final = await pass(true);
      checkCanary(initial, final, control);
      return { dataset, effective, initial, control, final };
    }
    await start();
    record(metrics, "cold-start", app.pid, app.start, app.initial);
    const opened = await snapshot(app, metrics);
    const searchBefore = counters(app.pid);
    const searchStart = now();
    const result = await app.call("orchestration.searchThreads", { query: "storageperf0" });
    record(metrics, "search", app.pid, searchStart, searchBefore);
    assert.ok(result.matches.some((row) => row.threadId === selected));
    await stop();
    await start();
    record(metrics, "warm-start", app.pid, app.start, app.initial);
    assert.equal(await snapshot(app, {}), opened, "warm read changed saved history");
    await stop("SIGKILL");
    await start();
    const recovered = await snapshot(app, {});
    record(metrics, "restart-recovery", app.pid, app.start, app.initial);
    assert.equal(recovered, opened, "crash recovery changed saved history");
    const { data } = await app.request("/api/orchestration/shell");
    const reopenedShell = digest(data.threads.filter((row) => row.projectId === projectId).map((row) => row.id).sort());
    assert.equal(reopenedShell, shell, "crash recovery changed thread membership");
    await stop();
    const disk = { engine: native ? "omdb" : "sqlite" };
    if (!native) {
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        disk.journalMode = db.prepare("PRAGMA journal_mode").get().journal_mode;
        disk.usedBytes = usedBytes(db);
        // synchronous is connection-local. An inspector's PRAGMA cannot prove writer durability.
      } finally { db.close(); }
    }
    const files = [database, database + "-wal", database + "-shm"].filter((path) => fs.existsSync(path));
    const physicalBytes = files.reduce((sum, path) => sum + fs.statSync(path).blocks * 512, 0);
    assert.ok(physicalBytes > 0);
    metrics["restart-recovery"].physicalBytes = physicalBytes;
    return { dataset, effective, disk, metrics, evidence: { shell, reopenedShell, opened, recovered, signal: "SIGKILL" } };
  } finally {
    if (app) await stop();
  }
}
