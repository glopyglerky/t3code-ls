// @effect-diagnostics nodeBuiltinImport:off -- Simulate free space without filling a disk.
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import { compactionBudget, planNativeBackup } from "./NativeDatabaseStorageBackend.ts";

const disk = vi.hoisted(() => ({ free: 0n }));
vi.mock("node:fs/promises", async (load) => ({
  ...(await load<typeof import("node:fs/promises")>()),
  statfs: async () => ({ bavail: disk.free, bsize: 1n }),
}));

it("counts both allocations on a shared device and rounds each source reserve up", () => {
  for (let bytes = 1n; bytes <= 4096n; bytes++) {
    const together = compactionBudget(bytes, true);
    const apart = compactionBudget(bytes, false);
    assert.equal(together.source, apart.source + apart.backup);
    assert.equal(together.backup, 0n);
    assert.equal(apart.backup, bytes);
    assert.isTrue(apart.source * 10n >= bytes * 12n);
    assert.isTrue((apart.source - 1n) * 10n < bytes * 12n);
  }
});

it("stops before pruning if capacity disappears or the recovery file is missing", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "compaction-"));
  try {
    const source = Path.join(root, "source.omdb");
    const backup = Path.join(root, "backup.omdb");
    await FS.writeFile(source, new Uint8Array(100));
    disk.free = 219n;
    assert.isTrue(await Effect.runPromise(Effect.isFailure(planNativeBackup(source))));
    disk.free = 220n;
    const plan = await Effect.runPromise(planNativeBackup(source));
    const refused = () => Effect.runPromise(Effect.isFailure(plan.verify(backup, 100)));
    assert.isTrue(await refused());
    await FS.writeFile(backup, new Uint8Array(100));
    disk.free = 119n;
    assert.isTrue(await refused());
    disk.free = 120n;
    assert.isFalse(await refused());
    await FS.truncate(backup, 99);
    assert.isTrue(await refused());
  } finally {
    await FS.rm(root, { recursive: true, force: true });
  }
});
