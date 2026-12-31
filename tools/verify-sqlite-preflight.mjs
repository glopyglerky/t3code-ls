import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join, isAbsolute } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  sqlitePreflightLines,
  sqliteSnapshotLines,
} from "../apps/server/src/persistence/sqliteExport.mjs";
const cli = fileURLToPath(new URL("./sqlite-preflight.mjs", import.meta.url));
const exe = process.argv[2];
assert.ok(
  process.argv.length === 3 && isAbsolute(exe),
  "Expected an absolute path to the sqlite-preflight example",
);
const work = mkdtempSync(join(tmpdir(), "audit-"));
const source = join(work, "fixture.sqlite");
const db = new DatabaseSync(source);
const hash = (x) => createHash("sha256").update(x).digest("hex");
function check(cmd, args, input, success = true) {
  const result = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(!result.stdout.includes("private_") && !result.stderr.includes("private_"));
  if (!success) {
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    return;
  }
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout);
}
try {
  db.exec(`PRAGMA journal_mode=WAL;CREATE TABLE private_empty (id INTEGER PRIMARY KEY);
 CREATE TABLE private_data (id INTEGER PRIMARY KEY, txt TEXT);
 INSERT INTO private_data VALUES(13,'private_1'),(18,'private_2🦊');`);
  const lines = Array.from(sqlitePreflightLines(source));
  const plain = check(process.execPath, [cli, exe, source]);
  const audit = () => check(process.execPath, [cli, exe, source, "--tables"]);
  const a = audit();
  assert.deepEqual(a.summary, plain);
  assert.equal(plain.file_sha256, hash(lines.join("")));
  assert.equal(a.tables.length, 2);
  for (const [i, name] of ["private_data", "private_empty"].entries()) {
    const definition = lines.find((l) => JSON.parse(l).name === name);
    const rows = lines.filter((l) => JSON.parse(l).type === "row" && JSON.parse(l).table === name);
    assert.deepEqual(a.tables[i], {
      name_sha256: hash(name),
      definition_sha256: hash(definition),
      rows_sha256: hash(rows.join("")),
      row_count: rows.length,
      row_bytes: Buffer.byteLength(rows.join("")),
      largest_row_bytes: Math.max(0, ...rows.map((s) => Buffer.byteLength(s))),
    });
  }
  db.exec("UPDATE private_data SET txt='private_3' WHERE id=13");
  const b = audit();
  assert.deepEqual(a.tables[1], b.tables[1]);
  assert.notEqual(a.tables[0].rows_sha256, b.tables[0].rows_sha256);
  assert.equal(a.tables[0].row_bytes, b.tables[0].row_bytes);
  assert.equal(a.tables[0].definition_sha256, b.tables[0].definition_sha256);
  const raw = lines.join("");
  for (const bad of [
    raw.replace("private_1", "private_0"),
    raw.slice(0, -1),
    raw + "{}\n",
    Array.from(sqliteSnapshotLines({ source })).join(""),
  ]) {
    check(exe, ["--tables"], bad, false);
  }
  check(exe, ["--tables", "--tables"], raw, false);
  check(process.execPath, [cli, exe, source, "--oops"], undefined, false);
  console.log(
    "Verified SQLite preflight on a WAL snapshot with a same-length edit and six invalid inputs.",
  );
} finally {
  db.close();
  rmSync(work, { recursive: true });
}
