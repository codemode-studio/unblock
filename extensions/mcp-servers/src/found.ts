// Where each agent keeps its servers, and the shapes of those files, follow T3 Code
// (apps/server/src/mcp/AgentMcpServers.ts).
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { seemsSecret } from "@unblock/extension-sync/secrets";
import * as Provider from "@unblock/extension-threads/provider";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Servers from "./servers.ts";
import * as Toml from "./toml.ts";

/** A value as a file gives it: what to store, or undefined for a variable that isn't set here. */
type Values = Readonly<Record<string, string | undefined>>;

interface Stated {
  readonly name: string;
  /** The folder of the one project it is for. */
  readonly folder?: string;
  readonly isOff: boolean;
  readonly reached:
    | { readonly command: string; readonly args: ReadonlyArray<string>; readonly env: Values }
    | { readonly url: string; readonly headers: Values }
    | { readonly refused: string };
}

type Entry = Readonly<Record<string, unknown>>;
type Environment = Readonly<Record<string, string | undefined>>;
type Reader = (text: string, environment: Environment) => ReadonlyArray<Stated>;

const isEntry = (value: unknown): value is Entry =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
const entriesOf = (value: unknown) => (isEntry(value) ? Object.entries(value) : []);
const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const REFERENCE = /\$\{(?:env:)?([A-Za-z_]\w*)(?::-([^}]*))?\}/g;

/** `text` with its `${NAME}` and `${NAME:-default}` replaced, unless one isn't set here. */
const filled = (text: string, environment: Environment) => {
  let isWhole = true;
  const full = text.replace(REFERENCE, (_, name: string, fallback: string | undefined) => {
    const value = environment[name] || fallback;
    if (value === undefined) isWhole = false;
    return value ?? "";
  });
  return isWhole ? full : undefined;
};

const valuesOf = (value: unknown, read: (text: string) => string | undefined): Values =>
  Object.fromEntries(
    entriesOf(value).flatMap(([name, text]) =>
      typeof text === "string" && text !== "" ? [[name.trim(), read(text)]] : [],
    ),
  );

const argumentsOf = (entry: Entry) => listOf(entry.args).filter((each) => typeof each === "string");

/** The `mcpServers` most agents share. */
const jsonServer = (
  name: string,
  entry: Entry,
  environment: Environment,
  folder?: string,
): ReadonlyArray<Stated> => {
  const read = (text: string) => filled(text, environment);
  const common = {
    name,
    ...(folder === undefined ? {} : { folder }),
    isOff: "enabled" in entry ? entry.enabled === false : entry.disabled === true,
  };
  const command = textOf(entry.command);
  if (command !== undefined) {
    const env = valuesOf(entry.env, read);
    return [{ ...common, reached: { command, args: argumentsOf(entry), env } }];
  }
  const url = textOf(entry.url) ?? textOf(entry.serverUrl) ?? textOf(entry.httpUrl);
  if (url === undefined) return [];
  const type = textOf(entry.type) ?? textOf(entry.transport);
  if (type === "sse" || type === "ws") {
    return [
      { ...common, reached: { refused: `Unblock doesn’t use ${type.toUpperCase()} servers` } },
    ];
  }
  return [{ ...common, reached: { url, headers: valuesOf(entry.headers, read) } }];
};

const jsonServers = (servers: unknown, environment: Environment, folder?: string) =>
  entriesOf(servers).flatMap(([name, entry]) =>
    isEntry(entry) ? jsonServer(name, entry, environment, folder) : [],
  );

const TEXT_OR_COMMENT = /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const TEXT_OR_LAST_COMMA = /("(?:[^"\\]|\\.)*")|,(?=\s*[\]}])/g;

/** JSON as agents write it, with comments and a comma after the last of a list. */
const json = (text: string): unknown =>
  JSON.parse(text.replace(TEXT_OR_COMMENT, "$1").replace(TEXT_OR_LAST_COMMA, "$1"));

const inJson: Reader = (text, environment) => {
  const file = json(text);
  return isEntry(file) ? jsonServers(file.mcpServers, environment) : [];
};

/** Claude Code's own file has a person's servers, then those of each project. */
const inClaude: Reader = (text, environment) => {
  const file = json(text);
  if (!isEntry(file)) return [];
  return [
    ...jsonServers(file.mcpServers, environment),
    ...entriesOf(file.projects).flatMap(([folder, project]) =>
      isEntry(project) ? jsonServers(project.mcpServers, environment, folder) : [],
    ),
  ];
};

