import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NonNegativeInt } from "@unblock/orchestration-contracts";
import * as Schema from "effect/Schema";

export const Group = Schema.Literals(["tools", "conversation", "setup"]);
export type Group = typeof Group.Type;

const Item = Schema.Struct({
  name: Schema.String,
  tokens: NonNegativeInt,
  path: Schema.optional(Schema.String),
});

/** One thing that fills an agent's context, with the largest of what it is made of. */
export const Part = Schema.Struct({
  id: Schema.String,
  group: Group,
  name: Schema.String,
  tokens: NonNegativeInt,
  items: Schema.optional(Schema.Array(Item)),
  more: Schema.optional(NonNegativeInt).annotate({
    description: "How many smaller items are left out of items.",
  }),
});
export type Part = typeof Part.Type;

/** The session a thread's agent works in, and how full it last said its context was. */
export interface Session {
  readonly sessionId: string;
  readonly folder: string | null;
  readonly usedTokens: number;
}

/** The parts every agent has, so that they are named alike. */
export const KNOWN = {
  replies: { group: "conversation", name: "Replies" },
  thinking: { group: "conversation", name: "Thinking" },
  messages: { group: "conversation", name: "Your messages" },
  attachments: { group: "conversation", name: "Attachments" },
  summary: { group: "conversation", name: "Summary" },
  notices: { group: "conversation", name: "Notices" },
  skills: { group: "setup", name: "Skills" },
  memory: { group: "setup", name: "Memory files" },
  mcp: { group: "setup", name: "MCP servers" },
  tools: { group: "setup", name: "System tools" },
  agents: { group: "setup", name: "Agents" },
  prompt: { group: "setup", name: "System prompt" },
  rest: { group: "setup", name: "Other" },
} as const satisfies Record<string, { readonly group: Group; readonly name: string }>;

const SKILL_LIST = "Names and descriptions";
const ITEMS_MOST = 12;

/** Tokens estimated from text, or known, such as an image's or what a provider counted. */
export type Size = { readonly text: string } | { readonly tokens: number };

const CHARACTERS_PER_TOKEN = 4;
/** Commands, code and JSON take more tokens than prose. */
const CALL_CHARACTERS_PER_TOKEN = 3.5;
/** How much denser than that text can be; what is missing past it is something the transcript leaves out. */
const DENSEST = 1.4;

export const imageTokens = (size: { width: number; height: number } | undefined) =>
  size === undefined ? 1_600 : Math.min(4_784, (size.width * size.height) / 750);

const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,/;

/** The size a PNG, JPEG, GIF or WebP says it has in its first bytes. */
export const imageSize = (source: string) => {
  const bytes = Buffer.from(source.replace(DATA_IMAGE, "").slice(0, 87_380), "base64");
  if (bytes.length < 30) return undefined;
  if (bytes.readUInt32BE(0) === 0x89504e47)
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.toString("latin1", 0, 3) === "GIF")
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes.toString("latin1", 8, 12) === "WEBP") {
    const kind = bytes.toString("latin1", 12, 16);
    if (kind === "VP8X")
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    if (kind === "VP8 ")
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    return undefined;
  }
  if (bytes.readUInt16BE(0) !== 0xffd8) return undefined;
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff;) {
    const marker = bytes[at + 1] ?? 0;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
};

type Known = keyof typeof KNOWN;

interface Sum {
  known: number;
  estimated: number;
  path?: string | undefined;
}

export interface Named {
  readonly name: string;
  readonly path?: string | undefined;
}

const grow = (sum: Sum, size: Size, perToken: number) => {
  if ("tokens" in size) sum.known += size.tokens;
  else sum.estimated += size.text.length / perToken;
};

