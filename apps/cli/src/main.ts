#!/usr/bin/env node
import * as KernelClient from "@ade/client";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { resolvePaths } from "./paths.ts";
import { serve } from "./serve.ts";

const VERSION = "0.0.0";

class InputNotJson extends Schema.TaggedError<InputNotJson>()("InputNotJson", {}) {
  override get message() {
    return "--input must be JSON.";
  }
}

class KernelNotRunning extends Schema.TaggedError<KernelNotRunning>()("KernelNotRunning", {}) {
  override get message() {
    return "The kernel isn't running. Start it with `ade serve`.";
  }
}

const kernelClient = Layer.unwrap(
  Effect.sync(() =>
    KernelClient.layerSocket.pipe(
      Layer.provide(NodeSocket.layerNet({ path: resolvePaths().socket })),
    ),
  ),
);

/** A command that failed says why in one line and sets the exit code. */
const reported = <A, R>(self: Effect.Effect<A, { readonly message: string }, R>) =>
  self.pipe(
    Effect.catch((error) =>
      Console.error(error.message).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
  );

const serveCommand = Command.make("serve").pipe(
  Command.withDescription("Start the kernel on this machine."),
  Command.withHandler(() => reported(serve)),
);

const runCommand = Command.make("run", {
  id: Argument.String("command").pipe(
    Argument.withDescription("A command id, such as themes.list."),
  ),
  input: Flag.String("input").pipe(
    Flag.withDescription("The command's input as JSON."),
    Flag.withDefault("{}"),
  ),
}).pipe(
  Command.withDescription("Run a command and print its output as JSON."),
  Command.withHandler(({ id, input }) =>
    Effect.gen(function* () {
      const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
        input,
      ).pipe(Effect.mapError(() => new InputNotJson()));
      const kernel = yield* KernelClient.KernelClient;
      const output = yield* kernel["command.invoke"]({ id, input: parsed });
      yield* Console.log(JSON.stringify(output, null, 2));
    }).pipe(
      Effect.provide(kernelClient),
      Effect.catchTag("RpcClientError", () => Effect.fail(new KernelNotRunning())),
      reported,
    ),
  ),
);

const extListCommand = Command.make("list").pipe(
  Command.withDescription("List extensions and whether each one loaded."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      const extensions = yield* kernel["extension.list"]();
      for (const extension of extensions.toSorted((a, b) => a.id.localeCompare(b.id))) {
        const version = extension.version === undefined ? "" : ` ${extension.version}`;
        yield* Console.log(`${extension.id}${version}  ${extension.state}  ${extension.source}`);
        if (extension.error !== undefined) yield* Console.log(`  ${extension.error}`);
      }
    }).pipe(
      Effect.provide(kernelClient),
      Effect.catchTag("RpcClientError", () => Effect.fail(new KernelNotRunning())),
      reported,
    ),
  ),
);

const extCommand = Command.make("ext").pipe(
  Command.withDescription("Inspect extensions."),
  Command.withSubcommands([extListCommand]),
);

const cli = Command.make("ade").pipe(
  Command.withDescription("The ADE kernel and its command line."),
  Command.withSubcommands([serveCommand, runCommand, extCommand]),
);

Command.run(cli, { version: VERSION }).pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
