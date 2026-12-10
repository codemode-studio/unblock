import type { Caller } from "@unblock/contracts/caller";
import { KernelRpcs } from "@unblock/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";

import { Commands, rank } from "./Commands.ts";
import { ExtensionHost } from "./ExtensionHost.ts";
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

const handlersFor = (ceiling: Caller) =>
  KernelRpcs.toLayer(
    Effect.gen(function* () {
      const commands = yield* Commands;
      const host = yield* ExtensionHost;
      const streams = yield* Streams;

      return KernelRpcs.of({
        "command.list": () => commands.list,
        "command.invoke": ({ id, input, caller }) =>
          commands.invoke(id, input, narrowed(ceiling, caller)),
        "stream.subscribe": ({ caller, ...subscription }) =>
          streams.subscribe(subscription, narrowed(ceiling, caller)),
        "extension.list": () => host.list,
        "extension.watch": () => host.watch,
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
 * Serves the kernel protocol on the current `RpcServer.Protocol` to clients
 * no more trusted than `ceiling`, until interrupted.
 */
export const serve = (ceiling: Caller) =>
  RpcServer.make(KernelRpcs).pipe(Effect.provide(handlersFor(ceiling)));
