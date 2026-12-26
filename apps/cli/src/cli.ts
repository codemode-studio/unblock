#!/usr/bin/env node
import * as NodeOS from "node:os";

import * as KernelClient from "@unblock/client";
import { AccessLevel } from "@unblock/contracts/caller";
import { LinkName, LinkState } from "@unblock/contracts/link";
import {
  DeviceKind,
  DeviceName,
  deviceNameFrom,
  DeviceState,
  InviteCode,
  isPairingLink,
  type KeyId,
  LinkCode,
  ListenAddress,
  LOCAL_NETWORK,
  NearbyMachine,
  type Open,
  PairingCode,
  PendingRequest,
  RouteAddress,
  RouteState,
  readPairingLink,
  readShortCode,
  ShortCode,
  spacedShortCode,
} from "@unblock/contracts/machine";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, CliOutput, Command, Flag } from "effect/cli";

import { DEFAULT_SPACE, InvalidSpaceId, isSpaceId } from "./home.ts";
import * as Identity from "./identity.ts";
import { chosenMachine, following, kernelClient, lost } from "./kernel.ts";
import * as KnownMachines from "./known-machines.ts";
import * as Lifecycle from "./lifecycle.ts";
import { chosenLevel, LEVELS } from "./log-file.ts";
import { givenCode, pairingLinkText, typedCode } from "./pairing-code.ts";
import { resolvePaths } from "./paths.ts";
import { oneLine, printable } from "./printable.ts";
import type { Declined, Turn } from "./remote.ts";
import { VERSION } from "./version.ts";

/** How long a pipe on stdin gets to give a code once the machine proved a key this home paired with. */
const KNOWN_CODE_WAIT = "1 second";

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

const spaceFlag = Flag.String("space").pipe(
  Flag.withDescription(
    "The space on this machine to serve or talk to. UNBLOCK_SPACE sets it too; defaults to default.",
  ),
  Flag.optional,
);

/** Runs `self` against the kernel `target` names, or this machine's. */
const onKernel =
  (target: Option.Option<string>, space?: string) =>
  <A, E extends { readonly _tag: string; readonly message: string }, R>(
    self: Effect.Effect<A, E, R>,
  ) =>
    self.pipe(
      Effect.provide(kernelClient(target, space)),
      Effect.scoped,
      Effect.catchIf(
        (error): error is Extract<E, { readonly _tag: "RpcClientError" }> =>
          error._tag === "RpcClientError",
        () => lost(target, space),
      ),
      Effect.catchCause((cause) =>
        Option.isSome(target) && Cause.hasInterruptsOnly(cause)
          ? lost(target, space)
          : Effect.failCause(cause),
      ),
    );

/** Runs `self` against this machine's kernel, or the paired machine `machine` names. */
const withKernel =
  (machine: Option.Option<string>, space?: Option.Option<string>) =>
  <A, E extends { readonly _tag: string; readonly message: string }, R>(
    self: Effect.Effect<A, E, R>,
  ) =>
    self.pipe(
      onKernel(
        chosenMachine(machine),
        space === undefined ? undefined : Option.getOrUndefined(space),
      ),
      reported,
    );

const invoke = <A>(id: string, input: unknown, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* KernelClient.KernelClient;
    const answer = yield* kernel["command.invoke"]({ id, input });
    return yield* Effect.orDie(Schema.decodeUnknownEffect(output)(answer));
  });

const serveCommand = Command.make("serve", {
  ensure: Flag.Boolean("ensure").pipe(
    Flag.withDescription(
      "Reuse the local kernel or start it in the background. Print its home, space and socket as JSON.",
    ),
    Flag.withDefault(false),
  ),
  detach: Flag.Boolean("detach").pipe(
    Flag.withDescription(
      "Run the kernel in the background, logging to the home's logs/kernel.log, and return once it has started, printing its pid, home, space, socket and log as JSON.",
    ),
    Flag.withDefault(false),
  ),
  level: Flag.Literals("log-level", LEVELS).pipe(
    Flag.withDescription(
      "The least severe log entries to keep. It wins over UNBLOCK_LOG_LEVEL; info by default.",
    ),
    Flag.optional,
  ),
  space: spaceFlag,
}).pipe(
  Command.withDescription("Start the kernel on this machine."),
  Command.withHandler(({ detach, ensure, level, space }) =>
    Effect.gen(function* () {
      const chosen = yield* chosenLevel(Option.getOrUndefined(level));
      const spaceId = Option.getOrUndefined(space);
      if (ensure) {
        if (detach) return yield* usage("Choose either --ensure or --detach.");
        if (
          process.env.UNBLOCK_THREAD_CREDENTIAL ||
          process.env.UNBLOCK_THREAD_SOCKET ||
          process.env.UNBLOCK_THREAD_HOME ||
          process.env.UNBLOCK_MACHINE
        )
          return yield* usage("Open Unblock outside a thread or remote shell.");
        return yield* Lifecycle.ensure({ level: chosen, version: VERSION, space: spaceId });
      }
      if (detach) {
        return yield* Lifecycle.detach({ level: chosen, version: VERSION, space: spaceId });
      }
      const { serve } = yield* Effect.promise(() => import("./serve.ts"));
      return yield* serve({ level: chosen, version: VERSION, space: spaceId });
    }).pipe(reported),
  ),
);

const stopCommand = Command.make("stop", {
  space: spaceFlag,
}).pipe(
  Command.withDescription(
    "Stop this machine's kernel in order, unloading its extensions, and return once it is gone. Says so when none is running.",
  ),
  Command.withHandler(({ space }) => reported(Lifecycle.stop(Option.getOrUndefined(space)))),
);

