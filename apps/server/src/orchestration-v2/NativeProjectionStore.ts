import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RedbClient } from "../persistence/RedbClient.ts";
import * as NativeProjectionCommitStore from "../persistence/NativeProjectionCommitStore.ts";
import { endDeletedProviderWork } from "./deletedProviderWork.ts";
import * as NativeProjectionLookupRows from "./NativeProjectionLookupRows.ts";
import * as NativeProjectionControlRows from "./NativeProjectionControlRows.ts";
import * as NativeProjectionContextRows from "./NativeProjectionContextRows.ts";
import * as NativeProjectionRecordRows from "./NativeProjectionRecordRows.ts";
import * as NativeProjectionRecoveryRows from "./NativeProjectionRecoveryRows.ts";
import * as NativeProjectionShellRows from "./NativeProjectionShellRows.ts";
import * as NativeThreadFind from "./NativeThreadFind.ts";
import {
  ProjectionStoreV2,
  ProjectionStoreApplyEventError,
  ProjectionStoreSetupError,
  makeProjectionLookups,
  makeProjectionControls,
  makeProjectionContexts,
  makeProjectionRecovery,
  type ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";

/** One complete application projection boundary; every operation uses the same native owner. */
export const make = Effect.gen(function* () {
  const client = yield* RedbClient;
  while (!(yield* client.prepareOutbox).prepared) yield* Effect.yieldNow;
  while (!(yield* client.prepareAuxiliary).prepared) yield* Effect.yieldNow;
  const writer = yield* NativeProjectionCommitStore.make;
  const recovery = yield* NativeProjectionRecoveryRows.make;
  const lookups = makeProjectionLookups(yield* NativeProjectionLookupRows.makeRows);
  const { requireThread: _requireThread, ...publicLookups } = lookups;
  // Count explicit point reads only. Keep fixed-size, process-local aggregates.
  // No item IDs, tool names, paths or payloads are recorded.
  if ((yield* HostProcess.Environment).T3_CODE_LS_TOOL_READ_STATS === "1") {
    const lookup = publicLookups.getTurnItem;
    const counts = { total: 0, recent: 0, days2to29: 0, days30Plus: 0, expired: 0 };
    publicLookups.getTurnItem = (input) =>
      lookup(input).pipe(
        Effect.tap((item) => Effect.gen(function* () {
          if (item?.type !== "dynamic_tool" && item?.type !== "command_execution") return;
          const age = (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(item.updatedAt);
          const day = 86_400_000;
          counts.total++;
          if (age >= 30 * day) counts.days30Plus++;
          else if (age >= 2 * day) counts.days2to29++;
          else counts.recent++;
          if (item.outputExpired) counts.expired++;
          if (counts.total === 1 || counts.total % 256 === 0)
            yield* Effect.logInfo("OMDB explicit tool item lookups", { ...counts });
        })),
      );
  }
  const readTimeline = yield* NativeProjectionRecordRows.makeTimelineIndex;
  const find = yield* NativeThreadFind.make((threadId) =>
    readTimeline(threadId, new Set()).pipe(Effect.map((index) => index.visible)),
  );
  return {
    ...publicLookups,
    ...makeProjectionControls(yield* NativeProjectionControlRows.makeRows, lookups),
    ...makeProjectionContexts(yield* NativeProjectionContextRows.make, lookups),
    ...makeProjectionRecovery(recovery),
    endDeletedThreadProviderWork: endDeletedProviderWork(
      recovery,
      writer,
      client.withTransaction,
    ).pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause }))),
    ...(yield* NativeProjectionShellRows.make),
    ...(yield* NativeProjectionRecordRows.makeSnapshots),
    ...(yield* NativeProjectionRecordRows.makeTimelinePages),
    ...find,
    getThreadRecords: yield* NativeProjectionRecordRows.make,
    apply: (event) =>
      writer
        .apply(event)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectionStoreApplyEventError({ eventType: event.type, cause }),
          ),
        ),
  } satisfies ProjectionStoreV2Shape;
}).pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

export const layer = Layer.effect(ProjectionStoreV2, make);
