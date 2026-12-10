#!/usr/bin/env node
import * as KernelClient from "@ade/client";
import { AccessLevel } from "@ade/contracts/caller";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";

import { KernelNotRunning, kernelClient } from "./kernel.ts";
import { mcp } from "./mcp.ts";
import { serve } from "./serve.ts";

const VERSION = "0.0.0";

class InputNotJson extends Schema.TaggedError<InputNotJson>()("InputNotJson", {}) {
  override get message() {
    return "--input must be JSON.";
  }
}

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

const parseInput = (input: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(input).pipe(
    Effect.mapError(() => new InputNotJson()),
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
      const parsed = yield* parseInput(input);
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

const watchCommand = Command.make("watch", {
  id: Argument.String("stream").pipe(
    Argument.withDescription("A stream id, such as settings.changes."),
  ),
  input: Flag.String("input").pipe(
    Flag.withDescription("The stream's input as JSON."),
    Flag.withDefault("{}"),
  ),
  after: Flag.Int("after").pipe(
    Flag.withDescription("Resume after this sequence, the last one you applied."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Subscribe to a stream and print each item as one line of JSON with its sequence.",
  ),
  Command.withHandler(({ id, input, after }) =>
    Effect.gen(function* () {
      const parsed = yield* parseInput(input);
      const kernel = yield* KernelClient.KernelClient;
      yield* kernel["stream.subscribe"]({
        id,
        input: parsed,
        ...(Option.isSome(after) ? { after: after.value } : {}),
      }).pipe(Stream.runForEach((item) => Console.log(JSON.stringify(item))));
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

const mcpCommand = Command.make("mcp", {
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription("The access level every tool call is made with."),
    Flag.withDefault("read-only"),
  ),
}).pipe(
  Command.withDescription("Serve the kernel's commands to an agent as MCP tools over stdio."),
  Command.withHandler(({ level }) =>
    mcp(level).pipe(
      Effect.provide(kernelClient),
      Effect.catchTag("RpcClientError", () => Effect.fail(new KernelNotRunning())),
      reported,
      Effect.provideService(Logger.LogToStderr, true),
    ),
  ),
);

const extCommand = Command.make("ext").pipe(
  Command.withDescription("Inspect extensions."),
  Command.withSubcommands([extListCommand]),
);

const cli = Command.make("ade").pipe(
  Command.withDescription("The ADE kernel and its command line."),
  Command.withSubcommands([serveCommand, runCommand, watchCommand, mcpCommand, extCommand]),
);

Command.run(cli, { version: VERSION }).pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
      ? Effect.void
      : Effect.logError(cause).pipe(Effect.provideService(Logger.LogToStderr, true)),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
