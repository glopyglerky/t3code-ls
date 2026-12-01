import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { resolveDesktopCompileCacheDirectory } from "./LocalDesktopPreview.ts";

describe("desktop compile cache ownership", () => {
  it.effect.each([
    {
      metadata: { name: "t3code", version: "0.1.14-nightly.20261130.5465" },
      expected: "/private/cache/t3code/compile-cache",
    },
    {
      metadata: {
        name: "t3code-cellular-preview",
        version: "0.1.14-local-preview.20261201.5465001",
      },
      expected: "/private/cache/t3code-cellular-preview/compile-cache",
    },
    {
      metadata: { name: "t3code-cellular-preview", version: "0.0.0" },
      expected: "/private/cache/t3code-cellular-preview/compile-cache",
    },
    {
      metadata: { name: "t3code", version: "0.1.14-local-preview.20261201.5465001" },
      expected: "/private/cache/t3code-cellular-preview/compile-cache",
    },
    { metadata: {}, expected: undefined },
    { metadata: null, expected: undefined },
  ])("selects the cache from packaged identity: $metadata", ({ metadata, expected }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolveDesktopCompileCacheDirectory(metadata, "/private/cache", path.join),
        expected,
      );
    }).pipe(Effect.provide(NodePath.layerPosix)),
  );
});
