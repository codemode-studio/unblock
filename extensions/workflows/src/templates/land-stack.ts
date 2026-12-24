import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { plain } from "./other-people.ts";
import * as PullRequests from "./pull-requests.ts";
import { git } from "./repository.ts";
import * as Chosen from "./settings.ts";

export const Settings = Schema.Struct(Chosen.common);

export const outline: ReadonlyArray<Workflow.StepOutline> = [
  {
    name: "stacks",
    kind: "step",
    title: "Find the pull requests and their order",
    doing: "Looking for stacked pull requests",
    done: "Found the stacked pull requests",
  },
  {
    name: "land",
    kind: "ask",
    title: "Ask me to land them",
    choices: ["Land them", "Not yet"],
    stopsAt: "Not yet",
  },
  { name: "merge", kind: "step", title: "Merge each one in order, once its checks pass" },
  { name: "done", kind: "step", title: "Say what merged", done: "Merged the whole stack" },
];

interface Pull {
  readonly number: number;
  readonly headBranch: string;
  readonly baseBranch: string;
}

/** Each run of two or more pull requests where one asks to merge into the one before it, bottom first. */
export const stacksOf = <P extends Pull>(
  pulls: ReadonlyArray<P>,
): ReadonlyArray<ReadonlyArray<P>> => {
  const heads = new Set(pulls.map((each) => each.headBranch));
  const above = (path: ReadonlyArray<P>): ReadonlyArray<ReadonlyArray<P>> => {
    const next = pulls.filter(
      (each) => each.baseBranch === path.at(-1)?.headBranch && !path.includes(each),
    );
    return next.length === 0 ? [path] : next.flatMap((each) => above([...path, each]));
  };
  return pulls
    .filter((each) => !heads.has(each.baseBranch))
    .flatMap((each) => above([each]))
    .filter((path) => path.length > 1);
};

const Found = Schema.Array(
  Schema.Struct({
    title: Schema.String,
    url: Schema.String,
    numberId: Schema.Int,
    /** The commit it is at now. What is merged later is this commit or one agreed to again. */
    headId: Schema.String,
    /** Where the first of its stack asks to go, and so where all of them go. */
    baseId: Schema.String,
    stackId: Schema.Int,
  }),
);

/** The open pull requests, without a fork's whose branch only shares the name another builds on. */
const stackable = (project: string) =>
  Effect.gen(function* () {
    const { repository, pullRequests } = yield* PullRequests.open(project);
    const bases = new Set(pullRequests.map((each) => each.baseBranch));
    const kept = yield* Effect.forEach(pullRequests, (each) =>
      bases.has(each.headBranch)
        ? Effect.map(PullRequests.read(project, { number: each.number }), ({ headRepository }) =>
            headRepository?.toLowerCase() === repository.toLowerCase() ? [each] : [],
          )
        : Effect.succeed([each]),
    );
    return kept.flat();
  });

/** The stacks to choose from: the one with `number` in it or checked out in the project, else all. */
const find = (project: string, number: number | undefined) =>
  Effect.gen(function* () {
    const all = stacksOf(yield* stackable(project));
    const branch = yield* git(project, "branch", "--show-current");
    const wanted = all.filter((stack) =>
      stack.some((each) =>
        number === undefined ? each.headBranch === branch : each.number === number,
      ),
    );
    const stacks = wanted.length > 0 || number !== undefined ? wanted : all;
    return yield* Effect.forEach(
      stacks.flatMap((stack, stackId) => stack.map((each) => ({ ...each, stack, stackId }))),
      ({ number: each, title, url, stack, stackId }) =>
        Effect.gen(function* () {
          const { headSha } = yield* PullRequests.read(project, { number: each });
          if (headSha == null) {
            return yield* Effect.fail(`GitHub didn’t say which commit #${each} is at. Try again.`);
          }
          return {
            title: `#${each} ${plain(title)}`,
            url,
            numberId: each,
            headId: headSha,
            baseId: stack[0]?.baseBranch ?? "",
            stackId,
          };
        }),
    );
  });

const inOrder = (stack: typeof Found.Type) =>
  stack.map(({ numberId }) => `#${numberId}`).join(" → ");

export const define = ({ name, title, project, accessMode }: typeof Settings.Type) =>
  Workflow.define(
    name,
    {
      version: 1,
      title,
      project,
      accessMode,
      /** A trigger about one pull request lands the stack that one is in. */
      payload: Schema.Struct({ number: Schema.optional(Schema.Int) }),
      outline,
    },
    ({ number }) =>
      Effect.gen(function* () {
        const found = yield* Workflow.step("stacks", { returns: Found }, find(project, number));
        const stacks = [...new Set(found.map(({ stackId }) => stackId))].map((id) =>
          found.filter(({ stackId }) => stackId === id),
        );
        let [stack] = stacks;
        if (stacks.length > 1) {
          const which = yield* Workflow.ask("Which stack", {
            title: "Which stack should land?",
            choices: [...stacks.map(inOrder), "None"],
            data: stacks.map((each) => `${inOrder(each)}: ${each.at(-1)?.title}`),
          });
          const choice = Option.isSome(which) ? which.value.choice : "None";
          if (choice === "None") return yield* Workflow.stop("Nothing was merged.");
          stack = stacks.find((each) => inOrder(each) === choice);
        }
        if (stack === undefined) {
          return yield* Workflow.stop(
            number === undefined
              ? "No open pull request is stacked on another."
              : `#${number} isn’t part of a stack.`,
          );
        }
        yield* Workflow.title(`Land ${inOrder(stack)}`);
        const answer = yield* Workflow.ask("land", {
          title: `Land these ${stack.length} pull requests, in this order?`,
          choices: ["Land them", "Not yet"],
          data: stack.map((each, at) => `${at + 1}. [${each.title}](${each.url})`).join("\n"),
        });
        if (Option.isNone(answer) || answer.value.choice === "Not yet") {
          return yield* Workflow.stop("Nothing was merged.");
        }
        for (const { numberId, headId, baseId } of stack) {
          yield* PullRequests.merge(`Merge #${numberId}`, project, {
            number: numberId,
            headId,
            base: baseId,
          });
        }
        yield* Workflow.step(
          "done",
          { returns: Schema.String },
          Effect.succeed(stack.map((each) => `- ${each.title}`).join("\n")),
        );
      }),
  );

export default Extension.make({ activate: Effect.flatMap(Chosen.read(Settings), define) });