const backupCommand = (action: "backup" | "restore") =>
  Command.make(action, { directory: Argument.String("directory"), space: spaceFlag }).pipe(
    Command.withDescription(
      action === "backup"
        ? "Back up a stopped local space, including its secrets, to a new private directory. Home-wide settings and secrets are excluded."
        : "Restore a trusted backup into an absent space directory. Home-wide settings and secrets stay unchanged.",
    ),
    Command.withHandler(({ directory, space }) =>
      reported(
        Effect.gen(function* () {
          const backup = yield* Effect.promise(() => import("./backup.ts"));
          yield* backup.run(action, directory, Option.getOrUndefined(space));
        }),
      ),
    ),
  );

const statusCommand = Command.make("status", {
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print one JSON object instead of a line."),
    Flag.withDefault(false),
  ),
  space: spaceFlag,
}).pipe(
  Command.withDescription(
    `Whether this machine's kernel runs, its pid, uptime, extensions, listeners, devices and runs in progress. Exits ${Lifecycle.NOT_RUNNING} when no kernel runs.`,
  ),
  Command.withHandler(({ json, space }) =>
    reported(Lifecycle.status(json, Option.getOrUndefined(space))),
  ),
);

const logsCommand = Command.make("logs", {
  lines: Flag.Int("lines").pipe(
    Flag.withDescription("How many of the last lines to print."),
    Flag.withDefault(50),
  ),
  follow: Flag.Boolean("follow").pipe(
    Flag.withDescription("Keep printing new lines until Ctrl-C."),
    Flag.withDefault(false),
  ),
  level: Flag.Literals("level", LEVELS).pipe(
    Flag.withDescription("Only lines at this level or more severe."),
    Flag.withDefault("debug"),
  ),
  space: spaceFlag,
}).pipe(
  Command.withDescription(
    "Print the log of this machine's kernel, started with `un serve --detach`.",
  ),
  Command.withHandler(({ lines, follow, level, space }) =>
    reported(Lifecycle.logs({ lines, follow, level, space: Option.getOrUndefined(space) })),
  ),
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
  space: spaceFlag,
}).pipe(
  Command.withDescription("Run a command and print its output as JSON."),
  Command.withHandler(({ id, input, machine, space }) =>
    Effect.gen(function* () {
      const parsed = yield* parseInput(input);
      const kernel = yield* KernelClient.KernelClient;
      const output = yield* kernel["command.invoke"]({ id, input: parsed });
      yield* Console.log(printable(JSON.stringify(output, null, 2)));
    }).pipe(withKernel(machine, space)),
  ),
);

const watchCommand = Command.make("watch", {
  id: Argument.String("stream").pipe(
    Argument.withDescription(
      "A stream id, such as settings.changes. Without one, lists the streams you may watch.",
    ),
    Argument.optional,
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
  space: spaceFlag,
}).pipe(
  Command.withDescription(
    "Subscribe to a stream and print each item as one line of JSON with its sequence.",
  ),
  Command.withHandler(({ id, input, after, machine, space }) => {
    if (Option.isNone(id)) {
      return Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        const streams = yield* kernel["stream.list"]();
        for (const stream of streams.toSorted((a, b) => a.id.localeCompare(b.id))) {
          yield* Console.log(oneLine(`${stream.id}  ${stream.title}`));
        }
      }).pipe(withKernel(machine, space));
    }
    let printed = Option.getOrUndefined(after);
    const items = Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      const parsed = yield* parseInput(input);
      yield* kernel["stream.subscribe"]({
        id: id.value,
        input: parsed,
        ...(printed === undefined ? {} : { after: printed }),
      }).pipe(
        Stream.runForEach((item) =>
          Effect.andThen(
            Console.log(printable(JSON.stringify(item))),
            Effect.sync(() => {
              printed = item.sequence;
            }),
          ),
        ),
      );
    });
    const target = chosenMachine(machine);
    return Option.isNone(target)
      ? items.pipe(withKernel(machine, space))
      : following(target.value, Option.getOrUndefined(space), items).pipe(reported);
  }),
);

const extListCommand = Command.make("list", { machine: machineFlag, space: spaceFlag }).pipe(
  Command.withDescription("List extensions and whether each one loaded."),
  Command.withHandler(({ machine, space }) =>
    Effect.gen(function* () {
      const kernel = yield* KernelClient.KernelClient;
      const [hello, extensions] = yield* Effect.all(
        [KernelClient.hello(), kernel["extension.list"]()],
        { concurrency: "unbounded" },
      );
      if (hello.starting !== undefined) {
        yield* Console.log(
          `starting, ${hello.starting.loaded} of ${hello.starting.extensions} extensions loaded`,
        );
      }
      for (const extension of extensions.toSorted((a, b) => a.id.localeCompare(b.id))) {
        const version = extension.version === undefined ? "" : ` ${extension.version}`;
        yield* Console.log(
          oneLine(`${extension.id}${version}  ${extension.state}  ${extension.source}`),
        );
        if (extension.error !== undefined) yield* Console.log(`  ${printable(extension.error)}`);
      }
    }).pipe(withKernel(machine, space)),
  ),
);

const mcpCommand = Command.make("mcp", {
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription("The access level every tool call is made with."),
    Flag.withDefault("read-only"),
  ),
  tools: Flag.Literals("tools", ["all", "search"]).pipe(
    Flag.withDescription(
      "List every tool, or only a few and searchTools and callTool to find and run the rest.",
    ),
    Flag.withDefault("all"),
  ),
  machine: machineFlag,
  space: spaceFlag,
}).pipe(
  Command.withDescription("Serve the kernel's commands to an agent as MCP tools over stdio."),
  Command.withHandler(({ level, tools, machine, space }) =>
    Effect.promise(() => import("./mcp.ts")).pipe(
      Effect.flatMap(({ mcp }) => mcp(level, tools === "search")),
      withKernel(machine, space),
      Effect.provideService(Logger.LogToStderr, true),
    ),
  ),
);

