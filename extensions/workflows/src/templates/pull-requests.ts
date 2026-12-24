import * as Workflow from "@unblock/extension-workflows/workflow";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { run } from "./command.ts";
import { plain } from "./other-people.ts";
import { until } from "./repository.ts";

const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  body: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  headSha: Schema.optional(Schema.NullOr(Schema.String)),
  headRepository: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  /** Why it can't be merged now, in a few words. */
  mergeBlocked: Schema.optional(Schema.String),
});
export type PullRequest = typeof PullRequest.Type;

/** A pull request someone agreed to, by the commit they agreed to. */
export interface Agreed {
  readonly number: number;
  readonly headId: string;
  /** Where to merge it, when that isn't where it asks to go. */
  readonly base?: string;
}

const Listed = Schema.Struct({
  repository: Schema.String,
  pullRequests: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      url: Schema.String,
      headBranch: Schema.String,
      baseBranch: Schema.String,
    }),
  ),
});

/** The project's repository and its open pull requests, recently updated first. */
export const open = (project: string) =>
  run("source-control.list", { folder: project, state: "open", limit: 100 }, Listed);

/** Reads one by its number, or by a URL that must be in the project's own repository. */
export const read = (project: string, which: { readonly number?: number; readonly url?: string }) =>
  run("source-control.read", { folder: project, ...which }, PullRequest);

/** The pull request an agent opened from its thread's branch, found by the branch and not by its word. */
export const openedBy = (thread: Workflow.AgentThread) =>
  Effect.gen(function* () {
    const { agentFolder } = yield* run(
      "threads.get",
      { threadId: thread.threadId },
      Schema.Struct({ agentFolder: Schema.String }),
    );
    const { pullRequest } = yield* run(
      "source-control.find",
      { folder: agentFolder },
      Schema.Struct({
        pullRequest: Schema.NullOr(Schema.Struct({ number: Schema.Int, state: Schema.String })),
      }),
    );
    return pullRequest?.state === "open"
      ? pullRequest.number
      : yield* Effect.fail(
          "The agent opened no pull request. Ask it to in its thread, then try again.",
        );
  });

/** How often to look while the host has yet to say whether it can be merged. */
const LOOKS_WITHOUT_AN_ANSWER = 10;

/** Whether waiting may still make it mergeable by itself. */
const mayClear = ({ mergeBlocked }: PullRequest, looks: number) =>
  mergeBlocked === "Checks in progress" ||
  (mergeBlocked === "Merge status unavailable" && looks < LOOKS_WITHOUT_AN_ANSWER);

const Merged = Schema.Struct({
  text: Schema.String,
  /** The commit it is at now, when that isn't the one agreed to. */
  headId: Schema.NullOr(Schema.String),
});

/** Merges it once its checks pass. One that is merged already is done, so this is safe to repeat. */
const mergeOnce = (project: string, { number, headId, base }: Agreed) =>
  Effect.gen(function* () {
    const look = Effect.gen(function* () {
      const found = yield* read(project, { number });
      if (found.state !== "open" || base === undefined || found.baseBranch === base) return found;
      yield* run("source-control.update", { folder: project, number, base }, Schema.Unknown);
      return yield* read(project, { number });
    });
    const changed = ({ headSha }: PullRequest) => headSha != null && headSha !== headId;
    const found = yield* until(
      look,
      (each, looks) => each.state !== "open" || changed(each) || !mayClear(each, looks),
    );
    const name = `#${number} ${plain(found.title)}`;
    if (found.state === "merged") return { text: `${name} is merged.`, headId: null };
    if (found.state === "closed") {
      return yield* Effect.fail(`${name} was closed without being merged.`);
    }
    if (changed(found)) {
      return { text: `${name} changed after you agreed to it.`, headId: found.headSha ?? null };
    }
    if (found.mergeBlocked !== undefined) {
      return yield* Effect.fail(`${name} can’t be merged yet: ${found.mergeBlocked}.`);
    }
    yield* run(
      "source-control.merge",
      { folder: project, number, expectedHeadSha: headId },
      Schema.Unknown,
    );
    return { text: `${name} is merged.`, headId: null };
  });

/** Merges a pull request in the step `name`, and asks again when it changed since it was agreed to. */
export const merge = (name: string, project: string, agreed: Agreed) =>
  Effect.gen(function* () {
    let headId = agreed.headId;
    for (let round = 1; ; round++) {
      const again = round === 1 ? "" : ` again ${round}`;
      const merged = yield* Workflow.step(
        `${name}${again}`,
        { returns: Merged },
        mergeOnce(project, { ...agreed, headId }),
      );
      if (merged.headId === null) return;
      const answer = yield* Workflow.ask(`Ask about #${agreed.number}${again}`, {
        title: `#${agreed.number} changed. Merge it as it is now?`,
        choices: ["Merge", "Stop"],
        data: merged.text,
      });
      if (Option.isNone(answer) || answer.value.choice === "Stop") {
        return yield* Workflow.stop(`#${agreed.number} changed, so it wasn’t merged.`);
      }
      headId = merged.headId;
    }
  });
