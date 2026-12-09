import { KernelRpcs } from "@ade/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";

import { Commands } from "./Commands.ts";
import { ExtensionHost } from "./ExtensionHost.ts";

const handlers = KernelRpcs.toLayer(
  Effect.gen(function* () {
    const commands = yield* Commands;
    const host = yield* ExtensionHost;

    return KernelRpcs.of({
      "command.list": () => commands.list,
      "command.invoke": ({ id, input }) => commands.invoke(id, input),
      "extension.list": () => host.list,
      "extension.watch": () => host.watch,
    });
  }),
);

/** Serves the kernel protocol on whatever `RpcServer.Protocol` the caller provides. */
export const layer = RpcServer.layer(KernelRpcs).pipe(Layer.provide(handlers));
