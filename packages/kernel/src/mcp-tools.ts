import { type AccessLevel, rank } from "@unblock/contracts/caller";
import type { CommandEntry } from "@unblock/contracts/command";
import { Command } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { needs as levelFor } from "./commands.ts";

/** What every transport of the kernel's MCP server says about itself. */
export const server = {
  name: "un",
  version: "0.0.0",
  protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
} as const;

/** The header a client sends to be listed a few tools and search for the rest. */
export const EXPOSURE_HEADER = "un-tool-exposure";

export const asksShortList = (value: string | undefined) => {
  const mode = value?.trim();
  return mode === "deferred" || mode === "deferred-proxy";
};

/** The header a client sends, with tool names separated by commas, to be listed only those. */
export const NAMED_TOOLS_HEADER = "un-direct-tools";

export const namedTools = (value: string | undefined) => {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length === 0 ? undefined : new Set(names);
};

export const SEARCH = "searchTools";
export const CALL = "callTool";

const MAX_RESULTS = 8;
const MAX_RESULT_BYTES = 8_000;
const MAX_QUERY = 200;

interface Failure {
  readonly message: string;
}

const isToolInput = Schema.is(McpSchema.ToolJson);

const text = (value: string, isError = false) =>
  new McpSchema.CallToolResult({ content: [{ type: "text", text: value }], isError });

const toolCache = new WeakMap<CommandEntry, McpSchema.Tool | null>();

const toToolCached = (command: CommandEntry): McpSchema.Tool | null => {
  const known = toolCache.get(command);
  if (known !== undefined) return known;
  const built = isToolInput(command.input)
    ? new McpSchema.Tool({
        name: Command.toolName(command.id),
        title: command.title,
        description: command.description,
        inputSchema: command.input,
      })
    : null;
  toolCache.set(command, built);
  return built;
};

interface CachedCommandList {
  readonly agentCommands: ReadonlyArray<CommandEntry>;
  readonly byToolName: ReadonlyMap<string, CommandEntry>;
  fullTools?: ReadonlyArray<McpSchema.Tool>;
  shortTools?: ReadonlyArray<McpSchema.Tool>;
}

const listCache = new WeakMap<ReadonlyArray<CommandEntry>, CachedCommandList>();

const cachedList = (all: ReadonlyArray<CommandEntry>): CachedCommandList => {
  let entry = listCache.get(all);
  if (entry === undefined) {
    const agentCommands: Array<CommandEntry> = [];
    const byToolName = new Map<string, CommandEntry>();
    for (let i = 0; i < all.length; i++) {
      const command = all[i]!;
      if (!command.expose.includes("agent")) continue;
      agentCommands.push(command);
      const name = Command.toolName(command.id);
      if (!byToolName.has(name)) byToolName.set(name, command);
    }
    entry = { agentCommands, byToolName };
    listCache.set(all, entry);
  }
  return entry;
};

const buildTools = (commands: ReadonlyArray<CommandEntry>) => {
  const out: Array<McpSchema.Tool> = [];
  for (let i = 0; i < commands.length; i++) {
    const tool = toToolCached(commands[i]!);
    if (tool !== null) out.push(tool);
  }
  return out;
};

const forAgents = (all: ReadonlyArray<CommandEntry>) => cachedList(all).agentCommands;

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

const STOP_WORDS: ReadonlySet<string> = new Set([
  "and",
  "all",
  "any",
  "are",
  "for",
  "from",
  "how",
  "into",
  "its",
  "new",
  "one",
  "some",
  "that",
  "the",
  "this",
  "tool",
  "use",
  "what",
  "with",
  "you",
  "your",
]);

const MAX_ECHO = 200;

const stem = (word: string) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word);

