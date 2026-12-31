// @effect-diagnostics nodeBuiltinImport:off -- Isolated, offline SQLite migration adapter.
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { exportSqliteState } from "./sqliteExport.mjs";
import { runMigrations } from "./Migrations.ts";
import nativeSchema from "./omdb-schema.json" with { type: "json" };
import { reconciledV2PreviewHistory } from "./reconcileV2PreviewMigration.ts";

class IncompatibleHistory extends Schema.TaggedError<IncompatibleHistory>()(
  "IncompatibleHistory",
  {},
) {}

export class SqliteNativeMigrationError extends Schema.TaggedError<SqliteNativeMigrationError>()(
  "SqliteNativeMigrationError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return Schema.is(IncompatibleHistory)(this.cause)
      ? `SQLite migration history is incompatible with native schema ${nativeSchema.migrations.at(-1)?.id}. Keep the source and use a build that supports its history.`
      : "Could not prepare the SQLite snapshot for native import.";
  }
}

// SQLite startup can tolerate future migrations. Native bootstrap requires
// the exact catalog. Check the small history before copying any payloads.
function checkImportHistory(database: NodeSqlite.DatabaseSync, stage: "source" | "migrated") {
  database.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
  const table = database
    .prepare("SELECT type FROM sqlite_schema WHERE name = 'effect_sql_migrations' COLLATE NOCASE")
    .get();
  if (!table && stage === "source") return;
  const expected = nativeSchema.migrations;
  if (table?.type !== "table") throw new IncompatibleHistory();
  const rows = database
    .prepare(
      "SELECT migration_id, CASE WHEN typeof(name)='text' AND length(CAST(name AS BLOB)) <= 512 THEN name END AS name FROM effect_sql_migrations ORDER BY migration_id LIMIT ?",
    )
    .all(expected.length + 1);
  if (rows.length > expected.length) throw new IncompatibleHistory();
  let previous = 0;
  const recorded = rows.map(({ migration_id: id, name }) => {
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= previous ||
      typeof name !== "string"
    ) {
      throw new IncompatibleHistory();
    }
    previous = id;
    return { id, name };
  });
  const history = stage === "migrated" ? recorded : reconciledV2PreviewHistory(recorded);
  if (
    !history ||
    (stage === "migrated" && history.length !== expected.length) ||
    history.some(({ id, name }, i) => String(id) !== expected[i]?.id || name !== expected[i]?.name)
  )
    throw new IncompatibleHistory();
}

/** All SQL migrations run on a private backup. Never mutate the retained source. */
export const snapshotForNativeImport = Effect.fn("snapshotForNativeImport")(function* (
  source: string,
  options: { readonly migrate?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(source),
    prefix: ".omdb-import-",
  });
  const copied = path.join(directory, "migrated.sqlite");
  const exported = path.join(directory, "native.ndjson");
  yield* Effect.tryPromise({
    try: async () => {
      const database = new NodeSqlite.DatabaseSync(source, {
        readOnly: true,
        allowExtension: false,
      });
      try {
        checkImportHistory(database, "source");
        await NodeSqlite.backup(database, copied);
      } finally {
        database.close();
      }
    },
    catch: (cause) => new SqliteNativeMigrationError({ path: source, cause }),
  });
  if (options.migrate !== false) {
    yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: copied })));
  }
  const summary = yield* Effect.try({
    try: () => {
      // A writer can change the live source before backup takes its snapshot.
      // Validate the private copy itself before producing a second large file.
      const snapshot = new NodeSqlite.DatabaseSync(copied, {
        readOnly: true,
        allowExtension: false,
      });
      try {
        checkImportHistory(snapshot, options.migrate === false ? "source" : "migrated");
      } finally {
        snapshot.close();
      }
      return exportSqliteState({ source: copied, destination: exported });
    },
    catch: (cause) => new SqliteNativeMigrationError({ path: source, cause }),
  });
  return { path: exported, sha256: summary.sha256 };
});
