import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { Command, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** How an agent writes text about changes, which `threads` contributes: the agent `threads.writer` names. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export const WrittenBy = Schema.Struct({
  agent: Schema.String,
  name: Schema.String,
  model: Schema.optional(Schema.String),
});
export type WrittenBy = typeof WrittenBy.Type;

export const TimeoutSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 300 }),
).annotate({
  description: "How long the agent may take, default 120 seconds.",
});
export const DEFAULT_TIMEOUT_SECONDS = 120;

export interface Options {
  /** The repository's own style, from `conventions`, which the agent follows when it can. */
  readonly conventions?: string | undefined;
  readonly timeoutSeconds: number;
}

export interface Implementation {
  readonly commitMessage: (
    input: {
      readonly cwd: string;
      readonly branch: string | null;
      readonly stagedSummary: string;
      readonly stagedPatch: string;
    },
    options: Options,
  ) => Effect.Effect<
    { readonly subject: string; readonly body: string; readonly writtenBy: WrittenBy },
    Command.Failure
  >;
  readonly pullRequest: (
    input: {
      readonly cwd: string;
      readonly baseBranch: string;
      readonly headBranch: string;
      readonly commitSummary: string;
      readonly diffSummary: string;
      readonly diffPatch: string;
      readonly changeRequestTemplate?: string | undefined;
    },
    options: Options,
  ) => Effect.Effect<
    { readonly title: string; readonly body: string; readonly writtenBy: WrittenBy },
    Command.Failure
  >;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("git/writer");

/** Upstream's caps on what a commit or a branch's changes send, before the prompt cuts them again. */
export const limits = {
  stagedSummary: 8_000,
  stagedPatch: 50_000,
  commitSummary: 20_000,
  diffSummary: 20_000,
  diffPatch: 60_000,
} as const;

export const limitContext = (value: string, maxChars: number) =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n\n[truncated]`;

const INSTRUCTIONS_MAX_BYTES = 20_000;

const agentInstructions = (root: string) =>
  Effect.tryPromise(async () => {
    const real = await NodeFS.realpath(root);
    const file = await NodeFS.realpath(NodePath.join(real, "AGENTS.md"));
    const relative = NodePath.relative(real, file);
    if (relative === "" || relative.startsWith("..") || NodePath.isAbsolute(relative)) return "";
    const info = await NodeFS.stat(file);
    if (!info.isFile() || info.size > INSTRUCTIONS_MAX_BYTES) return "";
    return (await NodeFS.readFile(file, "utf8")).trim();
  }).pipe(Effect.orElseSucceed(() => ""));

/**
 * The repository's style as upstream's default "repository conventions" reads it: the subjects of
 * its 20 latest commits that are not merges, and its AGENTS.md when that is a file of at most
 * 20 KB inside the repository.
 */
export const conventions = (root: string, recentSubjects: ReadonlyArray<string>) =>
  Effect.map(agentInstructions(root), (instructions) =>
    [
      ...(recentSubjects.length > 0
        ? [["Recent commit subjects from this repository:", ...recentSubjects].join("\n")]
        : []),
      ...(instructions ? [`Local AGENTS.md:\n${instructions}`] : []),
    ].join("\n\n"),
  );

export const RECENT_SUBJECTS_ARGS = [
  "log",
  "-n",
  "20",
  "--no-merges",
  "--no-show-signature",
  "--pretty=format:%s",
] as const;

export const subjectsOf = (stdout: string) =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
