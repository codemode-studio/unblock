import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { run } from "./command.ts";
import { fit, plain, quoted } from "./other-people.ts";
import * as PullRequests from "./pull-requests.ts";
import { defaultBranch } from "./repository.ts";
import * as Chosen from "./settings.ts";

export const Settings = Schema.Struct({ ...Chosen.common, model: Chosen.Model });

export const outline: ReadonlyArray<Workflow.StepOutline> = [
  {
    name: "issue",
    kind: "step",
    title: "Read the issue",
    doing: "Reading the issue",
    done: "Read the issue",
  },
  {
    name: "reproduce",
    kind: "agent",
    title: "Reproduce the bug, or skip an issue that isn’t one",
    doing: "Reproducing the bug",
    done: "Looked for the bug",
  },
  {
    name: "fix",
    kind: "agent",
    title: "Fix it in a new worktree and open a pull request",
    doing: "Fixing the bug",
    done: "Fixed the bug",
  },
  {
    name: "pull-request",
    kind: "step",
    title: "Read the pull request",
    doing: "Reading the pull request",
    done: "Read the pull request",
  },
  {
    name: "approve",
    kind: "ask",
    title: "Ask me to merge",
    choices: ["Merge", "Not yet"],
    stopsAt: "Not yet",
  },
  {
    name: "merge",
    kind: "step",
    title: "Merge it once its checks pass",
    doing: "Waiting for its checks",
    done: "Merged the pull request",
  },
];

const MOST_BODY = 12_000;
const MOST_COMMENTS = 8_000;
const ISSUES_OFFERED = 6;

const Issue = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Struct({ category: Schema.Literals(["open", "closed"]) }),
  body: Schema.String,
  comments: Schema.Array(
    Schema.Struct({ author: Schema.NullOr(Schema.String), body: Schema.String }),
  ),
  linkedPullRequests: Schema.Array(
    Schema.Struct({ url: Schema.String, state: Schema.String, closesIssue: Schema.Boolean }),
  ),
});

const Report = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  numberId: Schema.String,
  baseId: Schema.String,
  /** Why there is nothing to fix. */
  skipped: Schema.optional(Schema.String),
  report: Schema.String,
  comments: Schema.String,
});

/** The issue `url` names, which must be one of the project's own repository. */
const readIssue = (project: string, url: string) =>
  Effect.gen(function* () {
    const issue = yield* run("source-control.issue", { folder: project, issue: url }, Issue);
    const { commit } = yield* defaultBranch(project);
    const inProgress = issue.linkedPullRequests.find(
      (each) => each.closesIssue && each.state.toLowerCase() === "open",
    );
    return {
      title: `#${issue.key} ${plain(issue.title)}`,
      url: issue.url,
      numberId: issue.key,
      baseId: commit,
      ...(issue.state.category === "closed"
        ? { skipped: "The issue is closed already." }
        : inProgress === undefined
          ? {}
          : { skipped: `A pull request for it is open: ${inProgress.url}` }),
      report: fit(`${issue.title}\n\n${issue.body}`, MOST_BODY).text,
      comments: fit(
        issue.comments.map((each) => `${each.author ?? "Someone"}: ${each.body}`).join("\n\n"),
        MOST_COMMENTS,
      ).text,
    };
  });

const Open = Schema.Array(
  Schema.Struct({ title: Schema.String, url: Schema.String, numberId: Schema.String }),
);

const openIssues = (project: string) =>
  Effect.map(
    run(
      "source-control.issues",
      { folder: project, state: "open", sort: "created", limit: ISSUES_OFFERED },
      Schema.Struct({
        issues: Schema.Array(
          Schema.Struct({ key: Schema.String, title: Schema.String, url: Schema.String }),
        ),
      }),
    ),
    ({ issues }) =>
      issues.map(({ key, title, url }) => ({
        title: `#${key} ${plain(title)}`,
        url,
        numberId: key,
      })),
  );