/** Adds up what fills a context while its transcript is read. */
export const tally = () => {
  const parts = new Map<
    string,
    Sum & {
      readonly group: Group;
      readonly name: string;
      readonly items: Map<string, Sum>;
    }
  >();
  const put = (
    id: string,
    about: { readonly group: Group; readonly name: string },
    size: Size,
    item?: Named,
  ) => {
    const part = parts.get(id) ?? { ...about, known: 0, estimated: 0, items: new Map() };
    parts.set(id, part);
    const perToken = part.group === "tools" ? CALL_CHARACTERS_PER_TOKEN : CHARACTERS_PER_TOKEN;
    grow(part, size, perToken);
    if (item === undefined || item.name === "") return;
    const sum = part.items.get(item.name) ?? { known: 0, estimated: 0 };
    sum.path ??= item.path;
    part.items.set(item.name, sum);
    grow(sum, size, perToken);
  };
  const add = (id: Known, size: Size, item?: Named) => put(id, KNOWN[id], size, item);
  return {
    add,
    called: (name: string, size: Size, item?: Named) =>
      put(`tool:${name}`, { group: "tools", name }, size, item),
    skillList: (listed: string) => add("skills", { text: listed }, { name: SKILL_LIST }),
    /** A tool the agent is told about, under its MCP server when it has one. */
    told: (name: string, about: string) => {
      const server = mcpServer(name);
      add(server === undefined ? "tools" : "mcp", { text: about }, { name: server ?? name });
    },
    /** The parts, with what was estimated from text scaled to add up to the `measured` tokens. */
    parts: (measured: number): ReadonlyArray<Part> => {
      const all = [...parts.values()];
      const known = all.reduce((sum, part) => sum + part.known, 0);
      const estimated = all.reduce((sum, part) => sum + part.estimated, 0);
      const fits = known <= measured;
      const density = !fits || estimated === 0 ? 0 : (measured - known) / estimated;
      if (density > DENSEST)
        add("rest", { tokens: Math.round(measured - known - estimated * DENSEST) });
      const tokensOf = (sum: Sum) =>
        fits
          ? Math.round(sum.known + sum.estimated * Math.min(density, DENSEST))
          : Math.round((sum.known + sum.estimated) * (measured / (known + estimated)));
      return [...parts]
        .map(([id, { group, name, items, ...sum }]): Part => {
          const largest = [...items]
            .map(([called, item]) => ({
              name: called,
              tokens: tokensOf(item),
              ...(item.path === undefined ? {} : { path: item.path }),
            }))
            .toSorted((a, b) => b.tokens - a.tokens);
          const more = largest.length - ITEMS_MOST;
          return {
            id,
            group,
            name,
            tokens: tokensOf(sum),
            ...(largest.length === 0 ? {} : { items: largest.slice(0, ITEMS_MOST) }),
            ...(more > 0 ? { more } : {}),
          };
        })
        .filter(({ tokens }) => tokens > 0)
        .toSorted((a, b) => b.tokens - a.tokens);
    },
  };
};

export const mcpServer = (tool: string) => /^mcp__(.+?)__/.exec(tool)?.[1];

const BLOCK = 4 * 1024 * 1024;
const READ_MOST = 64 * 1024 * 1024;

/**
 * The lines of the file at `path` from the last one that `starts` a context, read back from its
 * end; all of them when none does. Undefined when that start is further back than is read.
 */
export const linesSince = async (path: string, starts: (line: string) => boolean) => {
  const file = await NodeFS.open(path);
  try {
    let at = (await file.stat()).size;
    let rest: Array<Buffer> = [];
    const found: Array<string> = [];
    for (let read = 0; at > 0;) {
      if (read >= READ_MOST) return undefined;
      const size = Math.min(BLOCK, at);
      at -= size;
      read += size;
      const block = Buffer.allocUnsafe(size);
      let filled = 0;
      while (filled < size) {
        const { bytesRead } = await file.read(block, filled, size - filled, at + filled);
        if (bytesRead === 0) return undefined;
        filled += bytesRead;
      }
      const first = at === 0 ? 0 : block.indexOf(10) + 1;
      if (at > 0 && first === 0) {
        rest.unshift(block);
        continue;
      }
      const lines = Buffer.concat([block.subarray(first), ...rest])
        .toString("utf8")
        .split("\n");
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index] ?? "";
        if (line === "") continue;
        found.push(line);
        if (starts(line)) return found.toReversed();
      }
      rest = [block.subarray(0, first)];
    }
    return found.toReversed();
  } finally {
    await file.close();
  }
};

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const list = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.map(record) : [];
export const text = (value: unknown) => (typeof value === "string" ? value : "");
const PARSED_AT_ONCE = 2 * 1024 * 1024;

/** Each line's record, parsed a part at a time so that a long transcript holds up nothing else. */
export const parsed = async (lines: ReadonlyArray<string>) => {
  const records: Array<Record<string, unknown>> = [];
  let done = 0;
  for (const line of lines) {
    try {
      records.push(record(JSON.parse(line)));
    } catch {
      continue;
    }
    done += line.length;
    if (done < PARSED_AT_ONCE) continue;
    done = 0;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return records;
};

const LABEL_MOST = 120;

/** `path` as a person writes it: from the thread's folder, or from home. */
export const shownPath = (path: string, folder: string | null) => {
  const under = (root: string) => path.startsWith(root + NodePath.sep);
  if (folder !== null && under(folder)) return path.slice(folder.length + 1);
  const home = NodeOS.homedir();
  return under(home) ? "~" + path.slice(home.length) : path;
};

/** What a tool call was for: the file, command or search its input names. */
export const callFor = (
  input: Record<string, unknown>,
  folder: string | null,
): Named | undefined => {
  const path = text(input.file_path) || text(input.path);
  if (path !== "") return { name: shownPath(path, folder), path };
  const said = ["command", "cmd", "pattern", "query", "url", "description"]
    .map((key) => (Array.isArray(input[key]) ? input[key].join(" ") : text(input[key])))
    .find((value) => value !== "");
  const name = said
    ?.trim()
    .replace(/^cd\s+\S+\s*(?:&&|;|\n)\s*/, "")
    .split("\n", 1)[0]
    ?.slice(0, LABEL_MOST);
  return name ? { name } : undefined;
};
