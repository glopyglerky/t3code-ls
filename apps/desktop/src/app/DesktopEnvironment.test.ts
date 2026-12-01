import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  it.effect("isolates the local preview from an inherited managed home and development URL", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        { appVersion: "0.1.14-local-preview.20261201.5465001", isPackaged: true },
        {
          T3CODE_HOME: "/Users/alice/.t3",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3tools.t3code",
          T3CODE_DESKTOP_LAUNCHER_PATH: "/Applications/T3 Code.app",
        },
      );
      assert.equal(environment.baseDir, "/Users/alice/.t3-cellular-preview");
      assert.equal(environment.stateDir, "/Users/alice/.t3-cellular-preview/userdata");
      assert.equal(
        environment.appDataDirectory,
        "/Users/alice/Library/Application Support/T3 Code Cellular Preview",
      );
      assert.equal(environment.appUserModelId, "co.glopyglerky.t3code.cellular-preview");
      assert.equal(environment.branding.baseName, "T3 Code Cellular Preview");
      assert.isFalse(environment.defaultDesktopSettings.localEnvironmentEnabled);
      assert.isFalse(environment.isDevelopment);
      assert.isTrue(Option.isNone(environment.devServerUrl));
      assert.isTrue(Option.isNone(environment.desktopLauncherPath));
    }),
  );
});
