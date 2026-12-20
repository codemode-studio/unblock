import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Schema from "effect/Schema";

/** An agent that speaks ACP on its standard input and output. */
export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly program: string;
  readonly arguments: ReadonlyArray<string>;
  readonly description?: string;
  readonly accentColor?: string;
  /** Upstream's own driver for this agent, when it has one. */
  readonly driver?: "kiro" | "fx";
}

/**
 * ACP agents Unblock lists when their program is found and runs once they are turned on. Each
 * one's arguments are the ACP registry's (cdn.agentclientprotocol.com/registry/v1), or for Kiro
 * and fx upstream's own driver's.
 */
export const KNOWN: ReadonlyArray<Agent> = [
  {
    id: "gemini",
    name: "Gemini CLI",
    description: "Google's open-source terminal agent over ACP",
    program: "gemini",
    arguments: ["--acp"],
  },
  {
    id: "claude-acp",
    name: "Claude Agent (ACP)",
    description: "ACP wrapper for Anthropic's Claude Agent",
    program: "claude-agent-acp",
    arguments: [],
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    description: "GitHub's AI coding agent in your terminal",
    program: "copilot",
    arguments: ["--acp"],
  },
  {
    id: "opencode",
    name: "OpenCode",
    description: "Open-source AI coding agent over ACP",
    program: "opencode",
    arguments: ["acp"],
  },
  {
    id: "goose",
    name: "Goose",
    description: "Extensible open-source developer agent by Block",
    program: "goose",
    arguments: ["acp"],
  },
  {
    id: "qwen",
    name: "Qwen Code",
    description: "Alibaba's Qwen coding agent with native ACP",
    program: "qwen",
    arguments: ["--acp", "--experimental-skills"],
  },
  {
    id: "kimi",
    name: "Kimi CLI",
    description: "Moonshot AI's Kimi terminal agent over ACP",
    program: "kimi",
    arguments: ["acp"],
  },
  {
    id: "mistral-vibe",
    name: "Mistral Vibe",
    description: "Mistral AI's coding agent over ACP",
    program: "vibe-acp",
    arguments: [],
  },
  {
    id: "auggie",
    name: "Auggie",
    description: "Augment Code's agent backed by codebase context",
    program: "auggie",
    arguments: ["--acp"],
  },
  {
    id: "kiro",
    name: "Kiro",
    description: "AWS Kiro CLI coding agent",
    program: "kiro-cli",
    arguments: ["acp", "--agent-engine=v3", "--auth-method=cli"],
    driver: "kiro",
  },
  {
    id: "fx",
    name: "fx",
    description: "fx coding agent over ACP",
    program: "fx",
    arguments: ["acp"],
    driver: "fx",
  },
];

const AgentId = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/));

export const Custom = Schema.Array(
  Schema.Struct({
    id: AgentId,
    name: Schema.String,
    program: Schema.String,
    arguments: Schema.optional(Schema.Array(Schema.String)),
    description: Schema.optional(Schema.String),
    accentColor: Schema.optional(Schema.String),
  }),
);

export interface Chosen extends Agent {
  readonly known: boolean;
  /** Whether its program may be started: a known agent once it is turned on, the user's own always. */
  readonly on: boolean;
}

/**
 * The known agents with their program setting applied and whether each is on, and the user's own
 * agents, which win on the same id.
 */
export const chosen = (
  programs: Readonly<Record<string, string>>,
  enabled: ReadonlyArray<string>,
  custom: typeof Custom.Type,
): ReadonlyArray<Chosen> => {
  const seenOwn = new Set<string>();
  const own: Array<Chosen> = [];
  for (const agent of custom) {
    if (seenOwn.has(agent.id)) continue;
    seenOwn.add(agent.id);
    const knownMatch = KNOWN.find((item) => item.id === agent.id);
    const description = agent.description ?? knownMatch?.description;
    const program =
      agent.program.trim() || (knownMatch ? programs[agent.id]?.trim() || knownMatch.program : "");
    own.push({
      id: agent.id,
      name: agent.name,
      program,
      arguments: agent.arguments ?? knownMatch?.arguments ?? [],
      ...(description !== undefined ? { description } : {}),
      ...(agent.accentColor !== undefined ? { accentColor: agent.accentColor } : {}),
      ...(knownMatch?.driver !== undefined ? { driver: knownMatch.driver } : {}),
      known: false,
      on: true,
    });
  }
  const known = KNOWN.flatMap((agent) =>
    seenOwn.has(agent.id)
      ? []
      : [
          {
            ...agent,
            program: programs[agent.id]?.trim() || agent.program,
            known: true,
            on: enabled.includes(agent.id),
          },
        ],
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
export const locate = (
  program: string,
  path = process.env.PATH ?? "",
  home = process.env.HOME || NodeOS.homedir(),
) => {
  const trimmed = program.trim();
  if (!trimmed) return undefined;
  const expanded = expandHomePath(trimmed, home);
  if (expanded.includes("/")) return runnable(expanded) ? expanded : undefined;
  for (const folder of path.split(NodePath.delimiter)) {
    if (folder === "") continue;
    const file = NodePath.join(folder, expanded);
    if (runnable(file)) return file;
  }
  return undefined;
};