/** Codex takes a value as it is written, and names those to take from its environment apart. */
const inCodex: Reader = (text, environment) => {
  const fromHere = (variable: string) => environment[variable] || undefined;
  return entriesOf(Toml.parse(text).mcp_servers).flatMap(([name, entry]): ReadonlyArray<Stated> => {
    if (!isEntry(entry)) return [];
    const common = { name, isOff: entry.enabled === false };
    const command = textOf(entry.command);
    if (command !== undefined) {
      const passed = listOf(entry.env_vars).flatMap(
        (each) => textOf(isEntry(each) ? each.name : each) ?? [],
      );
      const env = {
        ...Object.fromEntries(passed.map((variable) => [variable, fromHere(variable)])),
        ...valuesOf(entry.env, String),
      };
      return [{ ...common, reached: { command, args: argumentsOf(entry), env } }];
    }
    const url = textOf(entry.url);
    if (url === undefined) return [];
    const bearer = textOf(entry.bearer_token_env_var);
    const token = bearer === undefined ? undefined : fromHere(bearer);
    const headers = {
      ...(bearer === undefined
        ? {}
        : { Authorization: token === undefined ? undefined : `Bearer ${token}` }),
      ...valuesOf(entry.env_http_headers, fromHere),
      ...valuesOf(entry.http_headers, String),
    };
    return [{ ...common, reached: { url, headers } }];
  });
};

/** Grok writes tables as Codex does, and in them what the others write in JSON. */
const inGrok: Reader = (text, environment) =>
  entriesOf(Toml.parse(text).mcp_servers).flatMap(([name, entry]) => {
    if (!isEntry(entry)) return [];
    const bearer = textOf(entry.bearer_token_env_var);
    const headers = {
      ...(bearer === undefined ? {} : { Authorization: `Bearer \${${bearer}}` }),
      ...(isEntry(entry.headers) ? entry.headers : {}),
    };
    return jsonServer(name, { ...entry, headers }, environment);
  });

interface Agent {
  readonly title: string;
  readonly files: (folder: string | undefined) => ReadonlyArray<readonly [string, Reader]>;
}

/** The agents Unblock runs that keep servers in a file, by driver. Each file is where it looks. */
const agentsAt = (home: string, environment: Environment) => {
  const at = (folder: string | undefined, variable: string, usual: string) =>
    folder ?? textOf(environment[variable]) ?? NodePath.join(home, usual);
  const agents: Readonly<Record<string, Agent>> = {
    claudeAgent: {
      title: "Claude Code",
      // Left to itself, Claude Code keeps this file beside its folder, not in it.
      files: (folder) => [
        [NodePath.join(at(folder, "CLAUDE_CONFIG_DIR", ""), ".claude.json"), inClaude],
      ],
    },
    codex: {
      title: "Codex",
      files: (folder) => [
        [NodePath.join(at(folder, "CODEX_HOME", ".codex"), "config.toml"), inCodex],
      ],
    },
    antigravity: {
      title: "Antigravity",
      files: (folder) =>
        ["config", "antigravity"].map((part) => [
          NodePath.join(at(folder, "GEMINI_HOME", ".gemini"), part, "mcp_config.json"),
          inJson,
        ]),
    },
    grok: {
      title: "Grok",
      files: (folder) => [
        [NodePath.join(at(folder, "GROK_HOME", ".grok"), "config.toml"), inGrok],
        [NodePath.join(home, ".cursor/mcp.json"), inJson],
      ],
    },
    copilot: {
      title: "GitHub Copilot",
      files: () => [
        [NodePath.join(at(undefined, "COPILOT_HOME", ".copilot"), "mcp-config.json"), inJson],
      ],
    },
    kiro: {
      title: "Kiro",
      files: () => [[NodePath.join(home, ".kiro/settings/mcp.json"), inJson]],
    },
    fx: {
      title: "fx",
      files: () => [[NodePath.join(at(undefined, "FX_HOME", ".fx"), "mcp.json"), inJson]],
    },
  };
  return agents;
};

const asSecrets = (values: Values, isKept: (name: string) => boolean = () => true) =>
  Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) =>
      isKept(name) ? [[name, { secret: value ?? Servers.STORED }]] : [],
    ),
  );

const decode = Schema.decodeUnknownOption(Servers.ServerInput);

const HAS_SECRET =
  "Its command has a secret or a variable in it. Add it with the secret as an environment variable";

/** What importing it saves, or why it can't be imported. Never says a value. */
const inputOf = (name: string, stated: Stated, environment: Environment) => {
  const { reached, isOff, folder } = stated;
  if ("refused" in reached) return { problem: reached.refused };
  const common = { name, enabled: !isOff && folder === undefined };
  let input: unknown;
  if ("command" in reached) {
    const line = [reached.command, ...reached.args].join(" ");
    if (line.includes("${") || seemsSecret(line)) return { problem: HAS_SECRET };
    input = {
      ...common,
      command: reached.command,
      args: reached.args,
      env: asSecrets(reached.env),
    };
  } else {
    const url = filled(reached.url, environment);
    if (url === undefined) return { problem: "Its address has a variable that isn’t set here" };
    if (Servers.urlProblem(url, true) !== undefined) {
      return { problem: "Unblock doesn’t use this kind of address" };
    }
    const isSecret = url !== reached.url || new URL(url).search !== "" || seemsSecret(url);
    input = {
      ...common,
      url: isSecret ? { secret: url } : url,
      headers: asSecrets(reached.headers, Servers.isSendable),
    };
  }
  return Option.match(decode(input), {
    onNone: () => ({ problem: "Unblock can’t keep one of its settings" }),
    onSome: (decoded) => ({ input: decoded }),
  });
};

