#!/usr/bin/env node
import * as Assert from "node:assert/strict";
import * as ChildProcess from "node:child_process";
import * as Events from "node:events";
import * as FS from "node:fs/promises";
import * as Path from "node:path";
import * as Readline from "node:readline";
import * as Sqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as NativeDatabase from "../apps/server/src/orchestration-v2/NativeDatabase.ts";
import * as NativeMaintenanceRows from "../apps/server/src/orchestration-v2/NativeMaintenanceRows.ts";
import * as NativeStorage from "../apps/server/src/persistence/NativeDatabaseStorageBackend.ts";
import * as NativeMaintenance from "../apps/server/src/persistence/NativeDatabaseMaintenance.ts";
import * as NativeOwnership from "../apps/server/src/persistence/NativeServerOwnershipLock.ts";
import * as ServerSettings from "../apps/server/src/serverSettings.ts";
import * as ServerOwnership from "../apps/server/src/serverOwnership.ts";
import * as ProcessRunner from "../apps/server/src/processRunner.ts";
import { verifyAgedRetention } from "./redb-aged-retention-fixture.mjs";
import { createFixture } from "./database-fixture.mjs";
import { exportSqliteState } from "./export-sqlite-state.mjs";
import {
  createMigratedSqlite,
  finishProof,
  hash,
  nativeRequest,
  normalized,
  withNative,
} from "./redb-domain-fixture.mjs";

const [executable, proofPath] = process.argv.slice(2);
Assert.ok(executable && Path.isAbsolute(executable), "Pass an absolute native database executable");
await FS.access(executable, FS.constants.X_OK);
const fixture = await createFixture();
const checks = [];
const run = (effect) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provide(Logger.layer([])),
    ),
  );
const failed = (body, tag) =>
  Effect.exit(body).pipe(
    Effect.tap((exit) =>
      Effect.sync(() => {
        Assert.ok(Exit.isFailure(exit));
        if (tag) Assert.ok(JSON.stringify(exit).includes(tag), JSON.stringify(exit));
      }),
    ),
  );