const acpMcp = (command: "acp-mcp-bridge" | "acp-mcp-call", args: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const { runAcpMcpCliFastPath } = await import("@unblock/orchestration/mcp/AcpMcpStdioBridge");
    await runAcpMcpCliFastPath(command, args);
  });

/** The credential stays in the environment, never on the command line. */
const acpMcpBridgeCommand = Command.make("acp-mcp-bridge").pipe(
  Command.withDescription("Bridge a thread's MCP endpoint to stdio for an ACP agent."),
  Command.unlisted,
  Command.withHandler(() => acpMcp("acp-mcp-bridge", [])),
);

const acpMcpCallCommand = Command.make("acp-mcp-call", {
  tool: Argument.String("tool"),
  argumentsJson: Argument.String("arguments-json"),
}).pipe(
  Command.withDescription("Call one of a thread's MCP tools from an ACP agent's terminal."),
  Command.unlisted,
  Command.withHandler(({ tool, argumentsJson }) => acpMcp("acp-mcp-call", [tool, argumentsJson])),
);

const extCommand = Command.make("ext").pipe(
  Command.withDescription("Inspect extensions."),
  Command.withSubcommands([extListCommand]),
);

const timeOf = (epochMs: number) => new Date(epochMs).toTimeString().slice(0, 8);

const Pairing = Schema.Struct({
  code: Schema.Union([PairingCode, LinkCode, InviteCode]),
  level: AccessLevel,
  expiresAt: Schema.Number,
  kinds: Schema.optional(Schema.Array(DeviceKind)),
  url: Schema.optional(Schema.String),
  addresses: Schema.optional(Schema.Array(RouteAddress)),
  link: Schema.optional(Schema.String),
  shortCode: Schema.optional(ShortCode),
});
const ConnectCode = Schema.Union([PairingCode, InviteCode]);
const LinkableCode = Schema.Union([InviteCode, LinkCode, ShortCode]);

const isLoopback = (url: string) => {
  const host = URL.canParse(url) ? new URL(url).hostname.replace(/^\[(.*)\]$/, "$1") : "";
  return host === "localhost" || host === "::1" || host.startsWith("127.");
};

const Listening = Schema.Struct({ value: ListenAddress });

/** Where a command takes a pairing link on stdin or at its prompt, in place of an address. */
const FROM_LINK = "-";

/** `text` as an address, refused when it is a pairing link: its code would show in the process list. */
const addressOf = (text: string) =>
  isPairingLink(text)
    ? Effect.fail(
        usage(
          "A pairing link holds a one-use code, and other programs can read a command line. Put - in its place, and paste the link when asked or pipe it in.",
        ),
      )
    : Effect.succeed(text);

/** The pairing link a person gives for `-`. */
const givenLink = Effect.flatMap(pairingLinkText, (text) => {
  const read = readPairingLink(text);
  return read === undefined
    ? Effect.fail(
        usage(
          "That isn't a whole pairing link. Copy it again from Share or `un pair` on the machine.",
        ),
      )
    : Effect.succeed(read);
});

/** Where the other side should dial this machine, or undefined when it isn't listening. */
const reachableAt = (pairing: typeof Pairing.Type) => {
  const addresses = pairing.addresses ?? [];
  const best =
    addresses.find((address) => address.route !== "direct" && !isLoopback(address.url)) ??
    addresses.find((address) => !isLoopback(address.url)) ??
    addresses[0];
  if (best !== undefined && (best.route !== "direct" || !isLoopback(best.url))) {
    return { at: oneLine(best.url), direct: best.route === "direct" };
  }
  if (pairing.url === undefined) return undefined;
  const listening = new URL(pairing.url);
  return {
    at:
      listening.hostname === "0.0.0.0" || listening.hostname === "[::]"
        ? `<this machine's address>:${listening.port}`
        : oneLine(pairing.url),
    direct: true,
  };
};

