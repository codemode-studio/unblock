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

/** The writers' own programs stop themselves at 180 seconds; this limit ends first, with its own message. */
export const MAX_TIMEOUT_SECONDS = 170;
export const DEFAULT_TIMEOUT_SECONDS = 120;

export const TimeoutSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS }),
).annotate({
  description: `How long reading the changes and the agent's writing may take together, default ${DEFAULT_TIMEOUT_SECONDS} seconds.`,
});

export interface Options {
  readonly timeoutSeconds: number;
}

/**
 * What a writer is sent, read only once the writer has a slot and inside its limit. `conventions`
 * is the repository's own style, which the agent follows when it can.
 */
export type Read<A> = Effect.Effect<
  { readonly input: A; readonly conventions: string },
  Command.Failure
>;

export interface CommitInput {
  readonly branch: string | null;
  readonly stagedSummary: string;
  readonly stagedPatch: string;
}

export interface PullRequestInput {
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly commitSummary: string;
  readonly diffSummary: string;
  readonly diffPatch: string;
  readonly changeRequestTemplate?: string | undefined;
}

export interface Implementation {
  readonly commitMessage: (
    read: Read<CommitInput>,
    options: Options,
  ) => Effect.Effect<
    { readonly subject: string; readonly body: string; readonly writtenBy: WrittenBy },
    Command.Failure
  >;
  readonly pullRequest: (
    read: Read<PullRequestInput>,
    options: Options,
  ) => Effect.Effect<
    { readonly title: string; readonly body: string; readonly writtenBy: WrittenBy },
    Command.Failure
  >;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("git/writer");

/**
 * The one writer contributed to `point`. It is sent the user's code, so with two or more the
 * command refuses rather than pick one.
 */
export const only = <C extends { readonly extensionId: string }>(
  contributions: ReadonlyArray<C>,
  none: string,
) => {
  const [writer, ...others] = contributions;
  if (writer === undefined) return Effect.fail(new Command.Failure({ reason: none }));
  if (others.length > 0) {
    return Effect.fail(
      new Command.Failure({
        reason: `More than one extension writes text from code: ${contributions.map((each) => each.extensionId).join(", ")}. None of them is sent your changes until one is left. Turn all but one off.`,
      }),
    );
  }
  return Effect.succeed(writer);
};

/** What a written text is cut to so the command that takes it accepts it. */
export const textLimits = {
  commitMessage: 10_000,
  pullRequestTitle: 256,
  pullRequestBody: 65_536,
} as const;

export const cut = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : text.slice(0, maxChars).trimEnd();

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
    const handle = await NodeFS.open(
      NodePath.join(root, "AGENTS.md"),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > INSTRUCTIONS_MAX_BYTES) return "";
      return (await handle.readFile("utf8")).trim();
    } finally {
      await handle.close();
    }
  }).pipe(Effect.orElseSucceed(() => ""));

/**
 * The repository's style as upstream's default "repository conventions" reads it: the subjects of
 * its 20 latest commits that are not merges, and its AGENTS.md when that is a regular file, not a
 * link, of at most 20 KB.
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
