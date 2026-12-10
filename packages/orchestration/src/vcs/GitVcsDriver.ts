// Stand-in for T3 Code's apps/server/src/vcs/GitVcsDriver.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// No Git driver is in this build; branch names resolve to none and Git commands fail as unavailable.

import { GitCommandError } from "@ade/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly resolveBranchName: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
  }
>()("ade/vcs/GitVcsDriver") {}

export const layer = Layer.succeed(GitVcsDriver, {
  execute: (input) =>
    Effect.fail(
      new GitCommandError({
        operation: input.operation,
        command: `git ${input.args.join(" ")}`,
        cwd: input.cwd,
        detail: "Git is not available in this build.",
      }),
    ),
  resolveBranchName: () => Effect.succeed(null),
});
