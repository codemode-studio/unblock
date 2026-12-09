import * as KernelClient from "@ade/client";
import type { AccessLevel, Caller } from "@ade/contracts/caller";
import type { CommandDescriptor } from "@ade/contracts/command";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { KernelNotRunning } from "./kernel.ts";

const VERSION = "0.0.0";

const toolName = (commandId: string) => commandId.replaceAll(".", "_");

const isToolInput = Schema.is(McpSchema.ToolJson);

const text = (value: string, isError = false) =>
  new McpSchema.CallToolResult({ content: [{ type: "text", text: value }], isError });

const toTool = (command: CommandDescriptor) =>
  isToolInput(command.input)
    ? [
        new McpSchema.Tool({
          name: toolName(command.id),
          title: command.title,
          description: command.description,
          inputSchema: command.input,
        }),
      ]
    : [];

/** Serves the kernel's agent commands as MCP tools on stdin and stdout, each call made at `level`. */
export const mcp = Effect.fnUntraced(function* (level: AccessLevel) {
  const kernel = yield* KernelClient.KernelClient;
  const caller: Caller = { who: "agent", level };

  const agentCommands = kernel["command.list"]().pipe(
    Effect.map((all) => all.filter((command) => command.expose.includes("agent"))),
  );
  const notRunning = new KernelNotRunning().message;

  const tools = McpServer.toolSource({
    list: agentCommands.pipe(
      Effect.map((commands) => commands.flatMap(toTool)),
      Effect.mapError(() => new McpSchema.InternalError({ message: notRunning })),
    ),
    call: (name, input) =>
      Effect.gen(function* () {
        const command = (yield* agentCommands).find((each) => toolName(each.id) === name);
        if (command === undefined) return yield* new Cause.NoSuchElementError();
        return yield* kernel["command.invoke"]({ id: command.id, input, caller }).pipe(
          Effect.map((output) => text(JSON.stringify(output))),
        );
      }).pipe(
        Effect.catchIf(
          (error) => error._tag !== "NoSuchElementError",
          (error) =>
            Effect.succeed(
              text(error._tag === "RpcClientError" ? notRunning : error.message, true),
            ),
        ),
      ),
  });

  yield* agentCommands;

  const context = yield* Layer.build(
    McpServer.layerStdio({
      name: "ade",
      version: VERSION,
      protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
      registrations: tools,
    }),
  );
  const server = Context.get(context, McpServer.McpServer);

  yield* kernel["extension.watch"]().pipe(
    Stream.drop(1),
    Stream.runForEach(() => server.notifications["notifications/tools/list_changed"]({})),
  );
});
