#!/usr/bin/env node
import * as NodeOS from "node:os";

import * as KernelClient from "@unblock/client";
import { AccessLevel } from "@unblock/contracts/caller";
import {
  DeviceName,
  DeviceState,
  ListenAddress,
  PairingCode,
  PendingRequest,
} from "@unblock/contracts/machine";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";

import * as Identity from "./identity.ts";
import { chosenMachine, kernelClient, lost } from "./kernel.ts";
import * as KnownMachines from "./knownMachines.ts";
import { mcp } from "./mcp.ts";
import { pairingCode } from "./pairingCode.ts";
import { resolvePaths } from "./paths.ts";
import { printable } from "./printable.ts";
import * as Remote from "./remote.ts";
import { serve } from "./serve.ts";

const VERSION = "0.0.0";

class InputNotJson extends Schema.TaggedError<InputNotJson>()("InputNotJson", {}) {
  override get message() {
    return "--input must be JSON.";
  }
}

class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const usage = (detail: string) => new UsageError({ detail });

/** A command that failed says why in one line and sets the exit code. */
const reported = <A, R>(self: Effect.Effect<A, { readonly message: string }, R>) =>
  self.pipe(
    Effect.catch((error) =>
      Console.error(printable(error.message)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
  );

const machineFlag = Flag.String("machine").pipe(
  Flag.withDescription(
    "A paired machine to talk to, by its alias or address, instead of this one. UNBLOCK_MACHINE sets it too.",
  ),
  Flag.optional,
);

/** Runs `self` against this machine's kernel, or the paired machine `machine` names. */
const withKernel =
  (machine: Option.Option<string>) =>
  <A, E extends { readonly _tag: string; readonly message: string }, R>(
    self: Effect.Effect<A, E, R>,
  ) => {
    const target = chosenMachine(machine);
    return self.pipe(
      Effect.provide(kernelClient(target)),
      Effect.scoped,
      Effect.catchIf(
        (error): error is Extract<E, { readonly _tag: "RpcClientError" }> =>
          error._tag === "RpcClientError",
        () => lost(target),
      ),
      Effect.catchCause((cause) =>
        Option.isSome(target) && Cause.hasInterruptsOnly(cause)
          ? lost(target)
          : Effect.failCause(cause),
      ),
      reported,
    );
  };

const invoke = <A>(id: string, input: unknown, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* KernelClient.KernelClient;
    const answer = yield* kernel["command.invoke"]({ id, input });
    return yield* Effect.orDie(Schema.decodeUnknownEffect(output)(answer));
  });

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
  machine: machineFlag,
}).pipe(
  Command.withDescription("Run a command and print its output as JSON."),
  Command.withHandler(({ id, input, machine }) =>
    Effect.gen(function* () {
      const parsed = yield* parseInput(input);
      const kernel = yield* KernelClient.KernelClient;
      const output = yield* kernel["command.invoke"]({ id, input: parsed });
      yield* Console.log(printable(JSON.stringify(output, null, 2)));
    }).pipe(withKernel(machine)),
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
  machine: machineFlag,
}).pipe(
  Command.withDescription(
    "Subscribe to a stream and print each item as one line of JSON with its sequence.",
  ),
  Command.withHandler(({ id, input, after, machine }) =>
    Effect.gen(function* () {
      const parsed = yield* parseInput(input);
      const kernel = yield* KernelClient.KernelClient;
      yield* kernel["stream.subscribe"]({
        id,
        input: parsed,
        ...(Option.isSome(after) ? { after: after.value } : {}),
      }).pipe(Stream.runForEach((item) => Console.log(printable(JSON.stringify(item)))));
    }).pipe(withKernel(machine)),
  ),
);

const extListCommand = Command.make("list", { machine: machineFlag }).pipe(
  Command.withDescription("List extensions and whether each one loaded."),
  Command.withHandler(({ machine }) =>
    Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      const extensions = yield* kernel["extension.list"]();
      for (const extension of extensions.toSorted((a, b) => a.id.localeCompare(b.id))) {
        const version = extension.version === undefined ? "" : ` ${extension.version}`;
        yield* Console.log(
          printable(`${extension.id}${version}  ${extension.state}  ${extension.source}`),
        );
        if (extension.error !== undefined) yield* Console.log(`  ${printable(extension.error)}`);
      }
    }).pipe(withKernel(machine)),
  ),
);

