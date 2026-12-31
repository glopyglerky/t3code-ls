import {
  EventId,
  OrchestrationV2ProviderSessionJson,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2ProviderTurnJson,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readArtifactOwners } from "./threadArtifactOwners.ts";
import type {
  ProjectionRecoveryRows,
  ProjectionAuditRow,
  ProjectionAuditPage,
} from "./ProjectionRecoveryRows.ts";
import type {
  ProjectionCommitStoreShape,
  ProjectionCommitStoreError,
} from "./ProjectionCommitStore.ts";

const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJson),
);
const decodeThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJson),
);
const decodeSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

const tables = [
  ["provider_turns", "provider_turn_id"],
  ["provider_threads", "provider_thread_id"],
  ["provider_sessions", "provider_session_id"],
] as const;

function unfinished(table: (typeof tables)[number][0], row: typeof ProjectionAuditRow.Type) {
  // Decode only open candidates. A damaged record cannot authorize a write to another key.
  let status: unknown;
  try {
    status = JSON.parse(row.payload_json)?.status;
  } catch {
    return;
  }
  switch (table) {
    case "provider_turns": {
      if (status !== "running" && status !== "pending") return;
      const turn = Option.getOrUndefined(decodeTurn(row.payload_json));
      if (turn?.id === row.entity_id) return { table, turn };
      return;
    }
    case "provider_threads": {
      if (status !== "active") return;
      const thread = Option.getOrUndefined(decodeThread(row.payload_json));
      if (thread?.id === row.entity_id && thread.appThreadId === row.thread_id)
        return { table, thread };
      return;
    }
    case "provider_sessions": {
      if (status === "error" || status === "stopped") return;
      const session = Option.getOrUndefined(decodeSession(row.payload_json));
      if (session?.id === row.entity_id) return { table, session };
      return;
    }
  }
}

/**
 * Startup runs before provider dispatch. The native audit cursor includes detached sessions
 * and runless turns that a live-thread recovery query cannot reach. Use the selected writer
 * directly for projection repair, without appending events or creating a session binding.
 */
export const endDeletedProviderWork = Effect.fn("endDeletedProviderWork")(function* <E>(
  reader: Pick<ProjectionRecoveryRows, "unreadablePage">,
  writer: Pick<ProjectionCommitStoreShape, "getThread" | "apply">,
  transaction: (effect: Effect.Effect<void, ProjectionCommitStoreError>) => Effect.Effect<void, E>,
) {
  // Skip malformed owners and avoid opening writer transactions on live threads.
  const { deleted } = yield* readArtifactOwners(reader, false);
  if (deleted.size === 0) return;
  for (const [table, id] of tables) {
    let after: string | null = null;
    do {
      const page: typeof ProjectionAuditPage.Type = yield* reader.unreadablePage(
        table,
        id,
        after,
        256,
      );
      for (const row of page.rows) {
        if (row.thread_id === null || !deleted.has(ThreadId.make(row.thread_id))) continue;
        const candidate = unfinished(table, row);
        if (!candidate) continue;
        const threadId = ThreadId.make(row.thread_id);
        yield* transaction(
          Effect.gen(function* () {
            const owner = yield* writer.getThread(threadId);
            if (!owner || owner.id !== threadId || owner.deletedAt === null) return;
            const base = {
              id: EventId.make("event:deleted-provider-repair"),
              threadId,
              occurredAt: owner.deletedAt,
            };
            let event: OrchestrationV2DomainEvent;
            switch (candidate.table) {
              case "provider_turns":
                event = {
                  ...base,
                  type: "provider-turn.updated",
                  nodeId: candidate.turn.nodeId,
                  payload: { ...candidate.turn, status: "cancelled", completedAt: owner.deletedAt },
                };
                break;
              case "provider_threads":
                event = {
                  ...base,
                  type: "provider-thread.updated",
                  driver: candidate.thread.driver,
                  providerInstanceId: candidate.thread.providerInstanceId,
                  payload: { ...candidate.thread, status: "idle" },
                };
                break;
              case "provider_sessions":
                event = {
                  ...base,
                  type: "provider-session.updated",
                  driver: candidate.session.driver,
                  providerInstanceId: candidate.session.providerInstanceId,
                  payload: { ...candidate.session, status: "stopped" },
                };
                break;
            }
            yield* writer.apply(event);
            if (candidate.table === "provider_threads") {
              // Applying a provider thread also selects it and changes the owner's timestamp.
              // Keep the original tombstone and its active pointer in the same transaction.
              yield* writer.apply({ ...base, type: "thread.deleted", payload: owner });
            }
          }),
        );
      }
      after = page.next;
      yield* Effect.yieldNow;
    } while (after !== null);
  }
});
