import type { Caller } from "@unblock/contracts/caller";
import { StopRefused } from "@unblock/contracts/kernel";
import { KernelRpcs } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Semaphore from "effect/Semaphore";

import { Commands, rank } from "./Commands.ts";
import { ExtensionHost } from "./ExtensionHost.ts";
import { KernelProcess } from "./KernelProcess.ts";
import { Streams } from "./Streams.ts";

/**
 * The most a transport's clients may do, and who they are. A caller a client
 * sends can only lower the level, and names itself only on the local user's
 * transport; elsewhere it may only narrow a person to an agent, so the
 * kernel holds it to the commands exposed to agents.
 */
export class TransportCaller extends Context.Service<TransportCaller, Caller>()(
  "unblock/kernel/TransportCaller",
) {}

/** The user at this machine, as the Unix socket's file permissions prove. */
export const localUser: Caller = { who: "person", level: "full-access" };

const narrowed = (ceiling: Caller, sent: Caller | undefined): Caller => {
  if (sent === undefined) return ceiling;
  const level = rank(sent.level) < rank(ceiling.level) ? sent.level : ceiling.level;
  if (ceiling === localUser) return { ...sent, level };
  const asAgent = ceiling.who === "person" && sent.who === "agent";
  return { ...ceiling, level, ...(asAgent ? { who: "agent" } : {}) };
};

/**
 * Why `caller` may not stop the kernel, if it may not: only a person at full
 * access on the local user's transport may. A paired device, a thread's agent
 * and every MCP session (which reaches commands, never this) cannot.
 */
const stopRefusal = (ceiling: Caller, caller: Caller) => {
  if (ceiling !== localUser || caller.device !== undefined) {
    return "A paired device cannot stop this machine's kernel; run `un stop` on the machine itself.";
  }
  if (caller.thread !== undefined) {
    return "A thread's agent cannot stop the kernel it runs in; the person using Unblock does, with `un stop`.";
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

const handlersFor = (ceiling: Caller, running?: Semaphore.Semaphore) =>
  KernelRpcs.toLayer(
    Effect.gen(function* () {
      const commands = yield* Commands;
      const host = yield* ExtensionHost;
      const streams = yield* Streams;
      const process = yield* KernelProcess;

      return KernelRpcs.of({
        "command.list": () => commands.listFor(ceiling),
        "command.invoke": ({ id, input, caller }) => {
          const invoked = commands.invoke(id, input, narrowed(ceiling, caller));
          return running === undefined ? invoked : running.withPermit(invoked);
        },
        "stream.subscribe": ({ caller, ...subscription }) =>
          streams.subscribe(subscription, narrowed(ceiling, caller)),
        "extension.list": () => host.list,
        "extension.watch": () => host.watch,
        "kernel.status": () => process.info,
        "kernel.stop": ({ caller }) => {
          const reason = stopRefusal(ceiling, narrowed(ceiling, caller));
          return reason === undefined ? process.stop : Effect.fail(new StopRefused({ reason }));
        },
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
    RpcServer.make(KernelRpcs).pipe(Effect.provide(handlersFor(ceiling, running))),
  );
