import { rank } from "@unblock/contracts/caller";
import type { Calls } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { RunFailed, type Started, type Threads } from "./Engine.ts";
import type { AccessMode, Automation } from "./model.ts";

/** Threads are started by a caller with write access, at the automation's level when it is higher. */
export const runLevel = (mode: AccessMode): AccessMode =>
  rank(mode) >= rank("auto-accept-edits") ? mode : "auto-accept-edits";

const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const Created = Schema.Struct({ threadId: Schema.String });
const Sent = Schema.Struct({ runId: Schema.String, sequence: Schema.Number });
const Waited = Schema.Struct({
  status: Schema.String,
  timedOut: Schema.Boolean,
  runId: Schema.NullOr(Schema.String),
  sequence: Schema.Number,
});

const ENDED_WELL = new Set(["completed"]);
const ENDED_BADLY = new Set(["failed", "interrupted", "cancelled", "rolled_back"]);
const WAIT_SECONDS = 300;

export const make = (calls: Calls.Calls["Service"]): Threads => {
  const call = <S extends Schema.Top>(
    automation: Automation,
    command: string,
    input: unknown,
    output: S,
  ) =>
    calls.run(command, input, { who: "automation", level: runLevel(automation.accessMode) }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(output)),
      Effect.mapError((error) => new RunFailed({ message: `${command}: ${error.message}` })),
      Effect.annotateLogs({ automation: automation.id }),
    );

  const newThread = (automation: Automation) =>
    Effect.gen(function* () {
      const { project } = yield* call(
        automation,
        "projects.get",
        { projectId: automation.projectId },
        Project,
      );
      const created = yield* call(
        automation,
        "threads.create",
        {
          folder: project.workspaceRoot,
          modelSelection: automation.modelSelection,
          accessMode: automation.accessMode,
          title: automation.name,
          workspace: { type: automation.workspace },
        },
        Created,
      );
      return created.threadId;
    });

  /** The automation's own thread while it still exists here. */
  const keptThread = (automation: Automation) =>
    automation.threadMode !== "continue" || automation.threadId === null
      ? Effect.succeed(null)
      : call(automation, "threads.get", { threadId: automation.threadId }, Schema.Struct({})).pipe(
          Effect.as(automation.threadId),
          Effect.orElseSucceed(() => null),
        );

  return {
    start: (automation, run, text, created) =>
      Effect.gen(function* () {
        const kept = yield* keptThread(automation);
        const threadId = kept ?? (yield* newThread(automation));
        yield* created(threadId);
        const sent = yield* call(
          automation,
          "threads.send",
          {
            threadId,
            text,
            mode: kept === null ? "auto" : "queue",
            messageId: `automation.${run.id}`,
          },
          Sent,
        );
        return { threadId, runId: sent.runId, sequence: sent.sequence };
      }),
    finish: (automation: Automation, started: Started) =>
      Effect.gen(function* () {
        let after = started.sequence;
        while (true) {
          const waited = yield* call(
            automation,
            "threads.wait",
            { threadId: started.threadId, timeoutSeconds: WAIT_SECONDS, afterSequence: after },
            Waited,
          );
          after = waited.sequence;
          if (waited.timedOut || waited.runId !== started.runId) continue;
          if (ENDED_WELL.has(waited.status)) return;
          if (ENDED_BADLY.has(waited.status)) {
            return yield* new RunFailed({ message: `The thread's run ended ${waited.status}.` });
          }
        }
      }),
  };
};
