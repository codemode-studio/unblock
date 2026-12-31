import { type Caller, fenced, linkConnection } from "@unblock/contracts/caller";
import { type CommandDescriptor, CommandFenced } from "@unblock/contracts/command";
import {
  type CallerSummary,
  ConnectionBusy,
  CREDENTIAL_HEADER,
  CredentialInvalid,
  PROTOCOL_VERSION,
  ProtocolUnsupported,
  StopRefused,
} from "@unblock/contracts/kernel";
import { KernelRpcs, type ListedSchemas } from "@unblock/contracts/rpc";
import { type StreamDescriptor, StreamEnded } from "@unblock/contracts/stream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { capped, Commands, rank } from "./commands.ts";
import { Credentials } from "./credentials.ts";
import { Devices } from "./devices.ts";
import { ExtensionHost } from "./extension-host.ts";
import { KernelProcess } from "./kernel-process.ts";
import { MachineIdentity } from "./machine-identity.ts";
import { Start } from "./start.ts";
import { Streams } from "./streams.ts";

/**
 * The most a transport's clients may do, and who they are. A caller a client
 * sends can only lower the level, and names itself, never as a paired
 * device, only on the local user's transport; elsewhere it may only narrow a
 * person to an agent, so the kernel holds it to the commands exposed to agents.
 */
export class TransportCaller extends Context.Service<TransportCaller, Caller>()(
  "unblock/kernel/TransportCaller",
) {}

/** The user at this machine, as the Unix socket's file permissions prove. */
export const localUser: Caller = { who: "person", level: "full-access" };

const narrowed = (ceiling: Caller, sent: Caller | undefined): Caller => {
  if (sent === undefined) return ceiling;
  const level = rank(sent.level) < rank(ceiling.level) ? sent.level : ceiling.level;
  if (ceiling === localUser) {
    const {
      device: _device,
      sentForAgent: _sentForAgent,
      extension: _extension,
      ...claimed
    } = sent;
    return { ...claimed, level };
  }
  const asAgent = (ceiling.who ?? "person") === "person" && sent.who === "agent";
  const forAgent = linkConnection(ceiling) && sent.who === "agent";
  return {
    ...ceiling,
    level,
    ...(asAgent ? { who: "agent" } : {}),
    ...(forAgent ? { sentForAgent: true } : {}),
    ...(forAgent && sent.thread !== undefined
      ? { thread: `${ceiling.origin.link}/${sent.thread}` }
      : {}),
  };
};

const commandEntry = (schemas: ListedSchemas | undefined) => (descriptor: CommandDescriptor) => ({
  id: descriptor.id,
  extensionId: descriptor.extensionId,
  title: descriptor.title,
  ...(descriptor.description === undefined ? {} : { description: descriptor.description }),
  access: descriptor.access,
  expose: descriptor.expose,
  ...(descriptor.acceptsLinks === undefined ? {} : { acceptsLinks: descriptor.acceptsLinks }),
  ...(descriptor.acceptsAutomations === undefined
    ? {}
    : { acceptsAutomations: descriptor.acceptsAutomations }),
  ...(descriptor.listedToAgents === undefined ? {} : { listedToAgents: descriptor.listedToAgents }),
  ...(schemas === undefined ? {} : { input: descriptor.input }),
  ...(schemas === "all" ? { output: descriptor.output } : {}),
});

const projectedCommandCache = new WeakMap<
  ReadonlyArray<CommandDescriptor>,
  Map<string, ReadonlyArray<ReturnType<ReturnType<typeof commandEntry>>>>
>();

const projectCommands = (
  all: ReadonlyArray<CommandDescriptor>,
  schemas: ListedSchemas | undefined,
) => {
  let bySchema = projectedCommandCache.get(all);
  if (bySchema === undefined) {
    bySchema = new Map();
    projectedCommandCache.set(all, bySchema);
  }
  const key = schemas ?? "none";
  let cached = bySchema.get(key);
  if (cached === undefined) {
    cached = all.map(commandEntry(schemas));
    bySchema.set(key, cached);
  }
  return cached;
};

const streamEntry = (schemas: ListedSchemas | undefined) => (descriptor: StreamDescriptor) => ({
  id: descriptor.id,
  extensionId: descriptor.extensionId,
  title: descriptor.title,
  ...(descriptor.description === undefined ? {} : { description: descriptor.description }),
  access: descriptor.access,
  ...(descriptor.acceptsLinks === undefined ? {} : { acceptsLinks: descriptor.acceptsLinks }),
  ...(schemas === undefined ? {} : { input: descriptor.input }),
  ...(schemas === "all" ? { item: descriptor.item } : {}),
});

/** What `kernel.hello` says about a caller: never its thread, space or link's name. */
const summaryOf = (caller: Caller): CallerSummary => ({
  who: caller.who ?? "person",
  level: caller.level,
  ...(caller.device === undefined
    ? {}
    : {
        device: {
          id: caller.device,
          kind: caller.origin?.link === caller.device ? "link" : "client",
        },
      }),
  fenced: fenced(caller),
});

