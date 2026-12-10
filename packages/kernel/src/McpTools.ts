import type { CommandDescriptor } from "@unblock/contracts/command";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

/** What every transport of the kernel's MCP server says about itself. */
export const server = {
  name: "un",
  version: "0.0.0",
  protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
} as const;

interface Failure {
  readonly message: string;
}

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

const forAgents = (all: ReadonlyArray<CommandDescriptor>) =>
  all.filter((command) => command.expose.includes("agent"));

/**
 * The commands exposed to agents as MCP tools, named by their id with each `.`
 * as `_`. `listed` is what one request may see; a call to any command exposed
 * to agents goes to `invoke`, which decides. A failed call answers its one-line
 * message as an error result.
 */
export const tools = <RList, R>(kernel: {
  readonly list: Effect.Effect<ReadonlyArray<CommandDescriptor>, Failure>;
  readonly listed: Effect.Effect<ReadonlyArray<CommandDescriptor>, Failure, RList>;
  readonly invoke: (id: string, input: unknown) => Effect.Effect<unknown, Failure, R>;
}) => {
  const agentCommands = Effect.map(kernel.list, forAgents);
  return McpServer.toolSource({
    list: Effect.map(kernel.listed, forAgents).pipe(
      Effect.map((commands) => commands.flatMap(toTool)),
      Effect.mapError((error) => new McpSchema.InternalError({ message: error.message })),
    ),
    call: (name, input) =>
      agentCommands.pipe(
        Effect.flatMap((commands) => {
          const command = commands.find((each) => toolName(each.id) === name);
          return command === undefined
            ? Effect.fail(new Cause.NoSuchElementError())
            : kernel.invoke(command.id, input);
        }),
        Effect.map((output) => text(JSON.stringify(output))),
        Effect.catch((error) =>
          Cause.isNoSuchElementError(error)
            ? Effect.fail(error)
            : Effect.succeed(text(error.message, true)),
        ),
      ),
  });
};

/** Tells the server's clients the tool list changed on every item of `changes` after the first. */
export const notifyChanges = <E>(changes: Stream.Stream<unknown, E>) =>
  Effect.flatMap(McpServer.McpServer, (mcp) =>
    changes.pipe(
      Stream.drop(1),
      Stream.runForEach(() => mcp.notifications["notifications/tools/list_changed"]({})),
    ),
  );
