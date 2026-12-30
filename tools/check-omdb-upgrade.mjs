// Run with independently built binaries from the last 4.5.0 pin and the candidate.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const [previous, candidate] = process.argv.slice(2);
assert.ok(previous && candidate && isAbsolute(previous) && isAbsolute(candidate));
const pin = JSON.parse(readFileSync(new URL("../database.lock.json", import.meta.url)));
const root = mkdtempSync(join(tmpdir(), "omdb-upgrade-"));
const source = join(root, "snapshot.omdb");
const target = join(root, "candidate.omdb");
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const run = (binary, args, operations = []) =>
  execFileSync(binary, args, {
    input: operations.map((operation) => JSON.stringify({ operation }) + "\n").join(""),
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim().split("\n").map((line) => {
    const response = JSON.parse(line);
    assert.equal(response.ok, true);
    return response.result;
  });
try {
  const identity = "application_generation_identity";
  const [, old] = run(previous, ["initialize-local", source], ["application_bootstrap", identity]);
  assert.equal(old.engine_version, "4.5.0");
  const before = hash(source);
  const migrate = () => run(candidate, ["migrate-omdb-450", source, target]);
  const [receipt] = migrate();
  assert.ok(receipt.rows > 0);
  assert.match(receipt.checksum, /^[a-f0-9]{64}$/);
  assert.equal(hash(source), before);
  const staged = hash(target);
  assert.throws(migrate);
  assert.equal(hash(target), staged);
  const [next] = run(candidate, ["local", target], [identity]);
  assert.deepEqual(next, { ...old, engine_version: pin.version, engine_revision: pin.sourceCommit });
  assert.deepEqual(run(previous, ["local", source], [identity]), [old]);
  console.log(JSON.stringify({ previous: hash(previous), candidate: hash(candidate), receipt }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