/**
 * Why `caller` may not stop the kernel, if it may not: only a person at full
 * access on the local user's transport may. A paired device, a thread's agent
 * and every MCP session (which reaches commands, never this) cannot.
 */
const stopRefusal = (transport: Caller, caller: Caller) => {
  if (caller.thread !== undefined) {
    return "A thread's agent cannot stop the kernel it runs in; the person using Unblock does, with `un stop`.";
  }
  if (transport !== localUser || caller.device !== undefined) {
    return "A paired device cannot stop this machine's kernel; run `un stop` on the machine itself.";
  }
  if (caller.origin !== undefined) {
    return "A linked machine cannot stop this machine's kernel; run `un stop` on the machine itself.";
  }
  if ((caller.who ?? "person") !== "person") {
    return `Only a person can stop the kernel, not ${caller.who === "agent" ? "an agent" : `the ${caller.who}`}; run \`un stop\`.`;
  }
  if (caller.level !== "full-access") {
    return `Stopping the kernel needs the full-access level; this caller has ${caller.level}.`;
  }
  return undefined;
};

/** The most commands one remote connection may have running at once; the rest wait. */
const RUNNING_PER_CONNECTION = 32;
/** The most commands one remote connection may have waiting; past it a command is refused. */
const WAITING_PER_CONNECTION = 64;
/** The most streams one remote connection may have open at once. */
const OPEN_PER_CONNECTION = 32;

/** What one remote connection has running, waiting and open. */
interface Limits {
  readonly running: Semaphore.Semaphore;
  waiting: number;
  open: number;
}

const queued = <A, E, R>(limits: Limits, command: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (limits.waiting >= WAITING_PER_CONNECTION) {
      return yield* new ConnectionBusy({ limit: "waiting", count: limits.waiting });
    }
    limits.waiting += 1;
    let waiting = true;
    const started = Effect.sync(() => {
      if (waiting) limits.waiting -= 1;
      waiting = false;
    });
    return yield* limits.running
      .withPermit(Effect.andThen(started, command))
      .pipe(Effect.ensuring(started));
  });

const opened = <A, E, R>(limits: Limits, stream: Stream.Stream<A, E, R>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      if (limits.open >= OPEN_PER_CONNECTION) {
        return yield* new ConnectionBusy({ limit: "streams", count: limits.open });
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          limits.open += 1;
        }),
        () =>
          Effect.sync(() => {
            limits.open -= 1;
          }),
      );
      return stream;
    }),
  );

