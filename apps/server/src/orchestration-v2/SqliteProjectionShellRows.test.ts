import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteProjectionShellRows from "./SqliteProjectionShellRows.ts";

it.layer(SqlitePersistence.layerMemory)("shell counts after queued-input index repair", (it) => {
  it.effect("subtracts only valid held input in thread and fork counts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* SqliteProjectionShellRows.make;
      const threadId = ThreadId.make("thread:queue-index");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          'run:queue', ${threadId}, 1, 'codex', NULL, 'cancelled',
          '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', '{}'
        )
      `;
      const payloads = ['{"inputIntent":"queued_turn"}', '{"inputIntent":"turn_start"}', "{broken"];
      for (const [i, payload] of payloads.entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${"item:" + i}, ${threadId}, 'run:queue', NULL, NULL, NULL, NULL, ${i + 1},
            'user_message', 'completed', '2026-12-01T00:01:00Z', ${payload}
          )
        `;
      }
      // Preserve malformed rows for recovery. Only the first row is proven to be a queued input.
      const counts = yield* rows.selectShellItemCounts([threadId]);
      const inherited = yield* rows.selectShellRunItemCounts([threadId]);
      assert.deepStrictEqual(
        counts.map((row) => row.item_count),
        [2],
      );
      assert.deepStrictEqual(
        inherited.map((row) => row.item_count),
        [2],
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run:queue'`;
      assert.equal((yield* rows.selectShellItemCounts([threadId]))[0]?.item_count, 3);
      assert.equal((yield* rows.selectShellRunItemCounts([threadId]))[0]?.item_count, 3);
    }),
  );
});