const pairCommand = Command.make("pair", {
  level: Flag.Literals("level", AccessLevel.literals).pipe(
    Flag.withDescription(
      "Access level for the invited device or machine (read-only device code by default).",
    ),
    Flag.optional,
  ),
  link: Flag.Boolean("link").pipe(
    Flag.withDescription("Restrict the code to a machine link. Requires --level."),
    Flag.withDefault(false),
  ),
  forDevice: Flag.String("for").pipe(
    Flag.withDescription("Only the device with this key may use the code."),
    Flag.optional,
  ),
  machine: machineFlag,
}).pipe(
  Command.withDescription(
    "Make a one-use code that pairs a device or links another machine at --level, or a read-only device code by default.",
  ),
  Command.withHandler(({ level, link, forDevice, machine }) =>
    Effect.gen(function* () {
      if (link && Option.isNone(level)) {
        return yield* usage(
          "Say what the other machine's agents may do here with --level, such as un pair --link --level auto-accept-edits.",
        );
      }
      const pairing = yield* invoke(
        "machines.pair",
        {
          ...(Option.isSome(level) ? { level: level.value } : {}),
          ...(link ? { kind: "link" } : {}),
          ...(Option.isSome(forDevice) ? { forDevice: forDevice.value } : {}),
        },
        Pairing,
      );
      const shared = Schema.is(InviteCode)(pairing.code);
      const linkOnly = Schema.is(LinkCode)(pairing.code);
      yield* Console.log(pairing.code);
      if (shared) {
        yield* Console.log(
          `Pairs one client or machine at ${pairing.level} until ${timeOf(pairing.expiresAt)}.`,
        );
      } else if (!linkOnly) {
        yield* Console.log(
          `Pairs one device at ${pairing.level} until ${timeOf(pairing.expiresAt)}.`,
        );
      }
      const reached = reachableAt(pairing);
      if (reached === undefined) {
        return yield* Console.error(
          "This machine isn't listening for devices. Turn it on in the machines.listen setting.",
        );
      }
      if (linkOnly) {
        yield* Console.log(`On the other machine: un link ${reached.at}`);
        yield* Console.log(
          pairing.level === "full-access"
            ? "Its agents will run commands here at up to full-access, in any folder."
            : `Its agents will run commands here at up to ${pairing.level}, on threads it starts in folders listed in threads.linkFolders.`,
        );
        yield* Console.log(
          pairing.level === "full-access"
            ? "At full-access those agents run shell commands here without asking, and a shell reaches Unblock and its home folder as you:\nlink at full-access only a machine you trust as you trust this one."
            : "Below full access, a person here approves each shell command those agents run.",
        );
      } else if (shared) {
        yield* Console.log(`On a device: un connect ${reached.at}`);
        yield* Console.log(`On another machine: un link ${reached.at}`);
        if (pairing.level === "full-access") {
          yield* Console.log(
            "Full access lets agents on the linked machine run shell commands here without approval.",
          );
        }
      } else {
        yield* Console.log(`On the device: un connect ${reached.at}`);
      }
      if (pairing.link !== undefined) {
        const paste = [
          ...(linkOnly ? [] : ["`un connect -`"]),
          ...(linkOnly || shared ? ["`un link -`"] : []),
        ].join(" or ");
        yield* Console.log(`Or run ${paste} there and paste this link:\n${oneLine(pairing.link)}`);
        const reachable = pairing.addresses?.some(({ url }) => !isLoopback(url)) === true;
        if (pairing.shortCode !== undefined && reachable) {
          yield* Console.log(
            `On the same Wi-Fi, cable or tailnet, type this code there instead: ${spacedShortCode(pairing.shortCode)}`,
          );
        }
      }
      if (!reached.direct) return;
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
const Routes = Schema.Struct({ routes: Schema.optional(Schema.Array(RouteState)) });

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
        if (requests.length === 0)
          return yield* Console.error("No device is waiting for approval.");
        const { routes = [] } = yield* invoke("machines.status", {}, Routes);
        for (const waiting of requests) {
          const from = waiting.address === undefined ? "" : ` from ${waiting.address}`;
          yield* Console.log(
            oneLine(
              `${waiting.id}  ${JSON.stringify(waiting.name)}  phrase ${waiting.phrase ?? "-"}  via ${waiting.route}${from}  until ${timeOf(waiting.expiresAt)}  ${waiting.device}`,
            ),
          );
          if (waiting.hint !== undefined) {
            const title =
              routes.find((route) => route.id === waiting.route)?.title ?? waiting.route;
            yield* Console.log(
              oneLine(
                `    ${title} says: ${waiting.hint.replace(/\s+/g, " ")} (a hint, not proof; compare the phrase)`,
              ),
            );
          }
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
      yield* Console.log(oneLine(`Approved ${device.name} at ${device.level}.`));
    }).pipe(withKernel(machine)),
  ),
);

const Status = Schema.Struct({
  name: Schema.String,
  addresses: Schema.optional(Schema.Array(RouteAddress)),
});

const aliasFrom = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63) || "machine";

/** The port a machine is reached on by default, the one routes listen on unless told otherwise. */
const DEFAULT_PORT = 7300;

const Nearby = Schema.Struct({
  routes: Schema.Array(RouteState),
  machines: Schema.Array(NearbyMachine),
  leftOut: Schema.optional(
    Schema.Array(Schema.Struct({ route: Schema.String, count: Schema.Int })),
  ),
});

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  const [amount, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 48 * 60
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / (24 * 60)), "day"];
  return amount < 1 ? "just now" : `${amount} ${unit}${amount === 1 ? "" : "s"} ago`;
};

const portOf = (machine: NearbyMachine) => {
  const url = machine.addresses.find((address) => address.startsWith("ws://"));
  return url !== undefined && URL.canParse(url) ? new URL(url).port || "80" : "?";
};

const stateOf = (machine: NearbyMachine) => {
  switch (machine.answers) {
    case "unblock":
      return "runs Unblock";
    case "none":
      return `no Unblock on port ${portOf(machine)}`;
    case "other":
      return `something else on port ${portOf(machine)}`;
    case "no-answer":
      return `no answer on port ${portOf(machine)}`;
    case "offline":
      return machine.lastSeen === undefined ? "offline" : `offline (seen ${ago(machine.lastSeen)})`;
    case "not-probed":
      return "not checked";
  }
};

/** Why `un connect <name>` sends nothing to `machine`. */
const notAnswering = (machine: NearbyMachine, route: RouteState | undefined) => {
  const name = oneLine(machine.name);
  const title = oneLine(route?.title ?? machine.route);
  const port = portOf(machine);
  switch (machine.answers) {
    case "offline":
      return `${name} is offline in ${title}${machine.lastSeen === undefined ? "" : ` (last seen ${ago(machine.lastSeen)})`}. Wake it or start ${title} there.`;
    case "none":
      return `${name} is on ${title} but nothing listens on port ${port}. Start Unblock there${route?.setting === undefined ? "" : ` and turn on ${route.setting}`}.`;
    case "no-answer":
      return `${name} didn't answer on port ${port} within 2 seconds. Unblock may not listen there, or ${title}'s access rules block the port.`;
    case "other":
      return `Something other than Unblock answers on ${name}:${port}. Nothing was sent to it. If Unblock uses another port there, run \`un connect ${name}:<port>\`.`;
    default:
      return `${name} has no address Unblock can check. Give one: \`un connect host:port\`.`;
  }
};

