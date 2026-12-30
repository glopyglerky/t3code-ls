// @effect-diagnostics nodeBuiltinImport:off -- Effect exposes no free-space query.
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NativeDatabase from "../orchestration-v2/NativeDatabase.ts";
import { RedbClient } from "./RedbClient.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { DatabaseStorageBackend, DatabaseStorageBackendError } from "./DatabaseStorageBackend.ts";

const OutputPage = Schema.Struct({
  more: Schema.Boolean,
  scanned: Schema.Number,
  expired: Schema.Number,
  removed_bytes: Schema.Number,
});
export const StorageStatistics = Schema.Struct({
  database_bytes: Schema.Number,
  stored_bytes: Schema.Number,
  metadata_bytes: Schema.Number,
  filesystem_bytes: Schema.optionalKey(Schema.Number),
  reclaimable_bytes: Schema.Number,
  reusable_bytes: Schema.Number,
  fragmented_bytes: Schema.Number,
  internal_fragmented_bytes: Schema.Number,
  pinned_bytes: Schema.Number,
  pinned_sample_truncated: Schema.Boolean,
  estimated_trim_bytes: Schema.Number,
  header_bytes: Schema.Number,
  allocated_bytes: Schema.Number,
});
/** Keep the same total budget when the backup and rewrite share a filesystem.
 * Distinct devices may still share a pool or quota. Recheck after creating the backup. */
export function compactionBudget(fileBytes: bigint, shared: boolean) {
  const rewrite = (fileBytes * 12n + 9n) / 10n;
  return { source: shared ? fileBytes + rewrite : rewrite, backup: shared ? 0n : fileBytes };
}

const available = async (directory: string) => {
  const disk = await NodeFS.statfs(directory, { bigint: true });
  return disk.bavail * disk.bsize;
};

export const nativeSpaceShortfall = (databasePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const [file, free] = await Promise.all([
        NodeFS.stat(databasePath, { bigint: true }),
        available(NodePath.dirname(databasePath)),
      ]);
      const { source } = compactionBudget(file.size, true);
      return free < source ? { neededBytes: Number(source), freeBytes: Number(free) } : null;
    },
    catch: (cause) => new DatabaseStorageBackendError({ cause }),
  });

// An alternate location is an explicit offline operator choice. Never infer one
// from a mount list or fall back to a different location after a failed backup.
export const planNativeBackup = (databasePath: string, requested?: string) =>
  Effect.tryPromise({
    try: async () => {
      const home = NodePath.dirname(databasePath);
      const directory = requested ?? home;
      const [source, target] = await Promise.all([
        NodeFS.stat(databasePath, { bigint: true }),
        NodeFS.stat(directory, { bigint: true }),
      ]);
      if (requested !== undefined) {
        if (!NodePath.isAbsolute(directory) || !target.isDirectory() ||
            (await NodeFS.realpath(directory)) !== directory ||
            !process.getuid || target.uid !== BigInt(process.getuid()) ||
            (target.mode & 0o077n) !== 0n) {
          throw new Error("Use a canonical, private, owner-only OMDB backup directory");
        }
      }
      const budget = compactionBudget(source.size, source.dev === target.dev);
      if ((await available(home)) < budget.source ||
          (budget.backup > 0n && (await available(directory)) < budget.backup)) {
        throw new Error("Insufficient space for the backup and exclusive rewrite");
      }
      return {
        directory,
        verify: (destination: string, bytes: number) => Effect.tryPromise({
          try: async () => {
            const [parent, backup, free] = await Promise.all([
              NodeFS.stat(directory, { bigint: true }),
              NodeFS.lstat(destination, { bigint: true }),
              available(home),
            ]);
            if (parent.dev !== target.dev || parent.ino !== target.ino ||
                !backup.isFile() || backup.dev !== target.dev || backup.size !== BigInt(bytes) ||
                free < compactionBudget(source.size, false).source) {
              throw new Error("Backup destination or available rewrite capacity changed");
            }
          },
          catch: (cause) => new DatabaseStorageBackendError({ cause }),
        }),
      };
    },
    catch: (cause) => new DatabaseStorageBackendError({ cause }),
  });

export const make = Effect.gen(function* () {
  const database = yield* NativeDatabase.NativeDatabase;
  const client = yield* RedbClient;
  const settings = yield* ServerSettingsService;
  return DatabaseStorageBackend.of({
    expireToolOutputs: Effect.gen(function* () {
      if (!(yield* settings.getSettings).deleteOldToolCalls) return null;
      return yield* client.request(
        "application_maintenance_write",
        { mutation: { kind: "expire_tool_outputs" } },
        OutputPage,
      );
    }).pipe(Effect.mapError((cause) => new DatabaseStorageBackendError({ cause }))),
    footprint: database.request(
      { operation: "storage_footprint" },
      Schema.Struct({
        database_bytes: Schema.Number,
        filesystem_bytes: Schema.optionalKey(Schema.Number),
      }),
    ).pipe(
      Effect.map((stats) => ({
        databaseBytes: stats.database_bytes,
        ...(stats.filesystem_bytes === undefined ? {} : { filesystemBytes: stats.filesystem_bytes }),
        // The offline engine makes no guarantee about shrink before compaction.
        reclaimableBytes: 0,
        incrementalVacuum: false,
        autoVacuum: 0,
      })),
      Effect.mapError((cause) => new DatabaseStorageBackendError({ cause })),
    ),
    inspect: database.request({ operation: "storage_statistics" }, StorageStatistics).pipe(
      Effect.map((stats) => ({
        databaseBytes: stats.database_bytes,
        storedBytes: stats.stored_bytes,
        metadataBytes: stats.metadata_bytes,
        ...(stats.filesystem_bytes === undefined ? {} : { filesystemBytes: stats.filesystem_bytes }),
        reclaimableBytes: stats.reclaimable_bytes,
        reusableBytes: stats.reusable_bytes,
        fragmentedBytes: stats.fragmented_bytes,
        internalFragmentedBytes: stats.internal_fragmented_bytes,
        pinnedBytes: stats.pinned_bytes,
        pinnedSampleTruncated: stats.pinned_sample_truncated,
        estimatedTrimBytes: stats.estimated_trim_bytes,
        headerBytes: stats.header_bytes,
        allocatedBytes: stats.allocated_bytes,
        incrementalVacuum: false,
        autoVacuum: 0,
      })),
      Effect.mapError((cause) => new DatabaseStorageBackendError({ cause })),
    ),
    // omdb reuses free pages online; shrinking requires the exclusive offline path.
    reclaim: Effect.void,
    spaceShortfall: nativeSpaceShortfall,
  });
});
export const layer = Layer.effect(DatabaseStorageBackend, make);
