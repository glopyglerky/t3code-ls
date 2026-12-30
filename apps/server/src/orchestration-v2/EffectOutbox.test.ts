import { assert, it } from "@effect/vitest";
import { CheckpointScopeId, CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";

const layerDatabase = SqlitePersistence.layerMemory;
const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase));
const layerIsolatedOutbox = Layer.fresh(EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)));

function makeWorkerLayer(
  workerId: string,
  outbox: EffectOutbox.EffectOutboxV2["Service"],
  execute: EffectWorker.OrchestrationEffectExecutorV2["Service"]["execute"],
) {
  return EffectWorker.layerWithOptions({ workerId }).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({ execute }),
        ),
      ),
    ),
  );
}

it.layer(layerEffectOutbox)("EffectOutboxV2 and EffectWorkerV2", (it) => {
  it.effect("fails an effect type this build does not know from the housekeeping lane", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        )
        VALUES ('effect:unknown-type', 'command:unknown-type', 'thread:unknown-type',
          'future.effect', '{"type":"future.effect"}', 'pending', ${now}, ${now}, ${now})
      `;
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "unknown-type", lane: "housekeeping" })),
      );
      const [row] = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:unknown-type'
      `;
      assert.equal(row?.status, "failed");
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );

  const clockSetBackStart = (name: string) => ({
    id: `effect:outbox-clock-set-back:${name}`,
    commandId: CommandId.make(`command:outbox-clock-set-back:${name}`),
    threadId: ThreadId.make(`thread:outbox-clock-set-back:${name}`),
    request: {
      type: "provider-turn.start" as const,
      runId: RunId.make(`run:outbox-clock-set-back:${name}`),
    },
  });

  it.effect("keeps only each effect's own delay when the clock is set back", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-worker";
      const claimedId = outbox
        .claimNext({ workerId })
        .pipe(Effect.map((claimed) => Option.getOrUndefined(claimed)?.id));
      const retried = [clockSetBackStart("retry-a"), clockSetBackStart("retry-b")];
      const due = clockSetBackStart("due");

      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue(retried);
      for (const { id } of retried) {
        assert.equal(yield* claimedId, id);
        yield* outbox.retry({ effectId: id, workerId, error: "failed once", delayMs: 10_250 });
      }
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.equal(yield* claimedId, due.id);
      yield* TestClock.adjust("10249 millis");
      assert.isUndefined(yield* claimedId);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual([yield* claimedId, yield* claimedId], [retried[0]?.id, retried[1]?.id]);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect("finds waiting effects when the clock was set back before the first claim", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "clock-set-back-restart-worker";
      const due = clockSetBackStart("restart");
      yield* TestClock.adjust("2 hours");
      yield* outbox.enqueue([due]);

      yield* TestClock.setTime(0);
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      assert.equal(DateTime.toEpochMillis(Option.getOrThrow(yield* outbox.nextClaimableAt())), 0);
      assert.equal(Option.getOrUndefined(yield* outbox.claimNext({ workerId }))?.id, due.id);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutbox))),
  );

  it.effect(
    "preserves per-thread FIFO across lanes and wakes turns immediately when housekeeping settles",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const key = "outbox-cross-lane-wakeup";
        const threadId = ThreadId.make(`thread:${key}`);
        const captureStarted = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const turnStarted = yield* Deferred.make<void>();

        const layerWorker = makeWorkerLayer("cross-lane-wakeup-worker", outbox, (effect) =>
          effect.request.type === "checkpoint.capture"
            ? Deferred.succeed(captureStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCapture)),
              )
            : Deferred.succeed(turnStarted, undefined).pipe(Effect.asVoid),
        );

        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            livenessPollIntervalMs: 10_000_000,
          }).pipe(Effect.forkScoped);

          const turnEffectId = `effect:${key}:turn`;
          yield* outbox.enqueue([
            {
              id: `effect:${key}:capture`,
              commandId: CommandId.make(`command:${key}:capture`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: RunId.make(`run:${key}:capture`),
                scopeId: CheckpointScopeId.make(`scope:${key}`),
              },
            },
            {
              id: turnEffectId,
              commandId: CommandId.make(`command:${key}:turn`),
              threadId,
              request: {
                type: "provider-turn.start",
                runId: RunId.make(`run:${key}:turn`),
              },
            },
          ]);
          yield* outbox.notifyAvailable(1, ["housekeeping", "turns"]);

          yield* Deferred.await(captureStarted);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "pending");

          yield* Deferred.succeed(releaseCapture, undefined);
          yield* Deferred.await(turnStarted);
          yield* outbox.awaitSettled(turnEffectId);
          assert.equal(Option.getOrThrow(yield* outbox.get(turnEffectId)).status, "succeeded");
        }).pipe(Effect.provide(layerWorker), Effect.scoped);
      }),
  );

  it.effect("wakes only the settled lane and lanes pending on that thread", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const turn = clockSetBackStart("selective");
      const workerId = "selective";
      yield* outbox.enqueue([
        turn,
        {
          ...turn,
          id: "effect:after-start",
          request: { type: "terminal.cleanup" },
        },
      ]);
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId, lane: "housekeeping" })));
      assert.equal(
        Option.getOrThrow(yield* outbox.claimNext({ workerId, lane: "turns" })).id,
        turn.id,
      );
      const unrelated = yield* outbox.awaitLane!("titles").pipe(Effect.forkChild);
      yield* outbox.succeed({ effectId: turn.id, workerId });
      yield* outbox.awaitLane!("turns");
      yield* outbox.awaitLane!("housekeeping");
      yield* Effect.yieldNow;
      assert.isUndefined(unrelated.pollUnsafe());
    }).pipe(Effect.provide(layerIsolatedOutbox)),
  );
});
