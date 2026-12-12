import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

/** An agent that speaks ACP on its standard input and output. */
export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly program: string;
  readonly arguments: ReadonlyArray<string>;
  /** Upstream's own driver for this agent, when it has one. */
  readonly driver?: "kiro" | "fx";
}

/** ACP agents Unblock offers when their program is found. */
export const KNOWN: ReadonlyArray<Agent> = [
  { id: "gemini", name: "Gemini CLI", program: "gemini", arguments: ["--experimental-acp"] },
  { id: "claude-acp", name: "Claude Agent (ACP)", program: "claude-agent-acp", arguments: [] },
  { id: "copilot", name: "GitHub Copilot CLI", program: "copilot", arguments: ["--acp"] },
  { id: "opencode", name: "OpenCode", program: "opencode", arguments: ["acp"] },
  { id: "goose", name: "Goose", program: "goose", arguments: ["acp"] },
  { id: "qwen", name: "Qwen Code", program: "qwen", arguments: ["--experimental-acp"] },
  { id: "kimi", name: "Kimi CLI", program: "kimi", arguments: ["--acp"] },
  { id: "mistral-vibe", name: "Mistral Vibe", program: "vibe-acp", arguments: [] },
  { id: "auggie", name: "Auggie", program: "auggie", arguments: ["--acp"] },
  {
    id: "kiro",
    name: "Kiro",
    program: "kiro-cli",
    arguments: ["acp", "--agent-engine=v3", "--auth-method=cli"],
    driver: "kiro",
  },
  { id: "fx", name: "fx", program: "fx", arguments: ["acp"], driver: "fx" },
];

const AgentId = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/));

export const Custom = Schema.Array(
  Schema.Struct({
    id: AgentId,
    name: Schema.String,
    program: Schema.String,
    arguments: Schema.optional(Schema.Array(Schema.String)),
  }),
);

/** A known agent with its program setting applied, and the user's own agents, which win on the same id. */
export const chosen = (
  programs: Readonly<Record<string, string>>,
  custom: typeof Custom.Type,
): ReadonlyArray<Agent & { readonly known: boolean }> => {
  const own = custom.map((agent) => ({
    id: agent.id,
    name: agent.name,
    program: agent.program,
    arguments: agent.arguments ?? [],
    known: false,
  }));
  const known = KNOWN.flatMap((agent) =>
    own.some((mine) => mine.id === agent.id)
      ? []
      : [{ ...agent, program: programs[agent.id] || agent.program, known: true }],
  );
  return [...known, ...own];
};

const runnable = (file: string) => {
  try {
    NodeFS.accessSync(file, NodeFS.constants.X_OK);
    return NodeFS.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Where `program` runs from: itself when it names a path, else the first match on PATH. */
export const locate = (program: string, path = process.env.PATH ?? "") => {
  if (program.includes("/")) return runnable(program) ? program : undefined;
  for (const folder of path.split(NodePath.delimiter)) {
    if (folder === "") continue;
    const file = NodePath.join(folder, program);
    if (runnable(file)) return file;
  }
  return undefined;
};
