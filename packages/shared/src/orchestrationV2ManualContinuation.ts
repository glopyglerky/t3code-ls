import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

export function unsentManualContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  let sourceId = run?.manualContinuationOfRunId;
  if (sourceId === undefined) return undefined;
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const acceptedAttempts = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  // Index once. A long continuation chain should not rescan all attempts at every link
  // or spread a large attempt list onto the JavaScript argument stack.
  type RunId = OrchestrationV2Run["id"];
  const accepted = new Map<RunId, number>();
  const restarted = new Map<RunId, number>();
  for (const attempt of projection.attempts) {
    const { id, runId, reason, attemptOrdinal } = attempt;
    if (acceptedAttempts.has(id)) {
      accepted.set(runId, Math.max(accepted.get(runId) ?? 0, attemptOrdinal));
    }
    if (reason === "steering_restart") {
      restarted.set(runId, Math.max(restarted.get(runId) ?? 0, attemptOrdinal));
    }
  }
  const visited = new Set<RunId>();
  while (sourceId !== undefined && !visited.has(sourceId)) {
    visited.add(sourceId);
    const source = runs.get(sourceId);
    if (source === undefined) return undefined;
    // An accepted attempt delivered everything before it. A later restart still owes its steering message.
    const delivered = accepted.get(sourceId) ?? 0;
    if ((restarted.get(sourceId) ?? 0) > delivered) return source;
    if (delivered > 0) return undefined;
    if (source.manualContinuationOfRunId === undefined) return source;
    sourceId = source.manualContinuationOfRunId;
  }
  return undefined;
}
