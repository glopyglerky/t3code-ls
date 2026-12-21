// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalJsonInEffect:off - owned hosted fixture only.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { WS_METHODS, ORCHESTRATION_V2_WS_METHODS, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  authenticatePackagedServer,
  reservePort,
  startPackagedServer,
} from "../apps/server/scripts/packaged-server-fixture.ts";

const startupPhases = [
  "starting keybindings runtime",
  "starting server settings runtime",
  "recording startup heartbeat",
  "headless access info",
  "browser open check",
  "waiting for http listener",
  "publishing welcome event",
  "publishing ready event",
  "complete",
] as const;

function readStartupObservations(logPath: string) {
  if (!NodeFS.existsSync(logPath)) return { outputBytes: 0, phases: [], errorCodes: [] };
  const fd = NodeFS.openSync(logPath, "r");
  try {
    const { size } = NodeFS.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, 128 * 1024));
    const count = NodeFS.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.subarray(0, count).toString("utf8");
    return {
      outputBytes: size,
      phases: startupPhases.filter((phase) => lines.includes(`startup phase: ${phase}`)),
      errorCodes: [
        ...new Set(
          lines.match(
            /\b(?:ENOENT|EACCES|EPERM|EADDRINUSE|ENOSPC|EPIPE|ECONNRESET|ERR_MODULE_NOT_FOUND|SQLITE_BUSY|SQLITE_CANTOPEN)\b/gu,
          ),
        ),
      ],
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** Only the existing synthetic replay adapter may run in this disposable profile. */
export async function withAndroidPairingFixture(
  input: {
    temporary: string;
    signal: AbortSignal;
    record: (receipt: Record<string, unknown>) => void;
  },
  pairing?: {
    device: (args: string[]) => void;
    cleanupDevice: (args: string[]) => void;
    execute: () => Promise<unknown>;
    reopen: () => Promise<unknown>;
  },
) {
  NodeAssert.equal(process.env.GITHUB_ACTIONS, "true");
  NodeAssert.equal(Effect.runSync(HostProcess.Platform), "linux");
  NodeAssert.equal(Effect.runSync(HostProcess.Architecture), "x64");
  NodeAssert.deepEqual(Object.keys(NodeOS.networkInterfaces()), ["lo"]);
  // The JavaScript bundle resolves its declared external packages from apps/server.
  const bundle = NodePath.resolve(import.meta.dirname, "../apps/server/dist/bin.mjs");
  NodeAssert.equal(
    NodeFS.realpathSync(bundle),
    bundle,
    "Stage an owned packaged server, not a source/home symlink",
  );
  const scratch = NodeFS.mkdtempSync(NodePath.join(input.temporary, "outbox-pairing-"));
  NodeFS.chmodSync(scratch, 0o700);
  const home = NodePath.join(scratch, "home");
  const state = NodePath.join(scratch, "state");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: NodePath.join(scratch, "bin"),
    TMPDIR: NodePath.join(scratch, "tmp"),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local/share"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
    T3_CODE_LS_IMPLEMENTATION: "native",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "true",
    NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const sockets = new Set<NodeNet.Socket>();
  const mappings = new Set<number>();
  let server: ReturnType<typeof startPackagedServer> | undefined;
  let proxy: NodeNet.Server | undefined;
  let control: NodeHttp.Server | undefined;
  let connected = true;
  let configured = false;
  let reopening = false;
  let offlineChecked = false;
  let dispatchTransition = 0;
  let transition = 0;
  let stopped = false;
  let checkpoint = "stage";
  const receipt: Record<string, unknown> = {
    schema: 1,
    status: "running",
    providerLaunchRequested: false,
    realProviderLaunchRequested: false,
    bundleSha256: NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(bundle)).digest("hex"),
  };
  const startup: Record<string, unknown> = {};
  receipt.startup = startup;
  const start = async (phase: "initial" | "reopen", port: number) => {
    const logPath = NodePath.join(scratch, `${phase}-startup.log`);
    const started = startPackagedServer({
      bundle,
      baseDir: state,
      env,
      port,
      logPath,
      signal: input.signal,
    });
    server = started;
    if (phase === "initial") receipt.serverPid = started.pid;
    let outcome = "ready";
    try {
      await started.ready;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      outcome =
        message === "Packaged server startup timed out"
          ? "timeout"
          : /^Packaged server exited during startup /u.test(message)
            ? "early-exit"
            : "startup-error";
      throw cause;
    } finally {
      // Keep only fixed phase names and error codes. The scratch log never becomes an artifact.
      startup[phase] = { outcome, ...readStartupObservations(logPath) };
    }
    return started;
  };
  const track = (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  };
  const listen = async (listener: NodeNet.Server) => {
    await new Promise<void>((resolve, reject) =>
      listener.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = listener.address();
    NodeAssert.ok(address && typeof address !== "string");
    return address.port;
  };
  try {
    for (const directory of [
      home,
      state,
      env.PATH!,
      env.TMPDIR!,
      NodePath.join(state, "userdata"),
    ]) {
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    NodeFS.symlinkSync("/usr/bin/git", NodePath.join(env.PATH!, "git"));
    NodeFS.writeFileSync(
      NodePath.join(state, "userdata/settings.json"),
      JSON.stringify({
        providerInstances: Object.fromEntries(
          [
            "codex",
            "claudeAgent",
            "pi",
            "cursor",
            "grok",
            "fx",
            "opencode",
            "antigravity",
            "kiro",
            "muse",
          ].map((driver) => [driver, { driver, enabled: false }]),
        ),
      }),
      { mode: 0o600 },
    );
    const workspace = NodePath.join(scratch, "workspace");
    NodeFS.mkdirSync(workspace);
    // Reuse the same recorded adapter as verify-gpui-thread-submit. No installed profile is consulted.
    const settingsPath = NodePath.join(state, "userdata/settings.json");
    const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
    settings.providerInstances.devReplay = {
      displayName: "Replay (dev)",
      driver: "acpRegistry",
      enabled: true,
      config: {
        source: "local",
        commandPath: process.execPath,
        commandArgs: [
          NodePath.resolve(import.meta.dirname, "../apps/server/scripts/dev-replay-agent.ts"),
        ],
      },
    };
    NodeFS.writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
    const port = await reservePort();
    checkpoint = "server-start";
    server = await start("initial", port);
    checkpoint = "server-auth";
    let client = await authenticatePackagedServer(server, input.signal);
    await client.createProject({
      projectId: ProjectId.make("t12-dispatch-project"),
      title: "T12 synthetic project",
      workspaceRoot: workspace,
    });
    if (pairing === undefined) {
      checkpoint = "authenticated-project-ready";
      receipt.status = "passed";
      return;
    }
    const reverse = (devicePort: number, hostPort: number) => {
      pairing.device(["reverse", "--no-rebind", `tcp:${devicePort}`, `tcp:${hostPort}`]);
      mappings.add(devicePort);
    };
    const accessSnapshot = () =>
      client.rpc((rpc) =>
        rpc[WS_METHODS.subscribeAuthAccess]({}).pipe(
          Stream.runHead,
          Effect.map((event) => {
            NodeAssert.ok(Option.isSome(event) && event.value.type === "snapshot");
            return event.value.payload;
          }),
        ),
      );
    const before = await accessSnapshot();
    const existingSessionIds = new Set(before.clientSessions.map((session) => session.sessionId));
    const descriptorResponse = await fetch(server.origin + "/.well-known/t3/environment", {
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]),
      redirect: "error",
    });
    NodeAssert.ok(descriptorResponse.ok);
    const descriptor = (await descriptorResponse.json()) as { environmentId: unknown };
    NodeAssert.equal(typeof descriptor.environmentId, "string");
    receipt.environmentId = descriptor.environmentId;
    const issued = (await client.request("/api/auth/pairing-token", {
      label: "T12 installed synthetic Android",
      scopes: ["orchestration:read", "orchestration:operate"],
    })) as { id: unknown; credential: unknown };
    NodeAssert.equal(typeof issued.credential, "string");
    const pairingUrl = new URL("http://127.0.0.1:47832/");
    pairingUrl.hash = new URLSearchParams({ token: issued.credential as string }).toString();
    proxy = NodeNet.createServer((downstream) => {
      track(downstream);
      if (!connected || sockets.size > 64) {
        downstream.destroy();
        return;
      }
      const upstream = track(NodeNet.connect(port, "127.0.0.1"));
      downstream.on("close", () => upstream.destroy());
      upstream.on("close", () => downstream.destroy());
      downstream.pipe(upstream);
      upstream.pipe(downstream);
    });
    const proxyPort = await listen(proxy);
    const paths = ["/drop-1", "/restore-1", "/drop-2", "/restore-2"];
    control = NodeHttp.createServer(async (request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      try {
        NodeAssert.equal(request.headers["content-length"] ?? "0", "0");
        NodeAssert.equal(request.headers["transfer-encoding"], undefined);
        if (request.method === "GET" && request.url === "/config" && !configured) {
          configured = true;
          response.end(
            JSON.stringify({
              environmentId: descriptor.environmentId,
              pairingUrl: pairingUrl.toString(),
            }),
          );
          return;
        }
        NodeAssert.ok(configured);
        if (request.method === "POST" && request.url === "/reopen-config" && reopening) {
          response.end(JSON.stringify({ environmentId: descriptor.environmentId }));
          return;
        }
        if (transition === paths.length && request.method === "POST") {
          if (request.url === "/drop-dispatch" && dispatchTransition === 0) {
            connected = false;
            pairing.device(["reverse", "--remove", "tcp:47832"]);
            mappings.delete(47832);
            for (const socket of sockets) socket.destroy();
            dispatchTransition = 1;
          } else if (
            request.url === "/assert-undispatched" &&
            dispatchTransition === 1 &&
            !offlineChecked
          ) {
            const shell = await client.rpc((rpc) =>
              rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
            );
            NodeAssert.ok(Option.isSome(shell) && shell.value.kind === "snapshot");
            NodeAssert.ok(
              !shell.value.snapshot.threads.some((thread) => thread.id === "t12-dispatch-thread"),
            );
            NodeAssert.ok(
              shell.value.snapshot.projects.some(
                (project) => project.id === "t12-dispatch-project",
              ),
            );
            // Independent host reads must not find the queued Android task before reconnect.
            offlineChecked = true;
          } else if (
            request.url === "/restore-dispatch" &&
            dispatchTransition === 1 &&
            offlineChecked
          ) {
            connected = true;
            reverse(47832, proxyPort);
            dispatchTransition = 2;
          } else throw new Error("Invalid dispatch transition");
          response.end("{}");
          return;
        }
        NodeAssert.equal(request.method, "POST");
        NodeAssert.equal(request.url, paths[transition]);
        NodeAssert.ok(transition < paths.length);
        if (transition % 2 === 0) {
          connected = false;
          pairing.device(["reverse", "--remove", "tcp:47832"]);
          mappings.delete(47832);
          for (const socket of sockets) socket.destroy();
        } else {
          connected = true;
          reverse(47832, proxyPort);
        }
        transition++;
        response.end("{}");
      } catch {
        // Do not echo request data or credentials to the app or retained host output.
        response.statusCode = 409;
        response.end("{}");
      }
    });
    control.requestTimeout = 5_000;
    control.headersTimeout = 5_000;
    control.maxHeadersCount = 16;
    const controlPort = await listen(control);
    reverse(47831, controlPort);
    reverse(47832, proxyPort);
    checkpoint = "installed-pair-reconnect";
    receipt.providerLaunchRequested = true;
    const observedEnvironment = await pairing.execute();
    NodeAssert.equal(observedEnvironment, descriptor.environmentId);
    NodeAssert.equal(transition, 4);
    NodeAssert.ok(configured);
    NodeAssert.equal(dispatchTransition, 2);
    NodeAssert.ok(offlineChecked);
    const projection = () =>
      client.rpc((rpc) =>
        rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: ThreadId.make("t12-dispatch-thread"),
        }),
      );
    const verifyProjection = (value: Awaited<ReturnType<typeof projection>>) => {
      NodeAssert.equal(value.thread.id, "t12-dispatch-thread");
      NodeAssert.equal(value.thread.projectId, "t12-dispatch-project");
      NodeAssert.equal(value.runs.length, 1);
      NodeAssert.equal(value.runs[0]!.status, "completed");
      const users = value.messages.filter((message) => message.role === "user");
      NodeAssert.equal(users.length, 1);
      NodeAssert.equal(users[0]!.id, "t12-dispatch-message");
      NodeAssert.equal(users[0]!.text, "T12 synthetic Android persisted task");
      NodeAssert.equal(users[0]!.runId, value.runs[0]!.id);
      return { runId: value.runs[0]!.id, userMessageCount: 1, runCount: 1 };
    };
    const completed = verifyProjection(await projection());
    const firstAccess = await accessSnapshot();
    const firstMobile = firstAccess.clientSessions.filter(
      (session) => !existingSessionIds.has(session.sessionId),
    );
    NodeAssert.equal(firstMobile.length, 1);
    checkpoint = "durable-command-receipt";
    await server.stop();
    const database = NodePath.join(state, "userdata/statev2.omdb");
    NodeAssert.ok(NodeFS.existsSync(database));
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(state, "userdata/statev2.sqlite")));
    const readReceipt = () => {
      const transactionId = "t12-dispatch-read";
      const requests = [
        { operation: "application_begin", transaction_id: transactionId, mode: "read" },
        {
          operation: "application_receipts_get",
          transaction_id: transactionId,
          command_id: "t12-dispatch-command",
        },
        {
          operation: "application_receipts_get",
          transaction_id: transactionId,
          command_id: "t12-dispatch-command:initial-message",
        },
        { operation: "application_rollback", transaction_id: transactionId },
      ];
      const output = NodeChildProcess.execFileSync(
        NodePath.join(NodePath.dirname(bundle), "native-bin/t3-code-ls-db"),
        ["read-only-local", database],
        {
          env: {},
          encoding: "utf8",
          timeout: 15_000,
          maxBuffer: 1_048_576,
          input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
        },
      );
      const responses = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      NodeAssert.equal(responses.length, 4);
      for (const response of responses) NodeAssert.equal(response.ok, true);
      const launch = responses[1].result;
      NodeAssert.equal(launch.command_id, "t12-dispatch-command");
      NodeAssert.equal(launch.aggregate_id, "t12-dispatch-thread");
      NodeAssert.equal(launch.command_type, "thread.create");
      NodeAssert.equal(launch.status, "accepted");
      NodeAssert.equal(launch.error, null);
      const response = responses[2];
      NodeAssert.equal(response.ok, true);
      NodeAssert.equal(response.result.command_id, "t12-dispatch-command:initial-message");
      NodeAssert.equal(response.result.aggregate_id, "t12-dispatch-thread");
      NodeAssert.equal(response.result.command_type, "message.dispatch");
      NodeAssert.equal(response.result.status, "accepted");
      NodeAssert.equal(response.result.error, null);
      NodeAssert.ok(
        Number.isSafeInteger(response.result.result_sequence) &&
          response.result.result_sequence > 0,
      );
      return { launch, initialMessage: response.result };
    };
    const durableReceipt = readReceipt();
    checkpoint = "server-reopen";
    server = await start("reopen", port);
    client = await authenticatePackagedServer(server, input.signal);
    NodeAssert.deepEqual(verifyProjection(await projection()), completed);
    reopening = true;
    checkpoint = "reopened-mobile-and-server-convergence";
    NodeAssert.equal(await pairing.reopen(), descriptor.environmentId);
    NodeAssert.deepEqual(verifyProjection(await projection()), completed);
    // Release the native store again to prove the exact receipt survived both reopen owners.
    const reopenedAccess = await accessSnapshot();
    await server.stop();
    NodeAssert.deepEqual(readReceipt(), durableReceipt);
    receipt.dispatch = {
      ...completed,
      commandId: "t12-dispatch-command",
      messageId: "t12-dispatch-message",
      durableReceipt,
      clientAndServerReopened: true,
      offlineAbsenceChecked: true,
    };
    checkpoint = "independent-server-auth-receipt";
    const after = reopenedAccess;
    const mobile = after.clientSessions.filter(
      (session) => session.sessionId === firstMobile[0]!.sessionId,
    );
    NodeAssert.equal(mobile.length, 1, "Reopen must retain the original paired mobile session");
    NodeAssert.notEqual(mobile[0]!.lastConnectedAt, null);
    NodeAssert.ok(
      !after.pairingLinks.some((link) => link.id === issued.id),
      "One-time pairing link must be consumed",
    );
    receipt.mobileSession = {
      sessionId: mobile[0]!.sessionId,
      method: mobile[0]!.method,
      connectedAtLeastOnce: true,
      newSessionCount: firstMobile.length,
      pairingLinkConsumed: true,
    };
    receipt.completedTransportCycles = 2;
    receipt.syntheticReplayOnly = true;
    receipt.status = "passed";
  } catch {
    receipt.status = "failed";
    throw new Error(`Installed pairing fixture failed at ${checkpoint}`);
  } finally {
    const cleanupErrors: string[] = [];
    for (const port of mappings) {
      try {
        pairing?.cleanupDevice(["reverse", "--remove", `tcp:${port}`]);
      } catch {
        cleanupErrors.push("reverse mapping");
      }
    }
    for (const socket of sockets) socket.destroy();
    control?.closeAllConnections();
    for (const listener of [control, proxy])
      if (listener?.listening) {
        try {
          await new Promise<void>((resolve, reject) =>
            listener.close((error) => (error ? reject(error) : resolve())),
          );
        } catch {
          cleanupErrors.push("listener");
        }
      }
    try {
      if (server !== undefined) await server.stop();
      stopped = true;
    } catch {
      cleanupErrors.push("server");
    }
    if (stopped) NodeFS.rmSync(scratch, { recursive: true, force: true });
    receipt.checkpoint = checkpoint;
    receipt.scratchRemoved = !NodeFS.existsSync(scratch);
    receipt.cleanupErrors = cleanupErrors;
    if (cleanupErrors.length > 0) receipt.status = "failed";
    input.record(receipt);
    NodeAssert.equal(cleanupErrors.length, 0, "Owned pairing fixture cleanup failed");
  }
}
