import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2CheckpointScopeJson,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type RunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ProjectionRecoveryRows, ProjectionAuditPage } from "./ProjectionRecoveryRows.ts";

type Owner = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "forkedFrom" | "deletedAt" | "worktreePath"
>;
export interface ArtifactOwners {
  readonly live: ReadonlySet<ThreadId>;
  readonly deleted: ReadonlyMap<ThreadId, Owner>;
  readonly scopes: ReadonlyMap<
    ThreadId,
    ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "id" | "cwd">>
  >;
  readonly inherited: ReadonlyMap<ThreadId, ReadonlySet<RunId>>;
}

const thread = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const scope = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2CheckpointScopeJson));

/** A live fork can inherit history through deleted intermediate forks. */
export function inheritedRuns(owners: ReadonlyMap<ThreadId, Owner>, includeSideChats: boolean) {
  const inherited = new Map<ThreadId, Set<RunId>>();
  const seen = new Set<ThreadId>();
  const pending = [...owners.values()].filter((owner) => owner.deletedAt === null);
  for (const owner of pending) {
    if (seen.has(owner.id) || (!includeSideChats && owner.lineage.sideChat)) continue;
    seen.add(owner.id);
    const fork = owner.forkedFrom;
    if (fork?.type !== "run") continue;
    const runs = inherited.get(fork.threadId) ?? new Set<RunId>();
    runs.add(fork.runId);
    inherited.set(fork.threadId, runs);
    const source = owners.get(fork.threadId);
    if (source) pending.push(source);
  }
  return inherited;
}

/** Read only owner metadata. No messages, outputs, or complete thread projections. */
export const readArtifactOwners = Effect.fn("readArtifactOwners")(function* (
  reader: Pick<ProjectionRecoveryRows, "unreadablePage">,
  includeScopes: boolean,
) {
  const owners = new Map<ThreadId, Owner>();
  const live = new Set<ThreadId>();
  const deleted = new Map<ThreadId, Owner>();
  const scopes = new Map<ThreadId, Array<Pick<OrchestrationV2CheckpointScope, "id" | "cwd">>>();
  let after: string | null = null;
  do {
    const page: typeof ProjectionAuditPage.Type = yield* reader.unreadablePage(
      "threads",
      "thread_id",
      after,
      500,
    );
    for (const row of page.rows) {
      const owner = Option.getOrUndefined(thread(row.payload_json));
      if (!owner || owner.id !== row.entity_id || owner.id !== row.thread_id) {
        // A damaged row still owns its log name. It may also be an intermediate fork.
        live.add(ThreadId.make(row.entity_id));
        continue;
      }
      owners.set(owner.id, owner);
      if (owner.deletedAt === null) live.add(owner.id);
      else deleted.set(owner.id, owner);
    }
    after = page.next;
    yield* Effect.yieldNow;
  } while (after !== null);
  const inherited = inheritedRuns(owners, includeScopes);
  if (includeScopes && deleted.size > 0) {
    if (live.size + deleted.size !== owners.size) {
      // A damaged fork payload cannot name its source. The transfer retains both keys.
      do {
        const page: typeof ProjectionAuditPage.Type = yield* reader.unreadablePage(
          "context_transfers",
          "context_transfer_id",
          after,
          500,
        );
        for (const row of page.rows) {
          if (
            !row.thread_id ||
            !row.target_thread_id ||
            owners.has(ThreadId.make(row.target_thread_id))
          )
            continue;
          let source: ThreadId | undefined = ThreadId.make(row.thread_id);
          while (source !== undefined && !inherited.has(source)) {
            inherited.set(source, new Set());
            const parent: Owner["forkedFrom"] | undefined = owners.get(source)?.forkedFrom;
            source = parent?.type === "run" ? parent.threadId : undefined;
          }
        }
        after = page.next;
        yield* Effect.yieldNow;
      } while (after !== null);
    }
    do {
      const page: typeof ProjectionAuditPage.Type = yield* reader.unreadablePage(
        "checkpoint_scopes",
        "scope_id",
        after,
        500,
      );
      for (const row of page.rows) {
        if (!row.thread_id || !deleted.has(ThreadId.make(row.thread_id))) continue;
        const entry = Option.getOrUndefined(scope(row.payload_json));
        if (!entry || entry.id !== row.entity_id || entry.threadId !== row.thread_id) continue;
        const group = scopes.get(entry.threadId) ?? [];
        group.push({ id: entry.id, cwd: entry.cwd });
        scopes.set(entry.threadId, group);
      }
      after = page.next;
      yield* Effect.yieldNow;
    } while (after !== null);
  }
  return { live, deleted, scopes, inherited } satisfies ArtifactOwners;
});
