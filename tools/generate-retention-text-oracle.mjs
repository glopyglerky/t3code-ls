// Differential input generated from actual immutable upstream functions, never a
// second implementation. Run outside pristine upstream tests; only LS is tested.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { writeFileSync } from "node:fs";
const revision = "f00fdfdd89cd31d163a3d894aa5915e418456b58";
const nightly = "d2e6487045597eac7601be7837503b8e280b368d";
const storage = "apps/server/src/orchestration-v2/toolItemStorage.ts";
const handoff = "packages/provider-core/src/server/handoffBudget.ts";
const read = (ref, path) => execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8" });
const a = read(revision, storage), b = read(revision, handoff);
if (a !== read(nightly, storage) || b !== read(nightly, handoff))
  throw new Error("Review main/nightly differences before refreshing the oracle");
const keep = a.slice(a.indexOf("function keepEnds("), a.indexOf("\n/** Caps each string"));
const tail = b.slice(b.indexOf("export function limitCommandOutput("), b.indexOf("\n/** A bare /compact"));
const oracle = runInNewContext(stripTypeScriptTypes(
  `const REMOVED_MARKER_LENGTH = 64; const HANDOFF_COMMAND_OUTPUT_CHARS = 2000;\n${keep}\n${tail.replace("export ", "")}\n({keepEnds, limitCommandOutput})`));
const summary = value => ({ sha256: createHash("sha256").update(value).digest("hex"), bytes: Buffer.byteLength(value), units: value.length });
const cases = [
  [], [["a", 4096]], [["a", 4097]], [["é", 8192]], [["🐟", 4096]],
  [["a", 2015], ["🐟", 1], ["m", 6000], ["🐟", 1], ["b", 2015]],
  [["a", 2016], ["🐟", 1], ["m", 6000], ["🐟", 1], ["b", 2016]],
  [["a", 2000]], [["a", 2001]], [["🐟", 1000]], [["a", 1], ["🐟", 1000]],
  [["a", 8192], ["verdict ✓", 1]], [["\n\"\\\t", 2100]],
];
const result = { revision, nightly, sources: [storage, handoff].map(path => ({ path,
  blob: execFileSync("git", ["rev-parse", `${revision}:${path}`], { encoding: "utf8" }).trim() })),
  cases: cases.map(parts => {
    const input = parts.map(([value, count]) => value.repeat(count)).join("");
    return { parts, input: summary(oracle.keepEnds(input, 4096)), output: summary(oracle.limitCommandOutput({ type: "command_execution", output: input }).output) };
  }) };
writeFileSync(process.argv[2], JSON.stringify(result, null, 2) + "\n");
