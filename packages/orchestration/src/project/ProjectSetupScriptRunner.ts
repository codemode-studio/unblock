// Stand-in for T3 Code's apps/server/src/project/ProjectSetupScriptRunner.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Setup scripts need a terminal, which is not in this build, so a thread's setup reports no script.

import type { ProjectId, ProjectScript } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface ProjectSetupScriptCompletion {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly skipped?: true;
}

export type ProjectSetupScriptRunnerResult =
  | { readonly status: "no-script" }
  | { readonly status: "skipped-for-link" }
  | {
      readonly status: "started";
      readonly scriptId: string;
      readonly scriptName: string;
      readonly scriptCommand: string;
      readonly terminalId: string;
      readonly cwd: string;
      readonly async: boolean;
      readonly completion?: Effect.Effect<ProjectSetupScriptCompletion>;
      readonly commandWritten?: Effect.Effect<boolean>;
    };

export interface ProjectSetupScriptRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly trigger?: "setup" | "settle";
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  readonly observeCompletion?: {
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class ProjectSetupScriptRunner extends Context.Service<
  ProjectSetupScriptRunner,
  {
    readonly runForThread: (
      input: ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<ProjectSetupScriptRunnerResult>;
  }
>()("un/project/ProjectSetupScriptRunner") {}

export const layer = Layer.succeed(ProjectSetupScriptRunner, {
  runForThread: () => Effect.succeed({ status: "no-script" }),
});