const NO_ROUTE =
  "No route can look for machines here. Turn on the tailscale extension, or give an address: `un connect host:port`.";

const padded = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const widths = rows.reduce<Array<number>>(
    (most, row) => row.map((cell, index) => Math.max(most[index] ?? 0, cell.length)),
    [],
  );
  return rows.map((row) =>
    `  ${row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join("  ")}`.trimEnd(),
  );
};

/** What to run to reach `machine`: one on the local network has no name that is its own. */
const nextFor = (machine: NearbyMachine) => {
  if (machine.answers !== "unblock") return "";
  if (machine.route !== LOCAL_NETWORK) return `un connect ${machine.name} --request`;
  return `un connect ${new URL(machine.addresses[0] ?? "").host}`;
};

/** Lists the machines this machine's routes see, each with what to run next. */
const listNearby = Effect.gen(function* () {
  const {
    routes,
    machines,
    leftOut = [],
  } = yield* invoke("machines.nearby", {}, Nearby).pipe(onKernel(Option.none()));
  if (routes.length === 0) return yield* usage(NO_ROUTE);
  for (const route of routes) {
    const searchedUnasked = route.id === LOCAL_NETWORK && machines.length > 0;
    if (route.status._tag === "Unavailable" && !searchedUnasked) {
      yield* Console.error(printable(`${route.title}: ${route.status.message}`));
    }
    const seen = machines.filter((machine) => machine.route === route.id);
    if (seen.length === 0) continue;
    yield* Console.log(oneLine(`Machines on ${route.title}:`));
    for (const line of padded(
      seen.map((machine) => [machine.name, stateOf(machine), nextFor(machine)]),
    )) {
      yield* Console.log(oneLine(line));
    }
    const more = leftOut.find((left) => left.route === route.id)?.count;
    if (more !== undefined) yield* Console.log(`  and ${more} more, not listed`);
  }
  if (machines.length > 0) return;
  if (routes.every((route) => route.status._tag === "Unavailable")) {
    return yield* Effect.sync(() => {
      process.exitCode = 1;
    });
  }
  yield* Console.error(
    oneLine(`No machines on ${routes.map((route) => route.title).join(" or ")}.`),
  );
});

const typed = (url: string) => ({ urls: [url], route: "given" });

/**
 * Where to dial `target`: its URL when it has a port, or the addresses of the
 * one machine of that name a route sees, when it answers as Unblock. Several
 * of that name are listed and refused; one that doesn't answer gets nothing
 * sent. A name no route knows, or any name while no kernel runs here, is
 * tried on the default port.
 */
const urlsFor = (target: string) =>
  Effect.gen(function* () {
    if (target.includes(":") || target.includes("/")) {
      return typed(yield* KnownMachines.urlOf(target));
    }
    const found = yield* invoke("machines.nearby", { name: target }, Nearby).pipe(
      onKernel(Option.none()),
      Effect.option,
    );
    const { routes, machines } = Option.getOrElse(found, () => ({ routes: [], machines: [] }));
    const [machine, ...more] = machines;
    if (machine === undefined) {
      return typed(yield* KnownMachines.urlOf(`${target}:${DEFAULT_PORT}`));
    }
    const routeOf = (each: NearbyMachine) => routes.find((route) => route.id === each.route);
    if (more.length > 0) {
      return yield* usage(
        [
          `Several machines are called ${target}:`,
          ...machines.map(
            (each) =>
              `  ${oneLine(`${each.route === LOCAL_NETWORK ? new URL(each.addresses[0] ?? "").host : (each.dnsName ?? each.name)}  ${routeOf(each)?.title ?? each.route}  ${stateOf(each)}`)}`,
          ),
          "Give its full name or an address: `un connect <full name>` or `un connect host:port`.",
        ].join("\n"),
      );
    }
    if (machine.answers !== "unblock") return yield* usage(notAnswering(machine, routeOf(machine)));
    return {
      urls: machine.addresses.filter((address) => address.startsWith("ws://")),
      route: machine.route,
    };
  });

const waiting = (phrase: string) =>
  Console.error(
    `Compare this phrase on the machine: ${phrase}\nWaiting for its owner to approve this device.`,
  );

