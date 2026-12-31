// Supplemental macOS production-service measurements. Pass a JSON config with
// independently verified immutable source roots, commit/tree IDs and native
// helper SHA-256/build-profile pins. Debug or unclassified helpers are ineligible.
// This does not relax the packaged application collector, platform qualification,
// Labs canary, protected baseline/compiler policy or release checker. Its result
// is always service-scoped, never full application acceptance.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { order, summarize } from "./check-storage-performance-parity.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const iso = "2026-11-01T00:00:00.000Z";
const providerInstanceId = "codex";
const projectId = "storage-performance";
export const threadId = (index) => `perf:${String(index).padStart(6, "0")}`;
export const queries = ["storageperf000000", "cafe", "東京", "missingneedle"];

export function fixture(threads) {
  assert.ok([100, 1000].includes(threads), "bounded service history required");
  return Array.from({ length: threads }, (_, index) => ({
    id: threadId(index),
    messages: Array.from({ length: index === 0 ? 200 : 2 }, (_, turn) => ({
      id: `message:${index}:${turn}`,
      role: turn % 2 === 0 ? "user" : "assistant",
      text:
        `Saved storageperf${String(index).padStart(6, "0")} turn ${turn}. Café 東京 😀 "exact"\n` +
        "Saved history. ".repeat(8),
    })),
  }));
}

export function normalizeSearch(result) {
  return result.matches.map((row) => ({
    threadId: row.threadId,
    source: row.source,
    ...(row.messageId === undefined ? {} : { messageId: row.messageId }),
    ...(row.snippet === undefined ? {} : { snippet: row.snippet }),
  }));
}

export function validate(config) {
  assert.equal(config.scope, "storage-search-services");
  assert.ok(Number.isInteger(config.pairs) && config.pairs >= 1 && config.pairs <= 3);
  const startPair = config.startPair ?? 0;
  assert.ok(Number.isInteger(startPair) && startPair >= 0 && startPair + config.pairs <= 3);
  const selectedRoles = config.roles ?? ["upstream", "previous", "candidate"];
  assert.ok(
    selectedRoles.length > 0 &&
      selectedRoles.every((role) => ["upstream", "previous", "candidate"].includes(role)),
  );
  assert.equal(new Set(selectedRoles).size, selectedRoles.length);
  const selectedQueries = config.queries ?? queries;
  assert.ok(
    selectedQueries.length > 0 && selectedQueries.every((query) => queries.includes(query)),
  );
  assert.equal(new Set(selectedQueries).size, selectedQueries.length);
  assert.ok(
    Number.isInteger(config.queryRounds ?? 3) &&
      (config.queryRounds ?? 3) >= 1 &&
      (config.queryRounds ?? 3) <= 3,
  );
  assert.ok(
    config.histories.length &&
      config.histories.every(
        (n, i) => [100, 1000].includes(n) && (i === 0 || n > config.histories[i - 1]),
      ),
  );
  const roots = [];
  for (const role of ["upstream", "previous", "candidate"]) {
    const build = config.builds[role];
    assert.match(build.commit, /^[a-f0-9]{40}$/);
    assert.match(build.tree, /^[a-f0-9]{40}$/);
    assert.ok(isAbsolute(build.source));
    roots.push(fs.realpathSync(build.source));
    if (role !== "upstream") {
      assert.equal(
        build.profile,
        "release",
        "native performance inputs require an independently verified release build; debug/unclassified helpers are ineligible",
      );
      assert.ok(isAbsolute(build.helper));
      assert.match(build.helperSha256, /^[a-f0-9]{64}$/);
      assert.equal(hash(fs.readFileSync(build.helper)), build.helperSha256);
    }
  }
  assert.equal(new Set(roots).size, 3);
  assert.equal(new Set(Object.values(config.builds).map((build) => build.commit)).size, 3);
  assert.ok(isAbsolute(config.scratch));
  assert.ok(isAbsolute(config.output));
  assert.ok(!fs.existsSync(config.output), "refusing to replace a measurement");
  assert.ok(
    !fs.existsSync(config.output + ".partial"),
    "refusing to replace a retained partial measurement",
  );
}