/** Started by hand, a run has no issue yet: asks which of the newest it is for. */
const choose = (project: string) =>
  Effect.gen(function* () {
    const issues = yield* Workflow.step("Open issues", { returns: Open }, openIssues(project));
    if (issues.length === 0) return yield* Workflow.stop("There are no open issues.");
    const answer = yield* Workflow.ask("Which issue", {
      title: "Which issue should it fix?",
      choices: [...issues.map((each) => `#${each.numberId}`), "None"],
      data: issues.map((each) => each.title),
    });
    const issue = issues.find(
      (each) => Option.isSome(answer) && answer.value.choice === `#${each.numberId}`,
    );
    return issue?.url ?? (yield* Workflow.stop("No issue was chosen."));
  });

const Reproduced = Schema.Struct({
  outcome: Schema.Literals(["reproduced", "not a bug report", "could not reproduce"]),
  explanation: Schema.String,
});

const Opened = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  size: Schema.String,
  numberId: Schema.Int,
  headId: Schema.String,
});

/** The pull request the fix is in, with the commit you are asked about. */
const readPullRequest = (project: string, thread: Workflow.AgentThread) =>
  Effect.gen(function* () {
    const number = yield* PullRequests.openedBy(thread);
    const { title, url, headSha, additions, deletions, changedFiles } = yield* PullRequests.read(
      project,
      { number },
    );
    if (headSha == null) {
      return yield* Effect.fail(`GitHub didn’t say which commit #${number} is at. Try again.`);
    }
    return {
      title: `#${number} ${plain(title)}`,
      url,
      size: `+${additions} −${deletions} in ${changedFiles === 1 ? "1 file" : `${changedFiles} files`}`,
      numberId: number,
      headId: headSha,
    };
  });

export const define = ({ name, title, project, accessMode, model }: typeof Settings.Type) =>
  Workflow.define(
    name,
    {
      version: 1,
      title,
      project,
      accessMode,
      /** What an opened issue reports about itself. */
      payload: Schema.Struct({ url: Schema.optional(Schema.String) }),
      outline,
    },
    (input) =>
      Effect.gen(function* () {
        const url = input.url ?? (yield* choose(project));
        const issue = yield* Workflow.step("issue", { returns: Report }, readIssue(project, url));
        yield* Workflow.title(issue.title);
        if (issue.skipped !== undefined) return yield* Workflow.skip(issue.skipped);

        const looked = yield* Workflow.agent("reproduce", {
          brief: [
            `Find out whether issue #${issue.numberId} reports a bug in this project, and reproduce it if it does.`,
            "Reproduce it with a failing test where the project has tests, or else with the shortest steps that show it. Don't fix it yet.",
            "Answer “not a bug report” for a question, a wish, or a report too vague to act on. In every case, explain in a sentence or two what you found.",
            quoted(`Issue #${issue.numberId}`, issue.report),
            ...(issue.comments === "" ? [] : [quoted("Its comments", issue.comments)]),
          ].join("\n\n"),
          returns: Reproduced,
          project,
          model,
          workspace: { type: "worktree", baseRef: issue.baseId },
        });
        const { outcome, explanation } = looked.value;
        if (outcome === "not a bug report") return yield* Workflow.skip(explanation);
        if (outcome === "could not reproduce") return yield* Workflow.stop(explanation);

        const fixed = yield* Workflow.agent("fix", {
          thread: looked.thread,
          brief: [
            "Fix the bug you reproduced at its cause, with no other change. Run the project's checks.",
            `Then commit on this branch, push it and open a pull request with source-control.create. Say in it what was wrong and what you changed, and end it with “Fixes #${issue.numberId}”. Don't merge it.`,
            "Answer with what was wrong, what you changed and how you checked it, in a few sentences for the person who decides whether to merge.",
          ].join("\n\n"),
        });
        const opened = yield* Workflow.step(
          "pull-request",
          { returns: Opened },
          readPullRequest(project, fixed.thread),
        );
        const answer = yield* Workflow.ask("approve", {
          title: `Merge #${opened.numberId}?`,
          choices: ["Merge", "Not yet"],
          data: `${fixed.value}\n\n[${opened.title}](${opened.url}), ${opened.size}`,
        });
        if (Option.isNone(answer) || answer.value.choice === "Not yet") {
          return yield* Workflow.stop(`#${opened.numberId} stays open.`);
        }
        yield* PullRequests.merge("merge", project, {
          number: opened.numberId,
          headId: opened.headId,
        });
      }),
  );

export default Extension.make({ activate: Effect.flatMap(Chosen.read(Settings), define) });