/** A name of ours for a server an agent calls `name`, which none of `taken` has. */
const nameFor = (name: string, taken: ReadonlySet<string>) => {
  const plain = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "")
    .slice(0, 48);
  const base = plain === "" ? "server" : plain;
  for (let count = 1; ; count += 1) {
    const end = count === 1 ? "" : `-${count}`;
    const candidate = base.slice(0, 48 - end.length) + end;
    if (!taken.has(candidate)) return candidate;
  }
};

const shownFolder = (folder: string, home: string) =>
  folder === home || folder.startsWith(home + NodePath.sep)
    ? `~${folder.slice(home.length)}`
    : folder;

const KEY = NodeCrypto.randomBytes(32);
/** Tells values apart for this kernel only, so nobody can work one out from it. */
const digest = (value: unknown) =>
  NodeCrypto.createHmac("sha256", KEY).update(JSON.stringify(value)).digest("base64url");

const statedIn = (reader: Reader, text: string, environment: Environment) => {
  try {
    return reader(text, environment);
  } catch {
    return [];
  }
};

export interface Found {
  /** Names it as the file has it now, values included, so a changed one is another. */
  readonly id: string;
  readonly agent: string;
  readonly name: string;
  readonly command?: string;
  readonly origin?: string;
  readonly folder?: string;
  /** Our server that is reached the same way. */
  readonly imported?: string;
  /** Why it can't be imported, when it has no `input`. */
  readonly problem?: string;
  readonly input?: typeof Servers.ServerInput.Type;
}

/**
 * Every server the agents' files name, as it would be imported beside those of `store`. The files
 * are only ever read, and a value in one goes nowhere but into `input`, to be stored.
 */
export const list = Effect.fnUntraced(function* (store: Servers.ServerStore) {
  const [home, environment] = [NodeOS.homedir(), process.env];
  const agents = agentsAt(home, environment);
  const accounts = (yield* ExtensionPoint.contributions(Provider.point)).flatMap(
    ({ descriptor: { driver, signIn } }) => {
      const folder = textOf(signIn?.folder)?.replace(/^~(?=$|\/)/, () => home);
      return folder === undefined ? [] : [{ driver, folder }];
    },
  );
  const files = Object.entries(agents).flatMap(([driver, agent]) =>
    [undefined, ...accounts.filter((each) => each.driver === driver).map(({ folder }) => folder)]
      .flatMap(agent.files)
      .map(([file, reader]) => ({ agent, file, reader })),
  );

  const ours = yield* store.all;
  const reachedBy = new Map<string, string>();
  for (const server of ours) {
    const kind = Servers.kindOf(server);
    if (kind?.kind === "program") {
      reachedBy.set(JSON.stringify([kind.command, ...server.args]), server.name);
    } else if (kind?.kind === "http") {
      const at = yield* Effect.option(store.address(server, kind.url));
      if (Option.isSome(at)) reachedBy.set(new URL(at.value.url).href, server.name);
    }
  }
  const taken = new Set(ours.map(({ name }) => name));
  const found = new Map<string, Found>();
  for (const { agent, file, reader } of files) {
    const text = yield* Effect.promise(() => NodeFS.readFile(file, "utf8").catch(() => undefined));
    if (text === undefined) continue;
    for (const stated of statedIn(reader, text, environment)) {
      const made = inputOf(nameFor(stated.name, taken), stated, environment);
      const input = "input" in made ? made.input : undefined;
      const url = typeof input?.url === "object" ? input.url.secret : input?.url;
      const program =
        input?.command === undefined ? undefined : [input.command, ...(input.args ?? [])];
      const imported = reachedBy.get(
        url === undefined ? JSON.stringify(program) : new URL(url).href,
      );
      const id = digest([agent.title, stated]);
      found.set(id, {
        id,
        agent: agent.title,
        name: stated.name,
        ...(program === undefined ? {} : { command: program.join(" ") }),
        ...(url === undefined ? {} : { origin: new URL(url).origin }),
        ...(stated.folder === undefined ? {} : { folder: shownFolder(stated.folder, home) }),
        ...(imported === undefined ? {} : { imported }),
        ...made,
      });
    }
  }
  return [...found.values()];
});
