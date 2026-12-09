import * as KernelClient from "@ade/client";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolvePaths, runDirectoryExists } from "./paths.ts";

export class KernelNotRunning extends Schema.TaggedError<KernelNotRunning>()(
  "KernelNotRunning",
  {},
) {
  override get message() {
    return "The kernel isn't running. Start it with `ade serve`.";
  }
}

export const kernelClient = Layer.unwrap(
  Effect.gen(function* () {
    const { runDirectory, socket } = resolvePaths();
    if (!(yield* runDirectoryExists(runDirectory))) return yield* new KernelNotRunning();
    return KernelClient.layerSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket })));
  }),
);
