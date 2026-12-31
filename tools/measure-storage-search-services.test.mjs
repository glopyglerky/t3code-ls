import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  fixture,
  normalizeSearch,
  reserveReport,
  runWorker,
  verifyTrial,
  threadId,
  validate,
} from "./measure-storage-search-services.mjs";

test("bounded paired input preserves the complete long history and Unicode bytes", () => {
  const small = fixture(100);
  const larger = fixture(1000);
  assert.deepEqual(larger.slice(0, 100), small);
  assert.equal(small[0].messages.length, 200);
  assert.equal(
    small.reduce((count, row) => count + row.messages.length, 0),
    398,
  );
  assert.equal(
    new Set(larger.flatMap((row) => row.messages.map((message) => message.id))).size,
    2198,
  );
  assert.ok(small[0].messages[0].text.includes('Café 東京 😀 "exact"\n'));
  assert.equal(small[0].id, threadId(0));
  assert.throws(() => fixture(100000), /bounded service history/);
});

test("semantic comparison retains ranking order, source, message IDs and exact snippets", () => {
  const matches = [
    { threadId: "b", source: "message", messageId: "m", snippet: '😀 "exact"\n', score: 7 },
    { threadId: "a", source: "title", score: 1 },
  ];
  assert.deepEqual(normalizeSearch({ matches }), [
    { threadId: "b", source: "message", messageId: "m", snippet: '😀 "exact"\n' },
    { threadId: "a", source: "title" },
  ]);
  assert.notDeepEqual(
    normalizeSearch({ matches }),
    normalizeSearch({ matches: matches.toReversed() }),
  );
});

test("rejects reused outputs, shared source roles and changed native executables before execution", () => {
  assert.ok(process.env.T3_CODE_LS_TEST_TMPDIR, "test scratch must be explicitly owned");
  const root = fs.mkdtempSync(join(process.env.T3_CODE_LS_TEST_TMPDIR, "service-harness-test-"));
  try {
    const helper = join(root, "native-fixture");
    fs.writeFileSync(helper, "identity-only fixture; never executed");
    const helperSha256 = createHash("sha256").update(fs.readFileSync(helper)).digest("hex");
    const builds = Object.fromEntries(
      ["upstream", "previous", "candidate"].map((role, index) => {
        const source = join(root, role);
        fs.mkdirSync(source);
        return [
          role,
          {
            source,
            commit: String(index + 1).repeat(40),
            tree: "a".repeat(40),
            ...(role === "upstream" ? {} : { helper, helperSha256, profile: "release" }),
          },
        ];
      }),
    );
    const config = {
      scope: "storage-search-services",
      pairs: 1,
      histories: [100],
      builds,
      scratch: join(root, "profiles"),
      output: join(root, "new-report.json"),
    };
    validate(config);
    assert.throws(
      () =>
        validate({
          ...config,
          builds: { ...builds, candidate: { ...builds.candidate, profile: "debug" } },
        }),
      /independently verified release build/,
    );
    assert.throws(
      () =>
        validate({
          ...config,
          builds: { ...builds, candidate: { ...builds.candidate, profile: undefined } },
        }),
      /independently verified release build/,
    );
    assert.throws(() => validate({ ...config, pairs: 4 }));
    assert.throws(() => validate({ ...config, startPair: 3 }));
    assert.throws(() => validate({ ...config, roles: ["candidate", "candidate"] }));
    assert.throws(() => validate({ ...config, roles: ["untrusted"] }));
    assert.throws(() => validate({ ...config, queries: ["not-a-fixture-query"] }));
    assert.throws(() => validate({ ...config, queryRounds: 0 }));
    fs.writeFileSync(config.output + ".partial", "retained partial evidence");
    assert.throws(() => validate(config), /retained partial measurement/);
    assert.equal(fs.readFileSync(config.output + ".partial", "utf8"), "retained partial evidence");
    fs.unlinkSync(config.output + ".partial");
    assert.throws(() => validate({ ...config, histories: [1000, 100] }));
    assert.throws(() =>
      validate({
        ...config,
        builds: { ...builds, candidate: { ...builds.candidate, source: builds.previous.source } },
      }),
    );
    fs.writeFileSync(config.output, "retained evidence");
    assert.throws(() => validate(config), /refusing to replace/);
    assert.equal(fs.readFileSync(config.output, "utf8"), "retained evidence");
    fs.writeFileSync(helper, "changed identity");
    assert.throws(() => validate({ ...config, output: join(root, "another-report.json") }));
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("retained worker logs refuse execution before a child is spawned", async () => {
  assert.ok(process.env.T3_CODE_LS_TEST_TMPDIR);
  const root = fs.mkdtempSync(join(process.env.T3_CODE_LS_TEST_TMPDIR, "service-log-collision-"));
  const log = join(root, "retained.log");
  try {
    fs.writeFileSync(log, "retained worker evidence");
    await assert.rejects(runWorker({ profile: root }, log), { code: "EEXIST" });
    assert.equal(fs.readFileSync(log, "utf8"), "retained worker evidence");
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("only one writer can reserve evidence and a late final report survives publication", () => {
  assert.ok(process.env.T3_CODE_LS_TEST_TMPDIR);
  const root = fs.mkdtempSync(join(process.env.T3_CODE_LS_TEST_TMPDIR, "reports-"));
  try {
    const output = join(root, "data.json");
    const report = { mismatches: [], trials: [] };
    const first = reserveReport(output, report);
    assert.throws(() => reserveReport(output, {}), { code: "EEXIST" });
    report.trials.push("seed");
    first.checkpoint();
    assert.deepEqual(JSON.parse(fs.readFileSync(output + ".partial")), report);
    fs.writeFileSync(output, "retained");
    assert.throws(() => first.publish(), { code: "EEXIST" });
    assert.equal(fs.readFileSync(output, "utf8"), "retained");
    assert.deepEqual(JSON.parse(fs.readFileSync(output + ".partial")), report);
    const mismatch = join(root, "mismatch.json");
    const other = reserveReport(mismatch, report);
    report.mismatches.push({ query: "東京" });
    assert.throws(() => other.publish(), /service parity failed/);
    assert.deepEqual(JSON.parse(fs.readFileSync(mismatch)), report);
    assert.ok(!fs.existsSync(mismatch + ".partial"));
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("every phase must return the correct history and exactly the requested search rounds", () => {
  const input = {
    role: "candidate",
    phase: "reopen",
    threads: 100,
    queries: ["cafe", "東京"],
    queryRounds: 2,
  };
  const digest = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const data = fixture(input.threads);
  const result = {
    ...input,
    datasetSha256: digest(data),
    historySha256: digest(data[0].messages),
    searches: [0, 1].flatMap((round) =>
      input.queries.map((query) => ({ query, round, latencyMs: 0, nodeCpuMs: 0, matches: [] })),
    ),
  };
  verifyTrial(result, input);
  for (const change of [
    { role: "upstream" },
    { phase: "seed" },
    { threads: 1000 },
    { datasetSha256: digest([]) },
    { historySha256: digest([]) },
    { searches: result.searches.slice(1) },
    { searches: result.searches.toReversed() },
  ]) {
    assert.throws(() => verifyTrial({ ...result, ...change }, input));
  }
  for (const change of [{ round: 1 }, { latencyMs: null }, { nodeCpuMs: -1 }, { matches: {} }]) {
    const searches = [{ ...result.searches[0], ...change }, ...result.searches.slice(1)];
    assert.throws(() => verifyTrial({ ...result, searches }, input));
  }
});
