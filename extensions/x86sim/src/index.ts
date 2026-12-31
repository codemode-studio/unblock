import * as Source from "@unblock/extension-device/source";
import { Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import * as X86sim from "./x86sim.ts";

export default Extension.make({
  activate: Effect.gen(function* () {
    // It runs iOS on nothing else.
    if (process.platform !== "linux" || process.arch !== "x64") return;
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => X86sim.make()),
      ({ close }) => Effect.promise(close),
    );
    yield* ExtensionPoint.contribute(Source.point, {
      descriptor: { title: "x86sim", platform: "ios" },
      implementation: host,
    });
  }),
});