const wordsOf = (value: string) =>
  value
    .split(/(?<=[a-z0-9])(?=[A-Z])|[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => stem(word.toLowerCase()));

interface Indexed {
  readonly name: string;
  readonly id: string;
  readonly words: ReadonlySet<string>;
  readonly textWords: ReadonlySet<string>;
  readonly text: string;
}

const indexed = new WeakMap<CommandEntry, Indexed>();

const entryOf = (command: CommandEntry) => {
  const known = indexed.get(command);
  if (known !== undefined) return known;
  const described = `${command.title} ${command.description ?? ""}`;
  const entry: Indexed = {
    name: Command.toolName(command.id).toLowerCase(),
    id: command.id.toLowerCase(),
    words: new Set(wordsOf(command.id)),
    textWords: new Set(wordsOf(described)),
    text: described.toLowerCase(),
  };
  indexed.set(command, entry);
  return entry;
};

const scoreOf = (entry: Indexed, terms: ReadonlyArray<string>) => {
  let score = 0;
  let matched = 0;
  for (const term of terms) {
    const before = score;
    if (entry.words.has(term)) score += 10;
    else if (entry.name.includes(term)) score += 4;
    if (entry.textWords.has(term)) score += 2;
    else if (entry.text.includes(term)) score += 1;
    if (score > before) matched += 1;
  }
  return { score, matched };
};

const ACCESS_ORDER = ["read", "write", "destructive", "admin"];

const encoder = new TextEncoder();
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

const noMatch = (query: string) =>
  `No tool matches "${query}". Search by what the tool does, such as {"query":"list threads"}, or by its exact name.`;

const NO_SCHEMA = `Search a tool's exact name for the input schema left out here.`;

const search = (reachable: ReadonlyArray<CommandEntry>, rawQuery: string, level: AccessLevel) => {
  const query = rawQuery.trim().toLowerCase().slice(0, MAX_QUERY);
  const candidates = forAgents(reachable).filter((command) => isToolInput(command.input));
  const exact = candidates.find((command) => {
    const entry = entryOf(command);
    return query === entry.name || query === entry.id;
  });
  const terms = query
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 3 && !STOP_WORDS.has(term))
    .map(stem);
  const found =
    exact !== undefined
      ? [exact]
      : candidates
          .map((command) => {
            const { score, matched } = scoreOf(entryOf(command), terms);
            return { command, score, matched, above: rank(level) < rank(levelFor[command.access]) };
          })
          .filter((match) => match.score > 0)
          .toSorted(
            (a, b) =>
              Number(a.above) - Number(b.above) ||
              b.matched - a.matched ||
              b.score - a.score ||
              Number(b.command.listedToAgents === true) -
                Number(a.command.listedToAgents === true) ||
              ACCESS_ORDER.indexOf(a.command.access) - ACCESS_ORDER.indexOf(b.command.access) ||
              a.command.id.length - b.command.id.length ||
              a.command.id.localeCompare(b.command.id),
          )
          .slice(0, MAX_RESULTS)
          .map((match) => match.command);
  if (found.length === 0) return noMatch(query);
  const tools: Array<object> = [];
  for (const command of found) {
    const needs = levelFor[command.access];
    const compact = {
      name: Command.toolName(command.id),
      description: command.description ?? command.title,
      ...(rank(level) < rank(needs) ? { needs } : {}),
    };
    const next = [{ ...compact, inputSchema: command.input }, compact].find(
      (tool) => bytesOf({ tools: [...tools, tool], note: NO_SCHEMA }) <= MAX_RESULT_BYTES,
    );
    if (next !== undefined) {
      tools.push(next);
      continue;
    }
    if (tools.length === 0) {
      tools.push({
        ...compact,
        description: `${compact.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
      });
    }
    break;
  }
  const partial = exact === undefined && tools.some((tool) => !("inputSchema" in tool));
  return JSON.stringify(partial ? { tools, note: NO_SCHEMA } : { tools });
};

const decodeSearch = Schema.decodeUnknownEffect(SearchInput);
const decodeCall = Schema.decodeUnknownEffect(CallInput);

/**
 * The commands exposed to agents as MCP tools, named by their id with each `.`
 * as `_`. A request that asks for the short list (`short`) is listed the
 * commands marked `listedToAgents` it may reach, `searchTools` and
 * `callTool`, and finds the rest with `searchTools`; one that names tools (`named`) is listed
 * only those it may reach; any other is listed every command it may reach. A call to any command exposed to agents, by its name
 * or through `callTool`, goes to `invoke`, which decides. A failed call
 * answers its one-line message as an error result.
 */
export const tools = <R>(kernel: {
  readonly list: Effect.Effect<ReadonlyArray<CommandEntry>, Failure, R>;
  readonly listed: Effect.Effect<ReadonlyArray<CommandEntry>, Failure, R>;
  readonly level: Effect.Effect<AccessLevel, never, R>;
  readonly short: Effect.Effect<boolean, never, R>;
  readonly named?: Effect.Effect<ReadonlySet<string> | undefined, never, R>;
  readonly invoke: (id: string, input: unknown) => Effect.Effect<unknown, Failure, R>;
}) => {
  const find = (name: string) =>
    Effect.map(kernel.list, (all) => cachedList(all).byToolName.get(name));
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
            ? Effect.fail({
                message: `No tool named ${name.slice(0, MAX_ECHO)}. Find one with ${SEARCH}.`,
              })
            : run(command.id, args ?? {}),
        ),
      ),
    );
  const viaSearch = (input: unknown) =>
    decodeSearch(input).pipe(
      Effect.mapError(() => ({ message: `${SEARCH} takes a query.` })),
      Effect.flatMap(({ query }) =>
        Effect.all([kernel.listed, kernel.level]).pipe(
          Effect.map(([reachable, level]) => text(search(reachable, query, level))),
        ),
      ),
    );
  return McpServer.toolSource({
    list: Effect.all([kernel.listed, kernel.short, kernel.named ?? Effect.succeed(undefined)]).pipe(
      Effect.map(([all, short, named]) => {
        const cached = cachedList(all);
        if (named !== undefined) {
          const out: Array<McpSchema.Tool> = [];
          for (const name of named) {
            const command = cached.byToolName.get(name);
            if (command === undefined) continue;
            const tool = toToolCached(command);
            if (tool !== null) out.push(tool);
          }
          return out;
        }
        if (short) {
          cached.shortTools ??= [
            ...buildTools(
              cached.agentCommands.filter((command) => command.listedToAgents === true),
            ),
            searchTool,
            callTool,
          ];
          return cached.shortTools;
        }
        cached.fullTools ??= buildTools(cached.agentCommands);
        return cached.fullTools;
      }),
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
