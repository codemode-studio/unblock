import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const UPSTREAM_FILES = {
  wire: "apps/server/integration/WireTransferBenchmarkReport.integration.ts",
  transfer: "apps/server/integration/TransferBudgetReport.integration.ts",
  transport: "apps/server/src/orchestration-v2/ThreadTransportPerformance.test.ts",
  send: "packages/client-runtime/src/operations/commands.performance.test.ts",
  agentContext: "apps/server/src/provider/agentContextBudget.json",
} as const;

export const UPSTREAM_REF = "origin/main";

export interface WireCeiling {
  readonly wire: number;
  readonly decoded: number;
}

export type Fields = Readonly<Record<string, number>>;

export interface Upstream {
  readonly clone: string;
  readonly commit: string;
  /** Per scenario id: the remote mode's wire ceiling and the decoded ceiling. */
  readonly wire: Readonly<Record<string, WireCeiling>>;
  /** Each budget object of the transfer report by its constant's name, nested objects by `NAME.key`. */
  readonly transfer: Readonly<Record<string, Fields>>;
  readonly liveCommandEvent: number | undefined;
  readonly send: number | undefined;
  readonly agentContext: Fields;
}

const number = (text: string) => Number(text.replaceAll("_", ""));

const withoutComments = (text: string) => text.replace(/\/\/[^\n]*/g, "");

/** The text between the brace that opens after `from` and the brace that closes it. */
const braced = (text: string, from: number) => {
  const open = text.indexOf("{", from);
  if (open === -1) return undefined;
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "{") depth++;
    else if (text[at] === "}" && --depth === 0) return text.slice(open + 1, at);
  }
  return undefined;
};

/** The numeric fields at the top of an object literal's body, skipping nested objects. */
const topLevelNumbers = (body: string): Fields => {
  let flat = "";
  let depth = 0;
  for (const char of body) {
    if (char === "{") depth++;
    if (depth === 0) flat += char;
    if (char === "}") depth--;
  }
  return Object.fromEntries(
    [...flat.matchAll(/(\w+):\s*([\d_]+)\s*(?:,|$)/g)].map(([, key = "", value = ""]) => [
      key,
      number(value),
    ]),
  );
};

/** `SCENARIO_CEILINGS.remote` as wire and decoded bytes per scenario id. */
export const parseWireCeilings = (source: string): Record<string, WireCeiling> => {
  const text = withoutComments(source);
  const start = text.indexOf("const SCENARIO_CEILINGS");
  if (start === -1) return {};
  const all = braced(text, text.indexOf("=", start));
  const remoteAt = all?.search(/\bremote:\s*\{/) ?? -1;
  const remote = all === undefined || remoteAt === -1 ? undefined : braced(all, remoteAt);
  if (remote === undefined) return {};
  return Object.fromEntries(
    [
      ...remote.matchAll(
        /"([\w-]+)":\s*\{\s*totalWireBytes:\s*([\d_]+),\s*totalDecodedBytes:\s*([\d_]+)\s*\}/g,
      ),
    ].map(([, id = "", wire = "", decoded = ""]) => [
      id,
      { wire: number(wire), decoded: number(decoded) },
    ]),
  );
};

/** Every `const NAME = { … }` whose name ends in BUDGET or BUDGETS, by name, nested objects as `NAME.key`. */
export const parseBudgetObjects = (source: string): Record<string, Fields> => {
  const text = withoutComments(source);
  const found: Record<string, Fields> = {};
  for (const match of text.matchAll(/const ([A-Z_]+_BUDGETS?)\s*(?::[^=]*)?=\s*\{/g)) {
    const [, name = ""] = match;
    const body = braced(text, match.index + match[0].length - 1);
    if (body === undefined) continue;
    found[name] = topLevelNumbers(body);
    for (const nested of body.matchAll(/(\w+):\s*\{/g)) {
      const inner = braced(body, nested.index + nested[0].length - 1);
      if (inner !== undefined) found[`${name}.${nested[1]}`] = topLevelNumbers(inner);
    }
  }
  return found;
};

/** The value of `const NAME = 1_024;`. */
export const parseConstant = (source: string, name: string) => {
  const match = new RegExp(`const ${name}\\s*=\\s*([\\d_]+)\\s*;`).exec(source);
  return match?.[1] === undefined ? undefined : number(match[1]);
};

export const parseJsonNumbers = (source: string): Fields =>
  Object.fromEntries(
    Object.entries(JSON.parse(source) as Record<string, unknown>).flatMap(([key, value]) =>
      typeof value === "number" ? [[key, value]] : [],
    ),
  );

const CLONE = "refs/src/t3code";

const git = (cwd: string, args: ReadonlyArray<string>) => {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  return result.status === 0 ? result.stdout : undefined;
};

/** The reference clone in this checkout, or in the main checkout when this is a worktree of it. */
export const findClone = (repo: string) => {
  const here = path.join(repo, CLONE);
  if (fs.existsSync(here)) return here;
  const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const there = common === undefined ? undefined : path.join(path.dirname(common.trim()), CLONE);
  return there !== undefined && fs.existsSync(there) ? there : undefined;
};

/** The budgets upstream holds at `origin/main` of the reference clone, read without changing it. */
export const readUpstream = (repo: string): Upstream | undefined => {
  const clone = findClone(repo);
  if (clone === undefined) return undefined;
  const commit = git(clone, ["rev-parse", UPSTREAM_REF])?.trim();
  if (commit === undefined) return undefined;
  const show = (file: string) => git(clone, ["show", `${commit}:${file}`]) ?? "";
  const agentContext = show(UPSTREAM_FILES.agentContext);
  return {
    clone,
    commit,
    wire: parseWireCeilings(show(UPSTREAM_FILES.wire)),
    transfer: parseBudgetObjects(show(UPSTREAM_FILES.transfer)),
    liveCommandEvent: parseConstant(
      show(UPSTREAM_FILES.transport),
      "MAX_PROJECTED_COMMAND_EVENT_RPC_JSON_BYTES",
    ),
    send: parseConstant(show(UPSTREAM_FILES.send), "MAX_CURRENT_SEND_RPC_JSON_BYTES"),
    agentContext: agentContext === "" ? {} : parseJsonNumbers(agentContext),
  };
};