const connectCommand = Command.make("connect", {
  address: Argument.String("address").pipe(
    Argument.withDescription(
      "The machine: host:port, ws://host:port/ws, or a name a route sees, or - to paste a pairing link. Without it, list the machines the routes see.",
    ),
    Argument.optional,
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
    "Pair this device with another machine, with a code from `un pair` there (asked for, piped in, or in UNBLOCK_PAIRING_CODE) or by asking its owner. A machine already paired is connected to and its address updated, unless a code or --request is given, which pairs it again at a new level.",
  ),
  Command.withHandler(({ address, request, alias, name }) =>
    Effect.gen(function* () {
      if (Option.isNone(address)) return yield* listNearby;
      const Remote = yield* Effect.promise(() => import("./remote.ts"));
      const device = yield* Schema.decodeUnknownEffect(DeviceName)(
        Option.getOrElse(name, () => deviceNameFrom(NodeOS.hostname())),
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
      const invitation = address.value === FROM_LINK ? yield* givenLink : undefined;
      const { urls, route } = invitation
        ? { urls: invitation.urls, route: "given" }
        : yield* Effect.flatMap(addressOf(address.value), urlsFor);
      const paths = resolvePaths();
      if (!isSpaceId(paths.space)) return yield* new InvalidSpaceId({ space: paths.space });
      const withCheckedSpace = <A, E, R>(body: Effect.Effect<A, E, R>) => {
        if (paths.space === DEFAULT_SPACE) return body;
        return Effect.promise(() => import("./space-lock.ts")).pipe(
          Effect.flatMap((SpaceLock) =>
            SpaceLock.withExclusiveFileLock(
              SpaceLock.registryLockPath(paths.home),
              5_000,
              Effect.gen(function* () {
                if (!SpaceLock.spaceExists(paths)) {
                  return yield* new SpaceLock.SpaceNotFound({
                    space: paths.space,
                    home: paths.home,
                  });
                }
                return yield* body;
              }),
            ).pipe(
              Effect.mapError((error) =>
                typeof error === "string"
                  ? new SpaceLock.SpaceLocked({ space: paths.space, reason: error })
                  : error,
              ),
            ),
          ),
        );
      };
      const { key, known } = yield* withCheckedSpace(
        Effect.all({
          key: Identity.load(paths.clientKey),
          known: KnownMachines.all(paths.knownMachines),
        }),
      );
      const knownAs = (kernel: string) => known.find((machine) => machine.id === kernel);
      const asking: Open = { _tag: "Request", name: device };
      const reading = request || invitation ? undefined : yield* Effect.forkScoped(givenCode);
      let refused = false;

      const attempt = (url: string, turn: Turn) => {
        let proven: KeyId | undefined;
        return Remote.connect({
          url,
          key,
          pin: { _tag: "Phrase" },
          open: (kernel) => {
            proven = kernel;
            if (request) return asking;
            const read = reading?.pollUnsafe();
            return knownAs(kernel) !== undefined &&
              read !== undefined &&
              Exit.isSuccess(read) &&
              read.value === undefined
              ? { _tag: "Connect" }
              : undefined;
          },
          ...turn,
          waiting,
        }).pipe(
          Effect.map((connected) => ({ ...connected, url })),
          Effect.catchIf(
            (error) =>
              error._tag === "RemoteRefused" &&
              (error.reason === "unpaired" || error.reason === "expired") &&
              proven !== undefined &&
              knownAs(proven) !== undefined,
            () => {
              refused = true;
              return Effect.fail(new Remote.Declined({ url, kernel: proven ?? "" }));
            },
          ),
        );
      };
      const reach = Effect.gen(function* () {
        const found = yield* Remote.firstOf(
          urls,
          attempt,
          (error) => error._tag === "CantReach",
        ).pipe(Effect.catchTag("Declined", (declined) => Effect.succeed(declined)));
        if (found._tag === "Unreached") {
          return yield* found.passed.at(-1)?.error ?? new Remote.CantReach({ url: urls[0] ?? "" });
        }
        return found._tag === "Reached"
          ? found.value
          : { ...(yield* afterDeclined(found)), url: found.url };
      });
      const prove = (at: ReadonlyArray<string>, code: ShortCode) =>
        Remote.firstOf(
          at,
          (url, turn) =>
            Remote.connect({
              url,
              key,
              pin: { _tag: "Proof" },
              open: { _tag: "ByCode", code, name: device, kind: "client" },
              ...turn,
            }),
          (error) => error._tag === "CantReach",
        );
      const redeemWhole = (at: ReadonlyArray<string>, code: string) =>
        Schema.decodeUnknownEffect(ConnectCode)(code).pipe(
          Effect.mapError(() =>
            usage(
              Schema.is(LinkCode)(code)
                ? "That's a link code. On the machine that should call this one, run `un link <address>`."
                : "That isn't a pairing code. Copy it whole from `un pair` on the machine.",
            ),
          ),
          Effect.flatMap((valid) =>
            Remote.firstOf(
              at,
              (url, turn) =>
                Remote.connect({
                  url,
                  key,
                  pin: { _tag: "Code", fingerprint: valid.split("-")[1] ?? "" },
                  open: {
                    _tag: "Redeem",
                    code: valid,
                    name: device,
                    ...(Schema.is(InviteCode)(valid) ? { kind: "client" as const } : {}),
                  },
                  ...turn,
                }),
              (error) => error._tag === "CantReach" || error._tag === "WrongMachine",
            ),
          ),
        );
      const redeem = (at: ReadonlyArray<string>, code: string) =>
        Effect.suspend(() => {
          const short = readShortCode(code);
          return short === undefined ? redeemWhole(at, code) : prove(at, short);
        }).pipe(
          Effect.flatMap((found) =>
            found._tag === "Reached"
              ? Effect.succeed({ ...found.value, url: found.url })
              : Effect.fail(
                  found.passed.at(-1)?.error ?? new Remote.CantReach({ url: at.join(", ") }),
                ),
          ),
        );
      const afterDeclined = Effect.fnUntraced(function* ({ url, kernel }: Declined) {
        const pinned = (open: Open) =>
          Remote.connect({ url, key, pin: { _tag: "Key", id: kernel }, open, waiting });
        if (reading === undefined) return yield* pinned(asking);
        const paired = knownAs(kernel) !== undefined && !refused;
        const code = paired
          ? yield* Fiber.join(reading).pipe(
              Effect.timeoutOption(KNOWN_CODE_WAIT),
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            )
          : yield* Fiber.join(reading);
        if (code !== undefined) return yield* redeem([url], code);
        if (paired) return yield* pinned({ _tag: "Connect" });
        return yield* Effect.flatMap(typedCode, (entered) => redeem([url], entered));
      });
      const connected = yield* invitation ? redeem(urls, invitation.code) : reach;

      const status = yield* invoke("machines.status", {}, Status).pipe(
        Effect.provide(Layer.succeedContext(connected.client)),
        Effect.option,
      );
      const machineName = Option.match(status, {
        onNone: () => new URL(connected.url).hostname,
        onSome: (answer) => answer.name,
      });
      const before = knownAs(connected.kernel);
      const again = connected.opened._tag === "Connect" && before !== undefined;
      const saved = chosenAlias ?? before?.alias ?? aliasFrom(machineName);
      const replaced = yield* withCheckedSpace(
        KnownMachines.save(
          paths.knownMachines,
          {
            alias: saved,
            id: connected.kernel,
            level: connected.accepted.level,
            pairedAt: again ? before.pairedAt : Date.now(),
          },
          { url: connected.url, route, order: 0 },
          Option.match(status, { onNone: () => [], onSome: (answer) => answer.addresses ?? [] }),
        ),
      );
      const level = connected.accepted.level;
      yield* Console.log(
        again
          ? `Already paired with ${saved}; its address is updated.`
          : before === undefined
            ? `Paired with ${oneLine(machineName)} as ${saved}, at ${level}. Use it with --machine ${saved}.`
            : before.level === level
              ? `Paired again with ${saved}, at ${level}.`
              : `Paired again with ${saved}, now at ${level} (was ${before.level}).`,
      );
      for (const old of replaced) {
        yield* Console.log(`It replaces ${old}, saved here for the same machine or address.`);
      }
    }).pipe(Effect.scoped, reported),
  ),
);

const Linked = Schema.Struct({
  link: LinkState,
  again: Schema.Boolean,
  was: Schema.optional(AccessLevel),
  replacedDevice: Schema.Boolean,
});
const Links = Schema.Struct({ links: Schema.Array(LinkState) });
const Unlinked = Schema.Struct({
  there: Schema.Literals(["left", "already-gone", "unreachable"]),
  retryUntil: Schema.optional(Schema.Int),
});
const Named = Schema.Struct({ name: Schema.String });

const linkCommand = Command.make("link", {
  target: Argument.String("address").pipe(
    Argument.withDescription(
      "The machine to link to: host:port, ws://host:port/ws, or a name a route sees, or - to paste a pairing link.",
    ),
  ),
  name: Flag.String("as").pipe(
    Flag.withDescription("What to call the machine here. Its own name by default."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Link this machine to another, with a code from `un pair --level <level>` there (asked for, piped in, or in UNBLOCK_PAIRING_CODE), so full-access threads here can run commands there with machines.call.",
  ),
  Command.withHandler(({ target, name }) =>
    Effect.gen(function* () {
      const chosen = yield* Option.match(name, {
        onNone: () => Effect.succeed(undefined),
        onSome: (given) =>
          Schema.decodeUnknownEffect(LinkName)(given).pipe(
            Effect.mapError(() =>
              usage("--as must be lowercase letters, digits and dashes, such as bot-box."),
            ),
          ),
      });
      const invitation = target === FROM_LINK ? yield* givenLink : undefined;
      const there = oneLine(chosen ?? (invitation ? "the other machine" : target));
      const address = yield* addressOf(target);
      const given = invitation?.code ?? (yield* givenCode) ?? (yield* typedCode);
      if (Schema.is(PairingCode)(given)) {
        return yield* usage(
          `That's a code for pairing a device only. On ${there}, make a code with \`un pair --level <level>\` (at auto-accept-edits or lower, or full-access).`,
        );
      }
      const code = yield* Schema.decodeUnknownEffect(LinkableCode)(
        readShortCode(given) ?? given,
      ).pipe(
        Effect.mapError(() =>
          usage("That isn't a pairing or link code. Copy it whole from `un pair` on the machine."),
        ),
      );
      const { urls, route } = invitation
        ? { urls: invitation.urls, route: "given" }
        : yield* urlsFor(address);
      const { link, again, was, replacedDevice } = yield* invoke(
        "machines.link",
        {
          candidates: urls.map((url) => ({ url, route })),
          code,
          ...(chosen === undefined ? {} : { name: chosen }),
        },
        Linked,
      ).pipe(onKernel(Option.none()));
      yield* Console.log(
        !again
          ? `Linked to ${link.name} at ${link.level}.`
          : was === undefined || was === link.level
            ? `Linked again to ${link.name}, at ${link.level}.`
            : `Linked again to ${link.name}, now at ${link.level} (was ${was}).`,
      );
      yield* Console.log(
        `Every agent on this machine can now run commands on ${link.name}, up to the lower of its own level and ${link.level}.`,
      );
      if (replacedDevice) {
        yield* Console.log(
          `${link.name} had this machine's key paired as a device; that pairing is replaced by the link.`,
        );
      }
    }).pipe(reported),
  ),
);

const linksCommand = Command.make("links").pipe(
  Command.withDescription("List the machines this one links to."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const { links } = yield* invoke("machines.links", {}, Links);
      if (links.length === 0) {
        return yield* Console.error(
          "No machine is linked here. Link one with `un link <address>`.",
        );
      }
      for (const line of padded(
        links.map((link) => [
          link.name,
          JSON.stringify(link.label),
          link.status === "expired" ? `${link.level}, expired` : link.level,
          link.addresses[0]?.url ?? "",
          `reached ${ago(link.lastReachedAt)}`,
        ]),
      )) {
        yield* Console.log(oneLine(line));
      }
    }).pipe(onKernel(Option.none()), reported),
  ),
);

const unlinkCommand = Command.make("unlink", {
  name: Argument.String("name").pipe(
    Argument.withDescription("The linked machine, as un links names it."),
  ),
}).pipe(
  Command.withDescription(
    "Remove a link here and ask the other machine to forget it. Calls to it that are out end with their outcome unknown.",
  ),
  Command.withHandler(({ name }) =>
    Effect.gen(function* () {
      const { there, retryUntil } = yield* invoke("machines.unlink", { name }, Unlinked);
      const shown = oneLine(name);
      if (there !== "unreachable") return yield* Console.log(`Unlinked ${shown} here and there.`);
      const self = yield* Effect.option(invoke("machines.status", {}, Named));
      const here = Option.match(self, {
        onNone: () => "this machine",
        onSome: (status) => status.name,
      });
      yield* Console.log(
        oneLine(
          retryUntil === undefined
            ? `Unlinked ${shown} here. It didn't answer, so it lists ${here} until that link expires after thirty days unused, or until its owner forgets it there.`
            : `Unlinked ${shown} here. It didn't answer, so ${here} asks it again every few minutes, for thirty days.`,
        ),
      );
    }).pipe(onKernel(Option.none()), reported),
  ),
);

const SpaceEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  path: Schema.String,
  current: Schema.Boolean,
  running: Schema.Boolean,
});
const SpaceList = Schema.Struct({ current: Schema.String, spaces: Schema.Array(SpaceEntry) });
const SpaceOne = Schema.Struct({ space: SpaceEntry });
const SpaceRemoved = Schema.Struct({ removed: Schema.Boolean });

