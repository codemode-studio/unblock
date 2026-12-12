import { type AccessLevel, rank } from "@unblock/contracts/caller";
import type { CommandEntry } from "@unblock/contracts/command";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { needs as levelFor } from "./Commands.ts";

/** What every transport of the kernel's MCP server says about itself. */
export const server = {
  name: "un",
  version: "0.0.0",
  protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
} as const;

export const SEARCH = "searchTools";
export const CALL = "callTool";

const MAX_RESULTS = 8;
const MAX_RESULT_BYTES = 8_000;
const MAX_QUERY = 200;

interface Failure {
  readonly message: string;
}

const toolName = (commandId: string) => commandId.replaceAll(".", "_");

const isToolInput = Schema.is(McpSchema.ToolJson);

const text = (value: string, isError = false) =>
  new McpSchema.CallToolResult({ content: [{ type: "text", text: value }], isError });

const toTool = (command: CommandEntry) =>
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

const forAgents = (all: ReadonlyArray<CommandEntry>) =>
  all.filter((command) => command.expose.includes("agent"));

const searchTool = new McpSchema.Tool({
  name: SEARCH,
  title: "Search tools",
  description: `Finds the app's other tools by what they do or by name, with their input schemas. Run one with ${CALL}.`,
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", maxLength: MAX_QUERY } },
    required: ["query"],
  },
});

const callTool = new McpSchema.Tool({
  name: CALL,
  title: "Call a tool",
  description: `Runs a tool ${SEARCH} found, by its name, with its input as arguments.`,
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" }, arguments: { type: "object" } },
    required: ["name"],
  },
});

const SearchInput = Schema.Struct({ query: Schema.String });
const CallInput = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

interface Indexed {
  readonly name: string;
  readonly id: string;
  readonly words: ReadonlySet<string>;
  readonly text: string;
}

const indexed = new WeakMap<CommandEntry, Indexed>();

const entryOf = (command: CommandEntry) => {
  const known = indexed.get(command);
  if (known !== undefined) return known;
  const entry: Indexed = {
    name: toolName(command.id).toLowerCase(),
    id: command.id.toLowerCase(),
    words: new Set(
      command.id
        .split(".")
        .flatMap((part) => part.split(/(?=[A-Z])|-/))
        .map((word) => word.toLowerCase()),
    ),
    text: `${command.title} ${command.description ?? ""}`.toLowerCase(),
  };
  indexed.set(command, entry);
  return entry;
};

const scoreOf = (entry: Indexed, query: string, terms: ReadonlyArray<string>) => {
  if (query === entry.name || query === entry.id) return 1_000;
  let total = 0;
  for (const term of terms) {
    if (entry.words.has(term)) total += 10;
    else if (entry.name.includes(term)) total += 4;
    else if (entry.text.includes(term)) total += 1;
  }
  return total;
};

const encoder = new TextEncoder();
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/**
 * The commands in `reachable` that match `query`, best first, with what each
 * needs when it is above `level`: at most `MAX_RESULTS`, and past the first,
 * only while the page stays within `MAX_RESULT_BYTES`, a schema left out
 * before a tool is.
 */
const search = (reachable: ReadonlyArray<CommandEntry>, rawQuery: string, level: AccessLevel) => {
  const query = rawQuery.trim().toLowerCase().slice(0, MAX_QUERY);
  const terms = query.split(/[^a-z0-9]+/).filter((term) => term.length > 0);
  const found = forAgents(reachable)
    .filter((command) => isToolInput(command.input))
    .map((command) => ({ command, score: scoreOf(entryOf(command), query, terms) }))
    .filter((match) => match.score > 0)
    .toSorted((a, b) => b.score - a.score || a.command.id.localeCompare(b.command.id))
    .slice(0, MAX_RESULTS);
  const tools: Array<object> = [];
  for (const { command } of found) {
    const needs = levelFor[command.access];
    const compact = {
      name: toolName(command.id),
      description: command.description ?? command.title,
      ...(rank(level) < rank(needs) ? { needs } : {}),
    };
    const whole = { ...compact, inputSchema: command.input };
    if (tools.length === 0) {
      tools.push(whole);
      continue;
    }
    const next = [whole, compact].find(
      (tool) => bytesOf({ tools: [...tools, tool] }) <= MAX_RESULT_BYTES,
    );
    if (next === undefined) break;
    tools.push(next);
  }
  return { tools };
};

const decodeSearch = Schema.decodeUnknownEffect(SearchInput);
const decodeCall = Schema.decodeUnknownEffect(CallInput);

/**
 * The commands exposed to agents as MCP tools, named by their id with each `.`
 * as `_`. The list holds the commands marked `listedToAgents` that this
 * request may reach, `searchTools` and `callTool`; the rest are found with
 * `searchTools`. A call to any command exposed to agents, by its name or
 * through `callTool`, goes to `invoke`, which decides. A failed call answers
 * its one-line message as an error result.
 */
export const tools = <R>(kernel: {
  readonly list: Effect.Effect<ReadonlyArray<CommandEntry>, Failure>;
  readonly listed: Effect.Effect<ReadonlyArray<CommandEntry>, Failure, R>;
  readonly level: Effect.Effect<AccessLevel, never, R>;
  readonly invoke: (id: string, input: unknown) => Effect.Effect<unknown, Failure, R>;
}) => {
  const find = (name: string) =>
    Effect.map(kernel.list, (all) =>
      forAgents(all).find((command) => toolName(command.id) === name),
    );
  const run = (id: string, input: unknown) =>
    Effect.map(kernel.invoke(id, input), (output) => text(JSON.stringify(output)));
  const direct = (name: string, input: unknown) =>
    Effect.flatMap(find(name), (command) =>
      command === undefined ? Effect.fail(new Cause.NoSuchElementError()) : run(command.id, input),
    );
  const viaCall = (input: unknown) =>
    decodeCall(input).pipe(
      Effect.mapError(() => ({ message: `${CALL} takes a tool's name and its arguments.` })),
      Effect.flatMap(({ name, arguments: args }) =>
        Effect.flatMap(find(name.replaceAll(".", "_")), (command) =>
          command === undefined
            ? Effect.fail({ message: `No tool named ${name}. Find one with ${SEARCH}.` })
            : run(command.id, args ?? {}),
        ),
      ),
    );
  const viaSearch = (input: unknown) =>
    decodeSearch(input).pipe(
      Effect.mapError(() => ({ message: `${SEARCH} takes a query.` })),
      Effect.flatMap(({ query }) =>
        Effect.all([kernel.listed, kernel.level]).pipe(
          Effect.map(([reachable, level]) => text(JSON.stringify(search(reachable, query, level)))),
        ),
      ),
    );
  return McpServer.toolSource({
    list: Effect.map(kernel.listed, forAgents).pipe(
      Effect.map((commands) => [
        ...commands.filter((command) => command.listedToAgents === true).flatMap(toTool),
        searchTool,
        callTool,
      ]),
      Effect.mapError((error) => new McpSchema.InternalError({ message: error.message })),
    ),
    call: (name, input) =>
      (name === SEARCH
        ? viaSearch(input)
        : name === CALL
          ? viaCall(input)
          : direct(name, input)
      ).pipe(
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