const mcpCommand = Command.make("mcp", {
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription("The access level every tool call is made with."),
    Flag.withDefault("read-only"),
  ),
  machine: machineFlag,
}).pipe(
  Command.withDescription("Serve the kernel's commands to an agent as MCP tools over stdio."),
  Command.withHandler(({ level, machine }) =>
    mcp(level).pipe(withKernel(machine), Effect.provideService(Logger.LogToStderr, true)),
  ),
);

const extCommand = Command.make("ext").pipe(
  Command.withDescription("Inspect extensions."),
  Command.withSubcommands([extListCommand]),
);

const timeOf = (epochMs: number) => new Date(epochMs).toTimeString().slice(0, 8);

const Pairing = Schema.Struct({
  code: PairingCode,
  level: AccessLevel,
  expiresAt: Schema.Number,
  url: Schema.optional(Schema.String),
});

const Listening = Schema.Struct({ value: ListenAddress });

const pairCommand = Command.make("pair", {
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription("The most the device may do."),
    Flag.withDefault("read-only"),
  ),
  forDevice: Flag.String("for").pipe(
    Flag.withDescription("Only the device with this key may use the code."),
    Flag.optional,
  ),
  machine: machineFlag,
}).pipe(
  Command.withDescription("Make a code that pairs one device with this machine."),
  Command.withHandler(({ level, forDevice, machine }) =>
    Effect.gen(function* () {
      const pairing = yield* invoke(
        "machines.pair",
        { level, ...(Option.isSome(forDevice) ? { forDevice: forDevice.value } : {}) },
        Pairing,
      );
      yield* Console.log(pairing.code);
      yield* Console.log(
        `Pairs one device at ${pairing.level} until ${timeOf(pairing.expiresAt)}.`,
      );
      if (pairing.url === undefined) {
        return yield* Console.error(
          "This machine isn't listening for devices. Turn it on in the machines.listen setting.",
        );
      }
      const listening = new URL(pairing.url);
      yield* Console.log(
        listening.hostname === "0.0.0.0" || listening.hostname === "[::]"
          ? `On the device: un connect <this machine's address>:${listening.port}`
          : `On the device: un connect ${printable(pairing.url)}`,
      );
      const setting = yield* Effect.option(
        invoke("settings.get", { id: "machines.listen" }, Listening),
      );
      if (Option.isSome(setting) && setting.value.value.port === 0) {
        yield* Console.error(
          "The kernel chose this port when it started, so the address changes when it restarts. Set a port in the machines.listen setting to keep it.",
        );
      }
    }).pipe(withKernel(machine)),
  ),
);

const Waiting = Schema.Struct({ requests: Schema.Array(PendingRequest) });

const approveCommand = Command.make("approve", {
  request: Argument.String("request").pipe(
    Argument.withDescription("The request to answer. Without it, list the waiting ones."),
    Argument.optional,
  ),
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription("The most the device may do."),
    Flag.optional,
  ),
  deny: Flag.Boolean("deny").pipe(
    Flag.withDescription("Refuse the request."),
    Flag.withDefault(false),
  ),
  machine: machineFlag,
}).pipe(
  Command.withDescription(
    "List the devices waiting for approval, or approve or deny one. Approve only when the device shows the same phrase.",
  ),
  Command.withHandler(({ request, level, deny, machine }) =>
    Effect.gen(function* () {
      if (Option.isNone(request)) {
        const { requests } = yield* invoke("machines.devices", {}, Waiting);
        if (requests.length === 0) yield* Console.error("No device is waiting for approval.");
        for (const waiting of requests) {
          yield* Console.log(
            printable(
              `${waiting.id}  ${waiting.name}  ${waiting.phrase ?? "-"}  ${waiting.device}  ${waiting.route}  until ${timeOf(waiting.expiresAt)}`,
            ),
          );
        }
        return;
      }
      if (deny) {
        yield* invoke("machines.deny", { request: request.value }, Schema.Unknown);
        return yield* Console.log("Denied.");
      }
      if (Option.isNone(level)) {
        return yield* usage("Say the level to approve at with --level, or refuse with --deny.");
      }
      const device = yield* invoke(
        "machines.approve",
        { request: request.value, level: level.value },
        DeviceState,
      );
      yield* Console.log(printable(`Approved ${device.name} at ${device.level}.`));
    }).pipe(withKernel(machine)),
  ),
);