function observeNative(helper, database) {
  assert.equal(process.platform, "darwin", "this observer is scoped to macOS");
  const children = execFileSync("/usr/bin/pgrep", ["-P", String(process.pid)], {
    encoding: "utf8",
    timeout: 5000,
  })
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  assert.ok(children.length > 0 && children.length <= 16);
  for (const pid of children) {
    const args = execFileSync("/bin/ps", ["-p", pid, "-o", "command="], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (!args.startsWith(helper + " ") || !args.endsWith(" " + database)) continue;
    const text = execFileSync("/usr/sbin/lsof", ["-a", "-p", pid, "-d", "txt", "-Fn"], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.ok(text.split("\n").includes("n" + helper), "native executable mapping mismatch");
    const opened = execFileSync("/usr/sbin/lsof", ["-a", "-p", pid, "--", database], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.ok(opened.includes(database), "helper does not own the measured database");
    return {
      helperSha256: hash(fs.readFileSync(helper)),
      mode: args.slice(helper.length + 1, -database.length - 1),
    };
  }
  assert.fail("no observed official native helper for this isolated profile");
}

async function worker(input) {
  const { build, role, profile, threads, phase } = input;
  assert.ok(["seed", "reopen"].includes(phase));
  const native = role !== "upstream";
  const marker = JSON.parse(
    fs.readFileSync(join(profile, "service-measurement-profile.json"), "utf8"),
  );
  assert.equal(marker.datasetSha256, hash(JSON.stringify(fixture(threads))));
  const require = createRequire(join(build.source, "apps/server/package.json"));
  const external = (name) => import(pathToFileURL(require.resolve(name)).href);
  const source = (name) => import(pathToFileURL(join(build.source, name)).href);
  const importStart = performance.now();
  const [Effect, Layer, NodeServices, DateTime, SqlClient, Projection, Projects, Search] =
    await Promise.all([
      external("effect/Effect"),
      external("effect/Layer"),
      external("@effect/platform-node/NodeServices"),
      external("effect/DateTime"),
      external("effect/sql/SqlClient"),
      source("apps/server/src/orchestration-v2/ProjectionStore.ts"),
      source("apps/server/src/orchestration-v2/ProjectStore.ts"),
      source("apps/server/src/orchestration-v2/ThreadSearch.ts"),
    ]);
  let base, layers, transactions;
  const requestTimings = [];
  const database = join(profile, native ? "statev2.omdb" : "statev2.sqlite");
  assert.equal(
    fs.existsSync(database),
    phase === "reopen",
    "unexpected profile database ownership",
  );
  if (native) {
    assert.equal(hash(fs.readFileSync(build.helper)), build.helperSha256);
    const [Omdb, Client, Database, NativeProjection, NativeProjects, NativeSearch, Tx] =
      await Promise.all([
        source("apps/server/src/persistence/Omdb.ts"),
        source("apps/server/src/persistence/RedbClient.ts"),
        source("apps/server/src/orchestration-v2/NativeDatabase.ts"),
        source("apps/server/src/orchestration-v2/NativeProjectionStore.ts"),
        source("apps/server/src/orchestration-v2/NativeProjectRows.ts"),
        source("apps/server/src/orchestration-v2/NativeThreadSearch.ts"),
        source("apps/server/src/persistence/PersistenceTransactions.ts"),
      ]);
    transactions = Tx.PersistenceTransactions;
    base = Layer.unwrap(
      Omdb.make({ executable: build.helper, databasePath: database }).pipe(
        Effect.map(({ database: owner, client }) => {
          // Optional observation only: preserve the original owner, transaction
          // functions, arguments, result and failure channels.
          const observed = input.traceRequests
            ? {
                ...client,
                request: (...args) =>
                  Effect.gen(function* () {
                    const start = performance.now();
                    const result = yield* client.request(...args);
                    requestTimings.push({
                      operation: args[0],
                      kind: args[1]?.query?.kind ?? null,
                      elapsedMs: performance.now() - start,
                    });
                    return result;
                  }),
              }
            : client;
          return Layer.mergeAll(
            Layer.succeed(Client.RedbClient, observed),
            Layer.succeed(Database.NativeDatabase, owner),
          );
        }),
      ),
    );
    layers = Layer.mergeAll(
      NativeProjection.layer,
      NativeSearch.layer,
      Tx.redbLayer,
      Projects.layerWithRows.pipe(Layer.provide(NativeProjects.layer)),
    );
  } else {
    const Sqlite = await source("apps/server/src/persistence/Sqlite.ts");
    base = Sqlite.layerFromPath(database);
    layers = Layer.mergeAll(Projection.layer, Projects.layer, Search.layer);
  }
  const NodeCrypto = await external("@effect/platform-node/NodeCrypto");
  const moduleImportMs = performance.now() - importStart;
  const values = fixture(threads);
  const datasetSha256 = hash(JSON.stringify(values));
  const time = DateTime.makeUnsafe(iso);
  const results = {
    role,
    phase,
    threads,
    datasetSha256,
    moduleImportMs,
    artifactProfile: build.profile ?? "unclassified",
    performanceQualified: false,
    seedTransactionScope: "project then one atomic thread history",
    searches: [],
  };
  const begin = performance.now();
  const program = Effect.gen(function* () {
    const projections = yield* Projection.ProjectionStoreV2;
    const projects = yield* Projects.ProjectStoreV2;
    const search = yield* Search.ThreadSearch;
    results.persistenceAndServiceStartupMs = performance.now() - begin;
    results.nativeSelection = native ? observeNative(build.helper, database) : null;
    if (phase === "seed") {
      const seedStart = performance.now();
      const tx = yield* native ? transactions : SqlClient.SqlClient;
      yield* tx.withTransaction(
        projects.apply({
          sequence: 0,
          eventId: "project-created",
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: iso,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Saved project",
            workspaceRoot: "/synthetic/workspace",
            defaultModelSelection: null,
            scripts: [],
            createdAt: iso,
            updatedAt: iso,
          },
        }),
      );
      for (const row of values) {
        yield* tx.withTransaction(
          Effect.gen(function* () {
            yield* projections.apply({
              id: `created:${row.id}`,
              type: "thread.created",
              threadId: row.id,
              providerInstanceId,
              occurredAt: time,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: row.id,
                projectId,
                title: row.id,
                providerInstanceId,
                modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                linkedPullRequest: null,
                branchPullRequest: null,
                activeProviderThreadId: null,
                lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: row.id },
                forkedFrom: null,
                createdAt: time,
                updatedAt: time,
                archivedAt: null,
                settledAt: null,
                settledOverride: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            });
            for (const [turn, message] of row.messages.entries()) {
              const messageTime = DateTime.makeUnsafe(Date.parse(iso) + turn * 1000);
              yield* projections.apply({
                id: `event:${message.id}`,
                type: "message.updated",
                threadId: row.id,
                providerInstanceId,
                occurredAt: messageTime,
                payload: {
                  ...message,
                  threadId: row.id,
                  createdBy: message.role === "user" ? "user" : "agent",
                  creationSource: message.role === "user" ? "web" : "provider",
                  runId: null,
                  nodeId: null,
                  attachments: [],
                  streaming: false,
                  createdAt: messageTime,
                  updatedAt: messageTime,
                },
              });
            }
          }),
        );
      }
      results.seedMs = performance.now() - seedStart;
    }
    const historyStart = performance.now();
    const records = yield* projections.getThreadRecords(threadId(0), ["messages"]);
    results.historyReadMs = performance.now() - historyStart;
    const history = records.messages.map(({ id, role, text }) => ({ id, role, text }));
    assert.deepEqual(
      history,
      values[0].messages,
      "saved history changed at the production adapter boundary",
    );
    results.historySha256 = hash(JSON.stringify(history));
    // Exercise the same production search service used by the server RPC. No
    // replacement row repository, precomputed hits or mocked native transport.
    for (let round = 0; round < (input.queryRounds ?? 3); round++) {
      for (const query of input.queries ?? queries) {
        const cpu = process.cpuUsage();
        const started = performance.now();
        const result = yield* search.searchThreads({ query, limit: 50 });
        const latencyMs = performance.now() - started;
        const used = process.cpuUsage(cpu);
        if (query === queries[0])
          assert.ok(result.matches.some((row) => row.threadId === threadId(0)));
        if (query === "missingneedle") assert.equal(result.matches.length, 0);
        results.searches.push({
          query,
          round,
          latencyMs,
          nodeCpuMs: (used.user + used.system) / 1000,
          matches: normalizeSearch(result),
        });
      }
    }
  });
  await Effect.runPromise(
    Effect.scoped(
      program.pipe(
        Effect.provide(layers.pipe(Layer.provideMerge(base))),
        Effect.provide(native ? NodeCrypto.layer : NodeCrypto.layerDigest),
        Effect.provide(NodeServices.layer),
      ),
    ),
  );
  assert.ok(fs.existsSync(database));
  if (native)
    assert.ok(
      !fs.existsSync(join(profile, "statev2.sqlite")),
      "native workload created SQLite fallback",
    );
  results.closedDatabaseBytes = fs.statSync(database).size;
  if (input.traceRequests) results.requestTimings = requestTimings;
  return results;
}

export async function runWorker(input, log) {
  // Refuse retained evidence before creating any process that would need reaping.
  const fd = fs.openSync(log, "wx", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [import.meta.filename, "--worker"], {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      cwd: input.profile,
      env: {
        HOME: input.profile,
        TMPDIR: input.profile,
        CI: "true",
        NO_COLOR: "1",
        NODE_OPTIONS: "--max-old-space-size=1536",
        UV_THREADPOOL_SIZE: "2",
        RAYON_NUM_THREADS: "2",
        PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
      },
    });
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  let bytes = 0;
  const chunks = [];
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  const receive = (data) => {
    fs.writeSync(fd, data);
    bytes += data.length;
    if (bytes > 16 * 1024 * 1024) stop();
    else chunks.push(data);
  };
  child.stdout.on("data", receive);
  child.stderr.on("data", receive);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const timeout = setTimeout(stop, 240000);
  try {
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end(JSON.stringify(input));
    const result = await closed;
    assert.equal(result.code, 0, `service worker failed; inspect ${log}`);
    assert.ok(bytes <= 16 * 1024 * 1024, "worker output exceeded bound");
    const line = Buffer.concat(chunks)
      .toString()
      .split("\n")
      .find((line) => line.startsWith("SERVICE_RESULT "));
    assert.ok(line, "worker produced no result");
    return JSON.parse(line.slice("SERVICE_RESULT ".length));
  } finally {
    clearTimeout(timeout);
    stop();
    fs.closeSync(fd);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

// Reserve the report name before starting a single worker. Each replacement
// is complete on disk before the prior checkpoint is retired.
export function reserveReport(output, report) {
  const partial = output + ".partial";
  const write = (path) =>
    fs.writeFileSync(path, JSON.stringify(report, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  write(partial);
  const checkpoint = () => {
    const stage = partial + ".next";
    write(stage);
    fs.renameSync(stage, partial);
  };
  return {
    checkpoint,
    publish() {
      checkpoint();
      // Same directory and inode. An existing final report always wins.
      fs.linkSync(partial, output);
      fs.unlinkSync(partial);
      assert.equal(report.mismatches.length, 0, "service parity failed; saved mismatch evidence");
    },
  };
}

export function verifyTrial(result, { role, phase, threads, queries, queryRounds }) {
  const data = fixture(threads);
  assert.equal(result.role, role);
  assert.equal(result.phase, phase);
  assert.equal(result.threads, threads);
  assert.equal(result.datasetSha256, hash(JSON.stringify(data)));
  assert.equal(result.historySha256, hash(JSON.stringify(data[0].messages)));
  assert.equal(result.searches.length, queries.length * queryRounds);
  for (const [i, entry] of result.searches.entries()) {
    assert.equal(entry.query, queries[i % queries.length]);
    assert.equal(entry.round, Math.floor(i / queries.length));
    assert.ok(Array.isArray(entry.matches));
    assert.ok(Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0);
    assert.ok(Number.isFinite(entry.nodeCpuMs) && entry.nodeCpuMs >= 0);
  }
}

export async function measure(config) {
  validate(config);
  const report = {
    scope: config.scope,
    applicationAcceptance: false,
    builds: config.builds,
    measuredRoles: config.roles ?? ["upstream", "previous", "candidate"],
    queries: config.queries ?? queries,
    queryRounds: config.queryRounds ?? 3,
    cache: "unmanaged OS page cache; seed and reopen are fresh Node processes",
    excluded: [
      "packaged server startup",
      "RPC/HTTP",
      "client rendering",
      "native helper CPU/IO",
      "Labs maintenance canary",
      "full retention/durability/recovery matrix",
      "release qualification",
    ],
    trials: [],
    mismatches: [],
  };
  const evidence = reserveReport(config.output, report);
  fs.mkdirSync(config.scratch, { recursive: true, mode: 0o700 });
  for (const threads of config.histories) {
    for (let pair = config.startPair ?? 0; pair < (config.startPair ?? 0) + config.pairs; pair++) {
      const reference = new Map();
      for (const role of order(pair)) {
        if (!report.measuredRoles.includes(role)) continue;
        const profile = fs.mkdtempSync(join(config.scratch, `${threads}-${pair}-${role}-`));
        fs.writeFileSync(
          join(profile, "service-measurement-profile.json"),
          JSON.stringify({
            datasetSha256: hash(JSON.stringify(fixture(threads))),
          }),
          { flag: "wx", mode: 0o600 },
        );
        for (const phase of ["seed", "reopen"]) {
          const log = join(config.scratch, `${threads}-${pair}-${role}-${phase}.log`);
          const input = {
            build: config.builds[role],
            role,
            profile,
            threads,
            phase,
            queries: report.queries,
            queryRounds: report.queryRounds,
          };
          const result = await runWorker(input, log);
          verifyTrial(result, input);
          for (const search of result.searches) {
            const key = search.query;
            const encoded = JSON.stringify(search.matches);
            const prior = reference.get(key);
            if (prior !== undefined && prior !== encoded)
              report.mismatches.push({
                threads,
                pair,
                role,
                phase,
                query: key,
                expectedSha256: hash(prior),
                actualSha256: hash(encoded),
              });
            else reference.set(key, encoded);
          }
          report.trials.push({ threads, pair, ...result });
          evidence.checkpoint();
        }
      }
    }
  }
  const groups = new Map();
  for (const trial of report.trials) {
    for (const search of trial.searches) {
      const key = `${trial.threads}/${trial.role}/${trial.phase}/${search.query}`;
      const values = groups.get(key) ?? [];
      values.push(search.latencyMs);
      groups.set(key, values);
    }
  }
  report.searchLatencyMs = Object.fromEntries(
    [...groups].map(([key, values]) => [key, summarize(values)]),
  );
  evidence.publish();
  console.log(
    JSON.stringify({
      scope: report.scope,
      trials: report.trials.length,
      mismatches: report.mismatches.length,
      applicationAcceptance: false,
      reportSha256: hash(fs.readFileSync(config.output)),
    }),
  );
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "--worker") {
    let input = "";
    for await (const data of process.stdin) {
      input += data;
      assert.ok(input.length <= 65536);
    }
    console.log("SERVICE_RESULT " + JSON.stringify(await worker(JSON.parse(input))));
  } else {
    assert.equal(process.argv.length, 3, "pass an immutable service comparison config");
    await measure(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
  }
}
