import * as KernelClient from "@unblock/client";
import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import { McpTools } from "@unblock/kernel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";

import { KernelNotRunning } from "./kernel.ts";

const reachable = <A, E extends { readonly _tag: string; readonly message: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.mapError(effect, (error) =>
    error._tag === "RpcClientError" ? new KernelNotRunning() : error,
  );

/** Serves the kernel's agent commands as MCP tools on stdin and stdout, each call made at `level`. */
export const mcp = Effect.fnUntraced(function* (level: AccessLevel) {
  const kernel = yield* KernelClient.KernelClient;
  const caller: Caller = { who: "agent", level };

  yield* kernel["command.list"]();

  const context = yield* Layer.build(
    McpServer.layerStdio({
      ...McpTools.server,
      registrations: McpTools.tools({
        list: reachable(kernel["command.list"]()),
        listed: reachable(kernel["command.list"]({ schemas: "input" })),
        invoke: (id, input) => reachable(kernel["command.invoke"]({ id, input, caller })),
      }),
    }),
  );

  yield* McpTools.notifyChanges(kernel["extension.watch"]()).pipe(
    Effect.provideService(McpServer.McpServer, Context.get(context, McpServer.McpServer)),
  );
});
