import * as KernelClient from "@unblock/client";
import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import type { CommandEntry } from "@unblock/contracts/command";
import { McpTools } from "@unblock/kernel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";
import * as Stream from "effect/Stream";

import { KernelNotRunning } from "./kernel.ts";

const reachable = <A, E extends { readonly _tag: string; readonly message: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.mapError(effect, (error) =>
    error._tag === "RpcClientError" ? new KernelNotRunning() : error,
  );

/**
 * Serves the kernel's agent commands as MCP tools on stdin and stdout, each
 * call made at `level`: every tool listed, or with `short` only a few and a search.
 */
export const mcp = Effect.fnUntraced(function* (level: AccessLevel, short: boolean) {
  const kernel = yield* KernelClient.KernelClient;
  const caller: Caller = { who: "agent", level };

  yield* kernel["command.list"]();

  let generation = 0;
  let listing: ReadonlyArray<CommandEntry> | undefined;
  const listed = Effect.suspend(() => {
    if (listing !== undefined) return Effect.succeed(listing);
    const asked = generation;
    return reachable(kernel["command.list"]({ schemas: "input", caller })).pipe(
      Effect.tap((fresh) =>
        Effect.sync(() => {
          if (asked === generation) listing = fresh;
        }),
      ),
    );
  });

  const context = yield* Layer.build(
    McpServer.layerStdio({
      ...McpTools.server,
      registrations: McpTools.tools({
        list: reachable(kernel["command.list"]()),
        listed,
        level: Effect.succeed(level),
        short: Effect.succeed(short),
        invoke: (id, input) => reachable(kernel["command.invoke"]({ id, input, caller })),
      }),
    }),
  );

  const changes = kernel["extension.watch"]().pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        generation += 1;
        listing = undefined;
      }),
    ),
  );
  yield* McpTools.notifyChanges(changes).pipe(
    Effect.provideService(McpServer.McpServer, Context.get(context, McpServer.McpServer)),
  );
});