const Status = Schema.Struct({ name: Schema.String });

const aliasFrom = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63) || "machine";

const connectCommand = Command.make("connect", {
  address: Argument.String("address").pipe(
    Argument.withDescription("The machine's address: host:port or ws://host:port/ws."),
  ),
  request: Flag.Boolean("request").pipe(
    Flag.withDescription("Ask the machine's owner to approve this device."),
    Flag.withDefault(false),
  ),
  alias: Flag.String("as").pipe(
    Flag.withDescription("What to call the machine here. Its own name by default."),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("What the machine calls this device. Its host name by default."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Pair this device with another machine, with a code from `un pair` there (asked for, piped in, or in UNBLOCK_PAIRING_CODE) or by asking its owner.",
  ),
  Command.withHandler(({ address, request, alias, name }) =>
    Effect.gen(function* () {
      const url = yield* KnownMachines.urlOf(address);
      const device = yield* Schema.decodeUnknownEffect(DeviceName)(
        Option.getOrElse(name, () => NodeOS.hostname()),
      ).pipe(
        Effect.mapError(() =>
          usage("--name must be 1 to 64 characters, with no control or invisible characters."),
        ),
      );
      const chosenAlias = yield* Option.match(alias, {
        onNone: () => Effect.succeed(undefined),
        onSome: (given) =>
          Schema.decodeUnknownEffect(KnownMachines.Alias)(given).pipe(
            Effect.mapError(() =>
              usage("--as must be lowercase letters, digits and dashes, such as monodrive."),
            ),
          ),
      });
      const paths = resolvePaths();
      const key = yield* Identity.load(paths.clientKey);
      const connected = request
        ? yield* Remote.connect({
            url,
            key,
            pin: { _tag: "Phrase" },
            open: { _tag: "Request", name: device },
            waiting: (phrase) =>
              Console.error(
                `Compare this phrase on the machine: ${phrase}\nWaiting for its owner to approve this device.`,
              ),
          })
        : yield* pairingCode.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PairingCode)),
            Effect.mapError((error) =>
              error._tag === "CodeNotGiven"
                ? error
                : usage("That isn't a pairing code. Copy it whole from `un pair` on the machine."),
            ),
            Effect.flatMap((valid) =>
              Remote.connect({
                url,
                key,
                pin: { _tag: "Code", fingerprint: valid.split("-")[1] ?? "" },
                open: { _tag: "Redeem", code: valid, name: device },
              }),
            ),
          );
      const status = yield* invoke("machines.status", {}, Status).pipe(
        Effect.provide(Layer.succeedContext(connected.client)),
        Effect.option,
      );
      const machineName = Option.match(status, {
        onNone: () => new URL(url).hostname,
        onSome: (answer) => answer.name,
      });
      const saved =
        chosenAlias ??
        (yield* KnownMachines.aliasOf(paths.knownMachines, connected.kernel)) ??
        aliasFrom(machineName);
      const replaced = yield* KnownMachines.save(paths.knownMachines, {
        alias: saved,
        id: connected.kernel,
        url,
        level: connected.accepted.level,
        pairedAt: Date.now(),
      });
      yield* Console.log(
        `Paired with ${printable(machineName)} as ${saved}, at ${connected.accepted.level}. Use it with --machine ${saved}.`,
      );
      for (const old of replaced) {
        yield* Console.log(`It replaces ${old}, saved here for the same machine or address.`);
      }
    }).pipe(Effect.scoped, reported),
  ),
);

const cli = Command.make("un").pipe(
  Command.withDescription("The Unblock kernel and its command line."),
  Command.withSubcommands([
    serveCommand,
    runCommand,
    watchCommand,
    mcpCommand,
    extCommand,
    pairCommand,
    approveCommand,
    connectCommand,
  ]),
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