const spaceListCommand = Command.make("list", { machine: machineFlag, space: spaceFlag }).pipe(
  Command.withDescription("List spaces on this machine."),
  Command.withHandler(({ machine, space }) =>
    Effect.gen(function* () {
      const { spaces } = yield* invoke("spaces.list", {}, SpaceList);
      for (const line of padded(
        spaces.map((entry) => [
          entry.current ? `* ${entry.id}` : `  ${entry.id}`,
          entry.name,
          entry.running ? "running" : "stopped",
          entry.description,
        ]),
      )) {
        yield* Console.log(oneLine(line));
      }
    }).pipe(withKernel(machine, space)),
  ),
);

const spaceCurrentCommand = Command.make("current", {
  machine: machineFlag,
  space: spaceFlag,
}).pipe(
  Command.withDescription("Show the space this kernel is serving."),
  Command.withHandler(({ machine, space }) =>
    Effect.gen(function* () {
      const { space: current } = yield* invoke("spaces.current", {}, SpaceOne);
      yield* Console.log(oneLine(`${current.id}  ${current.name}  ${current.path}`));
    }).pipe(withKernel(machine, space)),
  ),
);

const spaceCreateCommand = Command.make("create", {
  id: Argument.String("id").pipe(
    Argument.withDescription("Space id (lowercase letters, digits and hyphens, such as work)."),
  ),
  name: Flag.String("name").pipe(Flag.withDescription("Display name."), Flag.optional),
  description: Flag.String("description").pipe(
    Flag.withDescription("Short description."),
    Flag.optional,
  ),
  machine: machineFlag,
  space: spaceFlag,
}).pipe(
  Command.withDescription("Create an isolated space."),
  Command.withHandler(({ id, name, description, machine, space }) =>
    Effect.gen(function* () {
      const { space: created } = yield* invoke(
        "spaces.create",
        {
          id,
          ...(Option.isSome(name) ? { name: name.value } : {}),
          ...(Option.isSome(description) ? { description: description.value } : {}),
        },
        SpaceOne,
      );
      yield* Console.log(
        oneLine(
          `Created space ${created.id} (${created.name}) at ${created.path}. Start it with \`un serve --space ${created.id}\`.`,
        ),
      );
    }).pipe(withKernel(machine, space)),
  ),
);