function owner(path) {
  const child = ChildProcess.spawn(executable, ["owner-lock", path], {
    env: {},
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = Readline.createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  child.stderr.on("data", (chunk) => Assert.fail(`Ownership helper wrote stderr: ${chunk}`));
  return {
    child,
    request: async (operation) => {
      child.stdin.write(JSON.stringify({ operation }) + "\n");
      const frame = await iterator.next();
      Assert.equal(frame.done, false);
      return JSON.parse(frame.value);
    },
    close: async (signal) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = Events.once(child, "exit");
      if (signal) child.kill(signal);
      else child.stdin.end();
      await closed;
      lines.close();
    },
  };
}

try {
  const lockPath = Path.join(fixture.root, "server-owner.sqlite");
  await FS.writeFile(lockPath, "");
  // Read before taking SQLite's POSIX lock: closing any same-inode descriptor
  // in the locking process would release that process's SQLite locks.
  const beforeLock = hash(await FS.readFile(lockPath));
  const sqlite = new Sqlite.DatabaseSync(lockPath);
  sqlite.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
  const blockedNative = owner(lockPath);
  try {
    const rejected = await blockedNative.request("owner_acquire");
    Assert.equal(rejected.ok, false);
    Assert.equal(
      rejected.error.kind,
      "writer_busy",
      "SQLite exclusive byte range must block the native owner",
    );
  } finally {
    await blockedNative.close();
    sqlite.close();
  }
  const nativeOwner = owner(lockPath);
  let second;
  try {
    Assert.equal((await nativeOwner.request("owner_acquire")).result.owned, true);
    const competingSqlite = new Sqlite.DatabaseSync(lockPath);
    try {
      Assert.throws(
        () => competingSqlite.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"),
        (error) => error.errcode === 5 || error.code === "SQLITE_BUSY",
      );
    } finally {
      competingSqlite.close();
    }
    second = owner(lockPath);
    Assert.equal((await second.request("owner_acquire")).error.kind, "writer_busy");
    await nativeOwner.close("SIGKILL");
    Assert.equal(
      (await second.request("owner_acquire")).result.owned,
      true,
      "Killed owner must release the byte-range lock",
    );
    Assert.equal((await second.request("owner_check")).result.owned, true);
  } finally {
    await nativeOwner.close();
    if (second) await second.close();
  }
  Assert.equal(
    hash(await FS.readFile(lockPath)),
    beforeLock,
    "Native locking never changes SQLite lock-file contents",
  );
  checks.push(
    "Real SQLite and native processes exclude each other in both directions; native peers are excluded and SIGKILL releases the lock without unlinking or changing lock-file bytes",
  );
  await run(
    Effect.gen(function* () {
      const locks = yield* NativeOwnership.make(executable);
      const lock = yield* locks.acquire(lockPath);
      Assert.ok(lock.activateNative);
      yield* lock.activateNative;
      yield* lock.activateNative;
    }),
  );
  Assert.equal(await FS.readFile(lockPath, "utf8"), "t3code-omdb-owner-v1\n");
  const retiredSqlite = new Sqlite.DatabaseSync(lockPath);
  try {
    Assert.throws(
      () => retiredSqlite.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"),
      (error) => error.errcode === 26,
    );
  } finally {
    retiredSqlite.close();
  }
  checks.push(
    "Explicit native activation durably fences old SQLite servers after lock release; activation is idempotent and ordinary acquisition remains nonmutating",
  );
  await run(
    Effect.gen(function* () {
      const locks = yield* NativeOwnership.make(executable);
      const lock = yield* locks.acquire(lockPath);
      Assert.equal(yield* lock.verify, true);
      yield* failed(locks.acquire(lockPath), "OwnershipLockError");
      yield* Effect.promise(() => FS.rename(lockPath, `${lockPath}.retained`));
      yield* Effect.promise(() => FS.writeFile(lockPath, "replacement"));
      Assert.equal(
        yield* lock.verify,
        false,
        "Native adapter detects replacement and never reacquires ownership",
      );
    }),
  );
  checks.push(
    "Actual native ownership adapter checks the held inode and refuses reacquisition after lock replacement",
  );
  const sharedDirectory = Path.join(fixture.root, "shared-owner");
  const sharedStatePath = Path.join(sharedDirectory, "server-runtime.json");
  const sharedLockPath = Path.join(sharedDirectory, "server-owner.sqlite");
  const runtimeState = {
    version: 1,
    pid: process.pid,
    port: 4173,
    origin: "http://127.0.0.1:4173",
    startedAt: "2026-11-10T12:00:00.000Z",
  };
  await run(
    Effect.gen(function* () {
      const ownership = yield* ServerOwnership.acquireServerOwnershipWithLock(sharedStatePath).pipe(
        Effect.provide(NativeOwnership.layer(executable)),
      );
      yield* ownership.publish(runtimeState);
      const published = yield* Effect.promise(async () =>
        JSON.parse(await FS.readFile(sharedStatePath, "utf8")),
      );
      Assert.equal(typeof published.ownerId, "string");
      yield* ownership.activateNative;
      yield* Effect.promise(() => FS.rename(sharedLockPath, `${sharedLockPath}.retained`));
      yield* Effect.promise(() => FS.writeFile(sharedLockPath, "replacement"));
      yield* failed(ownership.publish(runtimeState), "ServerOwnershipError");
      yield* failed(ownership.awaitLost.pipe(Effect.timeout("7 seconds")), "ServerOwnershipError");
    }).pipe(
      Effect.provide(ProcessRunner.layer),
      Effect.provideService(HostProcess.HomeDirectory, fixture.root),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );
  Assert.equal(
    await FS.stat(sharedStatePath).then(
      () => true,
      () => false,
    ),
    false,
    "Owned runtime record is cleared on scope exit",
  );
  checks.push(
    "Shared ownership service publishes a tagged runtime record, refuses publication after lock loss, signals awaitLost for server shutdown and clears only its own runtime record on exit",
  );

  const source = Path.join(fixture.root, "source.sqlite");
  const legacy = Path.join(fixture.root, "state.sqlite");
  await createMigratedSqlite(source);
  const db = new Sqlite.DatabaseSync(source);
  try {
    db.exec("CREATE TABLE maintenance_fixture (id TEXT PRIMARY KEY,value TEXT NOT NULL)");
    const put = db.prepare("INSERT INTO maintenance_fixture VALUES (?,?)");
    db.exec("BEGIN");
    for (let index = 0; index < 192; index++)
      put.run(`row:${index}`, `value:${index}:` + "x".repeat(8_192));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  await FS.copyFile(source, legacy);
  const sourceHash = hash(await FS.readFile(source));
  const exported = Path.join(fixture.root, "source.ndjson");
  exportSqliteState({ source, destination: exported });
  nativeRequest(executable, fixture, "initialize", {
    operation: "import_sqlite_application",
    path: exported,
  });
  const manualBackup = Path.join(fixture.root, "verified-backup.omdb");
  let liveRows;
  await withNative(executable, fixture, (client, database) =>
    Effect.gen(function* () {
      // The imported fixture needs the same projection and event indexes as startup.
      for (const prepare of [client.prepareProjections, client.prepareProjectionReads]) {
        while (!(yield* prepare).prepared) yield* Effect.yieldNow;
      }
      yield* NativeMaintenanceRows.make;
      const storage = yield* NativeStorage.make.pipe(
        Effect.provideService(NativeDatabase.NativeDatabase, database),
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      Assert.equal(yield* storage.expireToolOutputs, null);
      yield* settings.updateSettings({ deleteOldToolCalls: true });
      const page = yield* storage.expireToolOutputs;
      Assert.ok(page !== null);
      Assert.equal(page.expired, 0);
      Assert.equal(page.removed_bytes, 0);
      yield* settings.updateSettings({ deleteOldToolCalls: false });
      Assert.equal(yield* storage.expireToolOutputs, null);
      checks.push("A running backend observes opt-in tool expiration and subsequent opt-out");
      const before = yield* storage.inspect;
      Assert.ok(before.databaseBytes > 0);
      Assert.equal(before.incrementalVacuum, false);
      Assert.equal(
        before.reclaimableBytes,
        0,
        "Reusable allocator capacity is not promised filesystem shrink",
      );
      yield* storage.reclaim;
      for (let offset = 0; offset < 160; offset += 16)
        yield* client.withTransaction(
          Effect.gen(function* () {
            for (let index = offset; index < offset + 16; index++)
              yield* client.delete("maintenance_fixture", [
                { type: "text", value: `row:${index}` },
              ]);
          }),
        );
      liveRows = yield* Effect.all(
        [0, 159, 160, 191].map((index) =>
          client.get("maintenance_fixture", [{ type: "text", value: `row:${index}` }]),
        ),
      );
      if (process.platform === "linux" || process.platform === "darwin") {
        yield* Effect.promise(async () => {
          const filesBefore = (await FS.readdir(fixture.root)).sort();
          const databaseBefore = hash(await FS.readFile(fixture.databasePath));
          // Limit only the backup process so real writes fail without filling the disk.
          const limited = ChildProcess.spawnSync(
            "/bin/sh",
            [
              "-c",
              "trap '' XFSZ && ulimit -f 1 && exec \"$@\"",
              "storage-backup-limit",
              executable,
              "read-only-local",
              fixture.databasePath,
            ],
            {
              env: {},
              input:
                JSON.stringify({ operation: "snapshot" }) + "\n" +
                JSON.stringify({ operation: "storage_backup", destination: manualBackup }) + "\n",
              encoding: "utf8",
              timeout: 30_000,
            },
          );
          if (limited.error) throw limited.error;
          Assert.equal(limited.status, 0, limited.stderr || String(limited.signal));
          const replies = limited.stdout.trim().split("\n").map((line) => JSON.parse(line));
          Assert.equal(replies.length, 2, limited.stdout);
          const [snapshot, reply] = replies;
          Assert.equal(snapshot.ok, true, limited.stdout);
          Assert.equal(reply.ok, false, limited.stdout);
          Assert.equal(reply.error.kind, "database_error", limited.stdout);
          Assert.deepEqual(
            (await FS.readdir(fixture.root)).sort(),
            filesBefore,
            "A failed backup must leave the destination free for retry and remove its staging file",
          );
          Assert.equal(hash(await FS.readFile(fixture.databasePath)), databaseBefore);
        });
        checks.push(
          "An OS file-size limit forces a real backup write failure, preserving live bytes and leaving the same destination available for the verified retry",
        );
      }
      const backup = yield* database.request(
        { operation: "storage_backup", destination: manualBackup },
        Schema.Struct({ rows: Schema.Number, bytes: Schema.Number, checksum: Schema.String }),
      );
      Assert.ok(backup.rows > 0);
      Assert.match(backup.checksum, /^[a-f0-9]{64}$/u);
      const backupBytes = yield* Effect.promise(() => FS.readFile(manualBackup));
      Assert.equal(backup.bytes, backupBytes.byteLength);
      const backupHash = hash(backupBytes);
      yield* failed(
        database.request(
          { operation: "storage_backup", destination: manualBackup },
          Schema.Unknown,
        ),
        "NativeDatabaseRejected",
      );
      Assert.equal(
        yield* Effect.promise(async () => hash(await FS.readFile(manualBackup))),
        backupHash,
      );
      yield* failed(
        database.request({ operation: "storage_compact" }, Schema.Unknown),
        "NativeDatabaseRejected",
      );
      const maintenance = yield* NativeMaintenance.make(executable);
      yield* failed(maintenance.compact(fixture.databasePath), "DatabaseInUseError");
    }).pipe(
      Effect.provide(ServerSettings.layerTest()),
      Effect.provide(SecureRandom.layerWebCrypto),
    ),
  );
  checks.push(
    "Physical stats use the native engine; online compact is rejected; snapshot backups use create-new and do not overwrite existing files; exclusive maintenance rejects live readers/writers",
  );

  Assert.deepEqual(NativeStorage.compactionBudget(100n, true), { source: 220n, backup: 0n });
  Assert.deepEqual(NativeStorage.compactionBudget(100n, false), { source: 120n, backup: 100n });
  Assert.deepEqual(NativeStorage.compactionBudget(1n, false), { source: 2n, backup: 1n });
  const result = await run(
    Effect.gen(function* () {
      const maintenance = yield* NativeMaintenance.make(executable);
      const before = yield* maintenance.inspect(fixture.databasePath);
      const compacted = yield* maintenance.compact(fixture.databasePath);
      Assert.ok(compacted.beforeBytes > 0 && compacted.afterBytes > 0);
      Assert.ok(compacted.afterBytes <= compacted.beforeBytes);
      const after = yield* maintenance.inspect(fixture.databasePath);
      Assert.equal(after.databaseBytes, compacted.afterBytes);
      Assert.equal(
        before.legacyDatabaseBytes,
        null,
        "Protected migration files are not offered for legacy deletion",
      );
      yield* failed(
        maintenance.removeLegacyDatabase(fixture.databasePath),
        "LegacyDatabaseRemoveError",
      );
      yield* failed(
        maintenance.inspect(Path.join(fixture.root, "missing.omdb")),
        "DatabaseMissingError",
      );
      return { before, after, compacted };
    }),
  );
  await withNative(executable, fixture, (client) =>
    Effect.gen(function* () {
      Assert.deepEqual(
        normalized(
          yield* Effect.all(
            [0, 159, 160, 191].map((index) =>
              client.get("maintenance_fixture", [{ type: "text", value: `row:${index}` }]),
            ),
          ),
        ),
        normalized(liveRows),
      );
    }),
  );
  const backups = (await FS.readdir(fixture.root)).filter((name) =>
    name.startsWith(`${Path.basename(fixture.databasePath)}.precompact-`),
  );
  Assert.equal(backups.length, 1);
  const automatic = Path.join(fixture.root, backups[0]);
  Assert.equal(result.compacted.backupPath, automatic);
  const restore = async (backup) => {
    const target = { ...fixture, databasePath: backup };
    await withNative(executable, target, (client) =>
      Effect.gen(function* () {
        Assert.deepEqual(
          normalized(
            yield* Effect.all(
              [0, 159, 160, 191].map((index) =>
                client.get("maintenance_fixture", [{ type: "text", value: `row:${index}` }]),
              ),
            ),
          ),
          normalized(liveRows),
        );
      }),
    );
  };
  await restore(manualBackup);
  await restore(automatic);
  if (process.platform !== "win32") {
    const parent = await FS.realpath(process.env.T3_CODE_LS_TEST_BACKUP_ROOT ?? fixture.root);
    const folder = await FS.mkdtemp(Path.join(parent, "omdb-test-backups-"));
    try {
      const separate = (await FS.stat(folder)).dev !== (await FS.stat(fixture.root)).dev;
      if (process.env.T3_CODE_LS_TEST_BACKUP_ROOT) Assert.ok(separate);
      const link = Path.join(fixture.root, "redirected-backup");
      await FS.symlink(folder, link);
      const compact = (directory) => Effect.gen(function* () {
        const maintenance = yield* NativeMaintenance.make(executable);
        return yield* maintenance.compact(fixture.databasePath, undefined, directory);
      });
      await run(failed(compact(link), "DatabaseCompactError"));
      await run(failed(compact("relative-directory"), "DatabaseCompactError"));
      await FS.chmod(folder, 0o755);
      await run(failed(compact(folder), "DatabaseCompactError"));
      Assert.deepEqual(await FS.readdir(folder), []);
      await FS.chmod(folder, 0o700);
      const moved = await run(compact(folder));
      Assert.equal(Path.dirname(moved.backupPath), folder);
      Assert.deepEqual(await FS.readdir(folder), [Path.basename(moved.backupPath)]);
      await restore(moved.backupPath);
      checks.push(separate
        ? "Verified and reopened a pre-compaction backup on a distinct device"
        : "Verified and reopened an explicitly placed same-device pre-compaction backup");
    } finally {
      await FS.rm(folder, { recursive: true, force: true });
    }
  }
  const concurrentBackup = Path.join(fixture.root, "backup-during-write.omdb");
  const existingKey = [{ type: "text", value: "row:160" }];
  const unchangedKey = [{ type: "text", value: "row:191" }];
  await withNative(executable, fixture, (client) =>
    Effect.gen(function* () {
      // Match the selected live reader's startup. Opening a second engine handle itself
      // can be refused while another helper owns an active write transaction.
      const reader = yield* NativeDatabase.make({
        executable, databasePath: fixture.databasePath, mode: "current-read-local",
      });
      yield* reader.request({ operation: "application_schema" }, Schema.Unknown);
      const staged = yield* Deferred.make();
      const release = yield* Deferred.make();
      const writer = yield* Effect.forkScoped(client.withTransaction(
        Effect.gen(function* () {
          Assert.equal(yield* client.delete("maintenance_fixture", existingKey), true);
          Assert.equal(yield* client.get("maintenance_fixture", existingKey), null);
          yield* Deferred.succeed(staged, undefined);
          yield* Deferred.await(release);
        }),
      ));
      yield* Effect.gen(function* () {
        yield* Deferred.await(staged);
        const backup = yield* reader.request(
          { operation: "storage_backup", destination: concurrentBackup },
          Schema.Struct({ rows: Schema.Number, bytes: Schema.Number, checksum: Schema.String }),
        );
        Assert.ok(backup.rows > 0);
        Assert.match(backup.checksum, /^[a-f0-9]{64}$/u);
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      yield* Fiber.join(writer);
    }),
  );
  for (const [databasePath, expected] of [
    [fixture.databasePath, null],
    [concurrentBackup, liveRows[2]],
  ]) {
    await withNative(executable, { ...fixture, databasePath }, (client) =>
      Effect.gen(function* () {
        Assert.deepEqual(
          normalized(yield* client.get("maintenance_fixture", existingKey)),
          normalized(expected),
        );
        Assert.deepEqual(
          normalized(yield* client.get("maintenance_fixture", unchangedKey)),
          normalized(liveRows[3]),
        );
      }),
    );
  }
  checks.push("A logical snapshot completes alongside a staged foreground deletion, reopens the prior committed rows, and preserves the later live commit");
  Assert.equal(hash(await FS.readFile(source)), sourceHash);
  Assert.equal(hash(await FS.readFile(legacy)), sourceHash);
  checks.push(
    "Actual native maintenance makes a verified restorable backup before pruning/compaction, reopens the compacted store, preserves values and all legacy SQLite bytes, and classifies missing stores correctly",
  );
  const retention = await verifyAgedRetention(executable);
  checks.push(...retention.checks);
  console.log(JSON.stringify({ storage: result, retention }, null, 2));
  await finishProof({
    executable,
    fixture,
    proofPath,
    checks,
    sourceHash,
    oracles: [],
    sourcePaths: [
      "apps/server/src/serverOwnership.ts",
      "apps/server/src/serverSettings.ts",
      "apps/server/src/orchestration-v2/NativeDatabase.ts",
      "apps/server/src/persistence/ServerOwnershipLock.ts",
      "apps/server/src/persistence/NativeServerOwnershipLock.ts",
      "apps/server/src/persistence/SqliteServerOwnershipLock.ts",
      "apps/server/src/persistence/DatabaseStorage.ts",
      "apps/server/src/persistence/DatabaseStorageBackend.ts",
      "apps/server/src/persistence/NativeDatabaseStorageBackend.ts",
      "apps/server/src/persistence/SqliteDatabaseStorageBackend.ts",
      "apps/server/src/persistence/NativeDatabaseMaintenance.ts",
      "apps/server/src/persistence/redb_database_storage.rs",
      "apps/server/src/persistence/redb_server_ownership.rs",
      "crates/storage/Cargo.toml",
      "crates/storage/src/backend.rs",
      "tools/check-redb-storage-maintenance.mjs",
      "tools/redb-aged-retention-fixture.mjs",
      "tools/redb-event-sink-fixtures.mjs",
      "apps/server/src/orchestration-v2/NativeEventSink.ts",
      "apps/server/src/orchestration-v2/EventSink.ts",
      "apps/server/src/orchestration-v2/NativeProjectionStore.ts",
      "apps/server/src/orchestration-v2/ProjectionMaintenance.ts",
      "apps/server/src/orchestration-v2/NativeProjectionMaintenance.ts",
      "apps/server/src/orchestration-v2/NativeMaintenanceRows.ts",
      "apps/server/src/persistence/redb_projection_maintenance.rs",
      "apps/server/src/persistence/redb_tool_retention.rs",
      "apps/server/src/persistence/redb_projection_commit.rs",
      "apps/server/src/orchestration-v2/toolItemStorage.ts",
      "apps/server/src/orchestration-v2/ProviderEventIngestor.ts",
    ],
  });
} finally {
  await fixture.close();
}
