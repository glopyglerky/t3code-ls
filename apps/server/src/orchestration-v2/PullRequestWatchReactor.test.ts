import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  PullRequestOperationError,
  PullRequestDetail,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";

// Exercise the production owner with controlled persistence and host boundaries.
vi.mock("./Orchestrator.ts", async () => {
  const Context = await import("effect/Context");
  return { OrchestratorV2: Context.Service("test/pr-watch-engine") };
});
vi.mock("./ProjectionStore.ts", async () => {
  const Context = await import("effect/Context");
  return { ProjectionStoreV2: Context.Service("test/pr-watch-projections") };
});
vi.mock("../pullRequest/PullRequestService.ts", async () => {
  const Context = await import("effect/Context");
  return { PullRequestService: Context.Service("test/pr-watch-host") };
});
vi.mock("../serverActivation.ts", () => ({ forkParked: () => Effect.void }));
vi.mock("../sourceControl/threadPullRequests.ts", () => ({
  normalizeThreadPullRequestKey: (link: { host: string }) => link,
  threadPullRequestKeyOf: (link: { host: string; repository: string; number: number }) =>
    `${link.host}/${link.repository}/${link.number}`,
  visibleThreadPullRequests: (links: unknown[]) => links,
}));

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { make } from "./PullRequestWatchReactor.ts";

const startedAt = "2026-10-02T12:00:00.000Z";
const initialWatch: ThreadPullRequestWatch = {
  startedAt,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: startedAt,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};

describe("PullRequestWatchReactor owner policy", () => {
  it.effect.each([
    { quiet: undefined, ending: "closed" },
    { quiet: undefined, ending: "merged" },
    { quiet: false, ending: "closed" },
    { quiet: true, ending: "closed" },
    { quiet: false, ending: "merged" },
    { quiet: true, ending: "merged" },
  ] as const)("persists progress and handles $ending (quiet: $quiet)", ({ quiet, ending }) =>
    Effect.gen(function* () {
      let watch: ThreadPullRequestWatch | undefined = initialWatch;
      const commands: Array<{ watch: ThreadPullRequestWatch | null; wake?: unknown }> = [];
      let revision = 0;
      let state: PullRequestDetail["state"] = "open";
      let status: "pending" | "success" = "pending";
      let required = false;
      let activityFails = false;
      const host = Layer.mock(PullRequestService.PullRequestService)({
        watchFingerprint: () =>
          Effect.succeed({ status: String(revision), remarks: String(revision) }),
        invalidate: () => Effect.void,
        detail: () =>
          Effect.succeed(
            PullRequestDetail.make({
              provider: SourceControlProviderKind.make("github"),
              capabilities: {
                diff: true,
                comment: true,
                actions: [],
                mergeMethods: [],
                search: false,
                checksAlwaysReport: true,
                review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
                reviewers: { request: false, listCandidates: false },
              },
              viewerPermissions: {
                actions: [],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              },
              projectId: ProjectId.make("project"),
              projectTitle: "Watch fixture",
              workspaceRoot: "/workspace/watch-fixture",
              repository: "o/r",
              number: 1,
              title: "Watched pull request",
              body: "",
              url: "https://github.com/o/r/pull/1",
              state,
              isDraft: false,
              headBranch: "feature",
              headSha: "aaaaaaaaaa",
              baseBranch: "main",
              mergeability: "mergeable",
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              createdAt: startedAt,
              updatedAt: startedAt,
              mergedAt: state === "merged" ? startedAt : null,
              closedAt: state === "closed" ? startedAt : null,
              reviewers: [],
              labels: [],
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              viewer: "agent",
              author: null,
              checks: [
                {
                  name: required ? "build" : "test",
                  status,
                  required,
                  url: null,
                  description: null,
                },
              ],
            }),
          ),
        activity: () =>
          activityFails
            ? Effect.fail(
                new PullRequestOperationError({
                  operation: "activity",
                  detail: "fixture unavailable",
                }),
              )
            : Effect.succeed({
                comments: [],
                commentCount: 0,
                commits: [],
                reviewThreads: [],
                commentsTruncated: false,
                reviewThreadsTruncated: false,
              }),
      });
      const reactor = yield* make.pipe(
        Effect.provide(
          Layer.mergeAll(
            host,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadsWithPullRequests: () =>
                Effect.succeed([
                  {
                    id: ThreadId.make("thread"),
                    projectId: ProjectId.make("project"),
                    settledAt: null,
                    settledOverride: null,
                    lineage: {
                      rootThreadId: ThreadId.make("thread"),
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    pullRequests: [
                      {
                        host: "github.com",
                        repository: "o/r",
                        number: 1,
                        url: "https://github.com/o/r/pull/1",
                        source: "agent",
                        linkedAt: startedAt,
                        stack: null,
                        snapshot: null,
                        ...(watch === undefined ? {} : { watch }),
                      },
                    ],
                  },
                ]),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Effect.sync(() => {
                  assert.equal(command.type, "thread.pull-request-watch.sync");
                  if (command.type !== "thread.pull-request-watch.sync")
                    throw new Error("unexpected dispatch");
                  commands.push(command);
                  watch = command.watch ?? undefined;
                  return { sequence: commands.length, storedEvents: [] };
                }),
            }),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => crypto.getRandomValues(new Uint8Array(size))),
            ),
            ConfigProvider.layer(
              ConfigProvider.fromUnknown(
                quiet === undefined ? {} : { T3CODE_PR_WATCH_ACTIONABLE_ONLY: quiet },
              ),
            ),
          ),
        ),
      );
      yield* reactor.sweep;
      assert.isTrue(watch?.checksPending);
      status = "success";
      revision++;
      yield* reactor.sweep;
      assert.isTrue(watch?.passed);
      assert.equal(
        commands.filter((command) => command.wake !== undefined).length,
        quiet === false ? 1 : 0,
      );
      const count = commands.length;
      yield* reactor.sweep;
      assert.equal(commands.length, count);
      required = true;
      status = "pending";
      revision++;
      yield* reactor.sweep;
      // A new required gate, unlike routine advisory completion, must wake its dependents.
      status = "success";
      revision++;
      yield* reactor.sweep;
      assert.equal(
        commands.filter((command) => command.wake !== undefined).length,
        quiet === false ? 2 : 1,
      );
      state = ending;
      activityFails = true;
      revision++;
      yield* reactor.sweep;
      assert.isUndefined(watch);
      if (ending === "closed") {
        assert.include(JSON.stringify(commands.at(-1)?.wake), "closed, stopped watching");
      } else {
        assert.isUndefined(commands.at(-1)?.wake);
      }
    }),
  );
});