const spaceRemoveCommand = Command.make("remove", {
  id: Argument.String("id").pipe(Argument.withDescription("Space id to remove.")),
  machine: machineFlag,
  space: spaceFlag,
}).pipe(
  Command.withDescription("Remove a stopped non-default space and its folder."),
  Command.withHandler(({ id, machine, space }) =>
    Effect.gen(function* () {
      yield* invoke("spaces.remove", { id }, SpaceRemoved);
      yield* Console.log(oneLine(`Removed space ${id}.`));
    }).pipe(withKernel(machine, space)),
  ),
);

const spaceCommand = Command.make("space").pipe(
  Command.withDescription("Manage isolated spaces on this machine."),
  Command.withSubcommands([
    spaceListCommand,
    spaceCurrentCommand,
    spaceCreateCommand,
    spaceRemoveCommand,
  ]),
);

const cli = Command.make("un").pipe(
  Command.withDescription("The Unblock kernel and its command line."),
  Command.withSubcommands([
    serveCommand,
    stopCommand,
    backupCommand("backup"),
    backupCommand("restore"),
    statusCommand,
    logsCommand,
    runCommand,
    watchCommand,
    mcpCommand,
    extCommand,
    spaceCommand,
    pairCommand,
    approveCommand,
    connectCommand,
    linkCommand,
    linksCommand,
    unlinkCommand,
    acpMcpBridgeCommand,
    acpMcpCallCommand,
  ]),
);

Command.run(cli, { version: VERSION }).pipe(
  Effect.provideService(CliOutput.Formatter, {
    ...CliOutput.defaultFormatter(),
    formatVersion: (name, version) => `${name} ${/^\d/.test(version) ? "v" : ""}${version}`,
  }),
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
      ? Effect.void
      : Effect.logError(cause).pipe(Effect.provideService(Logger.LogToStderr, true)),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
