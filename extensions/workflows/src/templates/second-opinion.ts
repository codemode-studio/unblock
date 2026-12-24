import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { run } from "./command.ts";
import { fit, plain, quoted } from "./other-people.ts";
import * as PullRequests from "./pull-requests.ts";
import { git, remoteOf } from "./repository.ts";
import * as Chosen from "./settings.ts";

export const Settings = Schema.Struct({
  ...Chosen.common,
  first: Chosen.Model,
  second: Chosen.Model,
});

export const outline: ReadonlyArray<Workflow.StepOutline> = [
  {
    name: "pull-request",
    kind: "step",
    title: "Read the pull request",
    doing: "Reading the pull request",
    done: "Read the pull request",
  },
  {
    name: "first",
    kind: "agent",
    title: "Review it",
    doing: "Writing the first review",
    done: "Wrote the first review",
  },
  {
    name: "second",
    kind: "agent",
    title: "Review it with another model that doesn’t see the first review",
    doing: "Writing the second review",
    done: "Wrote the second review",
  },
  {
    name: "compare",
    kind: "agent",
    title: "Compare both reviews and say what matters most",
    doing: "Comparing both reviews",
    done: "Compared both reviews",
  },
];

/** Below the level that posts on GitHub, so nothing a pull request says can make a reviewer do it. */
const READS_ONLY = "auto-accept-edits";
const PULL_REQUESTS_OFFERED = 6;
const MOST_DIFF = 22_000;
const MOST_BODY = 4_000;
const MOST_REVIEW = 22_000;

const Change = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  numberId: Schema.Int,
  headId: Schema.String,
  description: Schema.String,
  diff: Schema.String,
});

const Review = Schema.Struct({ review: Schema.String.check(Schema.isPattern(/\S/)) });

/** Reads the change and fetches its commit, so each reviewer gets a worktree of its files. */
const readChange = (project: string, url: string) =>
  Effect.gen(function* () {
    const { number, title, body, headSha } = yield* PullRequests.read(project, { url });
    if (headSha == null) {
      return yield* Effect.fail(`GitHub didn’t say which commit #${number} is at. Try again.`);
    }
    const page = yield* run(
      "source-control.diff",
      { folder: project, number },
      Schema.Struct({ patch: Schema.String, truncated: Schema.Boolean }),
    );
    const remote = yield* remoteOf(project);
    yield* git(project, "fetch", "--quiet", "--no-tags", "--", remote, `refs/pull/${number}/head`);
    yield* git(project, "rev-parse", "--verify", "--quiet", `${headSha}^{commit}`).pipe(
      Effect.mapError(() => new Error(`#${number} changed while it was read. Try again.`)),
    );
    const diff = fit(page.patch, MOST_DIFF);
    return {
      title: `#${number} ${plain(title)}`,
      url,
      numberId: number,
      headId: headSha,
      description: fit(`${title}\n\n${body}`, MOST_BODY).text,
      diff:
        diff.cut || page.truncated
          ? `${diff.text}\nThe rest of the diff is left out here. The worktree has all of it.`
          : diff.text,
    };
  });

const Open = Schema.Array(
  Schema.Struct({ title: Schema.String, url: Schema.String, numberId: Schema.Int }),
);

/** Started by hand, a run has no pull request yet: asks which of the latest it is for. */
const choose = (project: string) =>
  Effect.gen(function* () {
    const pulls = yield* Workflow.step(
      "Open pull requests",
      { returns: Open },
      Effect.map(PullRequests.open(project), ({ pullRequests }) =>
        pullRequests.slice(0, PULL_REQUESTS_OFFERED).map(({ number, title, url }) => ({
          title: `#${number} ${plain(title)}`,
          url,
          numberId: number,
        })),
      ),
    );
    if (pulls.length === 0) return yield* Workflow.stop("There are no open pull requests.");
    const answer = yield* Workflow.ask("Which pull request", {
      title: "Which pull request should they review?",
      choices: [...pulls.map((each) => `#${each.numberId}`), "None"],
      data: pulls.map((each) => each.title),
    });
    const pull = pulls.find(
      (each) => Option.isSome(answer) && answer.value.choice === `#${each.numberId}`,
    );
    return pull?.url ?? (yield* Workflow.stop("No pull request was chosen."));
  });

export const define = (settings: typeof Settings.Type) => {
  const { name, title, project, accessMode, first, second } = settings;
  return Workflow.define(
    name,
    {
      version: 1,
      title,
      project,
      accessMode,
      /** What a review request reports about its pull request. */
      payload: Schema.Struct({ url: Schema.optional(Schema.String) }),
      outline,
    },
    (input) =>
      Effect.gen(function* () {
        const url = input.url ?? (yield* choose(project));
        const change = yield* Workflow.step(
          "pull-request",
          { returns: Change },
          readChange(project, url),
        );
        yield* Workflow.title(change.title);

        const review = (step: "first" | "second", model: typeof Chosen.Model.Type) =>
          Workflow.agent(step, {
            brief: [
              `Review pull request #${change.numberId}. Look for what would break, lose data or surprise the people who use this project, before anything about style.`,
              "This worktree has the project as it is with the change. Read what you need in it, but change nothing and post nothing.",
              "Return your review as Markdown: the problems that matter, the worst first, each with its file and line and what goes wrong. If there are none, say so.",
              quoted("Its title and description", change.description),
              quoted("Its diff", change.diff),
            ].join("\n\n"),
            returns: Review,
            project,
            model,
            workspace: { type: "worktree", baseRef: change.headId },
            runtimeMode: READS_ONLY,
          });
        const [one, other] = yield* Effect.all([review("first", first), review("second", second)], {
          concurrency: 2,
        });

        yield* Workflow.agent("compare", {
          brief: [
            `Two reviewers looked at pull request #${change.numberId} without seeing each other's review. Compare what they found.`,
            "Say first what matters most and what to do about it. Then what both found, and what only one found and whether it holds up when you read the code. This worktree has the project with the change. Change nothing and post nothing.",
            quoted("The first review", fit(one.value.review, MOST_REVIEW).text),
            quoted("The second review", fit(other.value.review, MOST_REVIEW).text),
          ].join("\n\n"),
          project,
          model: first,
          workspace: { type: "worktree", baseRef: change.headId },
          runtimeMode: READS_ONLY,
        });
      }),
  );
};

export default Extension.make({ activate: Effect.flatMap(Chosen.read(Settings), define) });