const handlersFor = (transport: Caller, limits?: Limits) =>
  KernelRpcs.toLayer(
    Effect.gen(function* () {
      const commands = yield* Commands;
      const host = yield* ExtensionHost;
      const streams = yield* Streams;
      const process = yield* KernelProcess;
      const credentials = yield* Credentials;
      const devices = yield* Devices;
      const { id: machine } = yield* MachineIdentity;
      const start = yield* Start;

      /**
       * The most this request may do: the transport's caller, or on the local
       * user's transport the thread whose credential it presents. A credential
       * it doesn't know, or one sent on any other transport, runs nothing.
       */
      const ceilingOf = (headers: Headers.Headers) => {
        const token = headers[CREDENTIAL_HEADER];
        if (token === undefined) return Effect.succeed(transport);
        if (transport !== localUser) return Effect.fail(new CredentialInvalid());
        return Effect.flatMap(credentials.resolve(token), (caller) =>
          caller === undefined ? Effect.fail(new CredentialInvalid()) : Effect.succeed(caller),
        );
      };

      /** `ceilingOf` held to its link's level now, for what takes no caller of its own. */
      const ceilingNow = (headers: Headers.Headers) =>
        Effect.flatMap(ceilingOf(headers), (ceiling) => capped(devices.linkLevelOf, ceiling));

      /**
       * `stream`, ended once the credential its request presented is revoked, or once `check`
       * fails after a change to the grant of the link its caller came through. A stream on a
       * device's own connection ends with that connection.
       */
      const whileGranted = <A, E, R, E2>(
        headers: Headers.Headers,
        ceiling: Caller,
        check: Effect.Effect<unknown, E2>,
        stream: Stream.Stream<A, E, R>,
      ): Stream.Stream<A, E | E2 | CredentialInvalid, R> => {
        const token = headers[CREDENTIAL_HEADER];
        if (token === undefined) return stream;
        const { origin } = ceiling;
        const revoked = Effect.andThen(
          credentials.revoked(token),
          Effect.fail(new CredentialInvalid()),
        );
        const refused =
          origin === undefined
            ? Effect.never
            : Effect.forever(
                Effect.flatMap(devices.grantChanged(origin.link), (changed) =>
                  Effect.andThen(check, changed),
                ),
              );
        return stream.pipe(Stream.interruptWhen(Effect.raceFirst(revoked, refused)));
      };

      return KernelRpcs.of({
        "kernel.hello": ({ protocol, caller }, { headers }) =>
          Effect.gen(function* () {
            if (protocol !== PROTOCOL_VERSION) {
              return yield* new ProtocolUnsupported({ kernel: PROTOCOL_VERSION, client: protocol });
            }
            const ceiling = yield* ceilingOf(headers);
            const current = yield* capped(devices.linkLevelOf, narrowed(ceiling, caller));
            const { version, testKernel } = yield* process.info;
            const name = yield* devices.name;
            const starting = yield* start.progress;
            return {
              protocol: PROTOCOL_VERSION,
              version,
              ...(testKernel ? { testKernel } : {}),
              machine: { id: machine, ...(name === undefined ? {} : { name }) },
              caller: summaryOf(current),
              ...(starting === undefined ? {} : { starting }),
            };
          }),
        "command.list": (listing, { headers, client }) =>
          start.gate(
            limits ?? client,
            Effect.flatMap(ceilingOf(headers), (ceiling) =>
              commands.listFor(narrowed(ceiling, listing?.caller)).pipe(
                Effect.map((all) => {
                  const listed = projectCommands(all, listing?.schemas);
                  const expose = listing?.expose;
                  return expose === undefined
                    ? listed
                    : listed.filter(
                        (command) =>
                          command.expose.includes(expose) &&
                          (expose !== "palette" || command.access !== "read"),
                      );
                }),
              ),
            ),
          ),
        "command.invoke": ({ id, input, caller }, { headers, client }) => {
          const invoked = Effect.flatMap(ceilingOf(headers), (ceiling) =>
            commands.invoke(id, input, narrowed(ceiling, caller)),
          );
          return start.gate(
            limits ?? client,
            limits === undefined ? invoked : queued(limits, invoked),
          );
        },
        "stream.list": (listing, { headers, client }) =>
          start.gate(
            limits ?? client,
            Effect.flatMap(ceilingOf(headers), (ceiling) =>
              streams
                .listFor(narrowed(ceiling, listing?.caller))
                .pipe(Effect.map((all) => all.map(streamEntry(listing?.schemas)))),
            ),
          ),
        "stream.subscribe": ({ caller, ...subscription }, { headers, client }) => {
          const { id } = subscription;
          const stream = Stream.unwrap(
            Effect.gen(function* () {
              const ceiling = yield* ceilingOf(headers);
              const sent = narrowed(ceiling, caller);
              const { level } = yield* streams.callerNow(id, sent);
              const check = Effect.flatMap(streams.callerNow(id, sent), (now) =>
                now.level === level
                  ? Effect.void
                  : Effect.fail(new StreamEnded({ id, because: "access-changed" })),
              );
              return whileGranted(headers, ceiling, check, streams.subscribe(subscription, sent));
            }),
          );
          return start.gateStream(
            limits ?? client,
            limits === undefined ? stream : opened(limits, stream),
          );
        },
        "extension.list": (_, { headers }) =>
          Effect.flatMap(ceilingNow(headers), (ceiling) =>
            fenced(ceiling)
              ? Effect.fail(new CommandFenced({ id: "extension.list", link: ceiling.origin.label }))
              : host.list,
          ),
        "extension.watch": (_, { headers }) => {
          const unfenced = Effect.flatMap(ceilingNow(headers), (ceiling) =>
            fenced(ceiling)
              ? Effect.fail(
                  new CommandFenced({ id: "extension.watch", link: ceiling.origin.label }),
                )
              : Effect.succeed(ceiling),
          );
          return Stream.unwrap(
            Effect.map(unfenced, (ceiling) =>
              whileGranted(
                headers,
                ceiling,
                unfenced,
                limits === undefined ? host.watch : opened(limits, host.watch),
              ),
            ),
          );
        },
        "kernel.status": (_, { headers }) => Effect.andThen(ceilingNow(headers), process.info),
        "kernel.stop": ({ caller }, { headers }) =>
          Effect.flatMap(ceilingOf(headers), (ceiling) => {
            const reason = stopRefusal(transport, narrowed(ceiling, caller));
            return reason === undefined ? process.stop : Effect.fail(new StopRefused({ reason }));
          }),
      });
    }),
  );

/**
 * Serves the kernel protocol on whatever `RpcServer.Protocol` the caller
 * provides, to clients no more trusted than its `TransportCaller`.
 */
export const layer = Layer.unwrap(
  Effect.map(TransportCaller, (ceiling) =>
    RpcServer.layer(KernelRpcs).pipe(Layer.provide(handlersFor(ceiling))),
  ),
);

/**
 * Serves the kernel protocol on the current `RpcServer.Protocol` to one remote
 * connection no more trusted than `ceiling`, until interrupted.
 */
export const serve = (ceiling: Caller) =>
  Effect.flatMap(Semaphore.make(RUNNING_PER_CONNECTION), (running) =>
    RpcServer.make(KernelRpcs).pipe(
      Effect.provide(handlersFor(ceiling, { running, waiting: 0, open: 0 })),
    ),
  );
