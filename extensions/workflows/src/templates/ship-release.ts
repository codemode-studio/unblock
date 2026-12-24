import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { run } from "./command.ts";
import { fit, quoted } from "./other-people.ts";
import { defaultBranch, git, until } from "./repository.ts";
import * as Chosen from "./settings.ts";

export const Settings = Schema.Struct({ ...Chosen.common, model: Chosen.Model });

export const outline: ReadonlyArray<Workflow.StepOutline> = [
  {
    name: "check",
    kind: "step",
    title: "Check that the default branch is clean and up to date",
    doing: "Checking the default branch",
    done: "Checked the default branch",
  },
  {
    name: "notes",
    kind: "agent",
    title: "Write the release notes",
    doing: "Writing the release notes",
    done: "Wrote the release notes",
  },
  {
    name: "publish",
    kind: "ask",
    title: "Ask me to publish",
    choices: ["Publish", "Not yet"],
    stopsAt: "Not yet",
  },
  {
    name: "tag",
    kind: "step",
    title: "Tag it and push the tag",
    doing: "Pushing the tag",
    done: "Pushed the tag",
  },
  { name: "ci", kind: "step", title: "Wait for CI", doing: "Waiting for CI", done: "CI is done" },
  {
    name: "release",
    kind: "step",
    title: "Publish the release",
    doing: "Publishing the release",
    done: "Published the release",
  },
];

const MOST_CHANGES = 20_000;
/** CI takes a moment to start on a new tag, so nothing found before this doesn't mean there is none. */
const CI_STARTS_WITHIN_MS = 20_000;
const BREAKING = /^[a-z]+(\([^)\n]*\))?!:|^BREAKING[ -]CHANGE:/m;
const FEATURE = /^feat(\([^)\n]*\))?:/m;
const VERSION = /^(.*?)(\d+)\.(\d+)\.(\d+)$/;

const versionOf = (text = "") => {
  const [, prefix = "", ...numbers] = VERSION.exec(text) ?? [];
  const [major, minor, patch] = numbers.map(Number);
  return major === undefined || minor === undefined || patch === undefined
    ? undefined
    : { prefix, major, minor, patch };
};
type Version = NonNullable<ReturnType<typeof versionOf>>;

const isNewer = (a: Version, b: Version) =>
  (a.major - b.major || a.minor - b.minor || a.patch - b.patch) > 0;

/**
 * The tag after `last`: what package.json already says when that is newer, else a major, minor or
 * patch step by the commits' own words. Before 1.0.0 a breaking change is a minor step.
 */
export const nextTag = (
  last: string | undefined,
  declared: string | undefined,
  messages: ReadonlyArray<string>,
) => {
  const before = versionOf(last);
  const wanted = versionOf(declared);
  const base = before ?? { prefix: "v", major: 0, minor: 0, patch: 0 };
  const tagOf = (major: number, minor: number, patch: number) =>
    `${base.prefix}${major}.${minor}.${patch}`;
  if (wanted !== undefined && isNewer(wanted, base)) {
    return tagOf(wanted.major, wanted.minor, wanted.patch);
  }
  if (before === undefined) return tagOf(0, 1, 0);
  const { major, minor, patch } = before;
  if (messages.some((each) => BREAKING.test(each))) {
    return major === 0 ? tagOf(0, minor + 1, 0) : tagOf(major + 1, 0, 0);
  }
  return messages.some((each) => FEATURE.test(each))
    ? tagOf(major, minor + 1, 0)
    : tagOf(major, minor, patch + 1);
};

const Checks = Schema.Struct({
  state: Schema.Literals(["none", "pending", "failing", "passing"]),
  checks: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })),
});

const checksOf = (project: string, sha: string) =>
  run("source-control.commitChecks", { folder: project, sha }, Checks);

const failing = ({ checks }: typeof Checks.Type) =>
  checks
    .filter(({ status }) => !["success", "neutral", "skipped", "pending"].includes(status))
    .map(({ name }) => name)
    .join(", ");

const Release = Schema.Struct({
  tag: Schema.String,
  after: Schema.optional(Schema.String),
  changes: Schema.String,
  commitId: Schema.String,
  remoteId: Schema.String,
});

const Notes = Schema.Struct({ notes: Schema.String.check(Schema.isPattern(/\S/)) });

/** What to release: the remote's default branch, once nothing here is missing from it. */
const check = (project: string) =>
  Effect.gen(function* () {
    const { remote, name, commit } = yield* defaultBranch(project);
    if ((yield* git(project, "branch", "--show-current")) === name) {
      if ((yield* git(project, "status", "--porcelain", "--untracked-files=no")) !== "") {
        return yield* Effect.fail(`${name} has uncommitted changes.`);
      }
    }
    const local = `refs/heads/${name}`;
    if ((yield* git(project, "for-each-ref", local)) !== "") {
      const ahead = Number(yield* git(project, "rev-list", "--count", `${commit}..${local}`));
      if (ahead > 0) {
        return yield* Effect.fail(
          `${name} has ${ahead === 1 ? "a commit that isn’t" : `${ahead} commits that aren’t`} pushed yet.`,
        );
      }
    }
    const checks = yield* checksOf(project, commit);
    if (checks.state === "failing") {
      return yield* Effect.fail(`CI failed on ${name}: ${failing(checks)}.`);
    }
    const last = yield* git(
      project,
      "describe",
      "--tags",
      "--abbrev=0",
      "--match=*[0-9].[0-9]*.[0-9]*",
      "--exclude=*-*",
      commit,
    ).pipe(Effect.orElseSucceed(() => undefined));
    const messages = (yield* git(
      project,
      "log",
      "--format=%B%x00",
      last === undefined ? commit : `refs/tags/${last}..${commit}`,
    ))
      .split("\0")
      .map((message) => message.trim())
      .filter(Boolean);
    const declared = yield* git(project, "show", `${commit}:./package.json`).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
        ),
      ),
      Effect.map(({ version }) => version),
      Effect.orElseSucceed(() => undefined),
    );
    const subjects = messages.map((message) => `- ${message.split("\n")[0]}`).join("\n");
    return {
      tag: nextTag(last, declared, messages),
      ...(last === undefined ? {} : { after: last }),
      changes: fit(subjects, MOST_CHANGES).text,
      commitId: commit,
      remoteId: remote,
    };
  });

/** Leaves a tag that is there alone when it names this commit, so this is safe to repeat. */
const tag = (project: string, release: typeof Release.Type, notes: string) =>
  Effect.gen(function* () {
    const ref = `refs/tags/${release.tag}`;
    const there = yield* git(project, "rev-parse", "--verify", "--quiet", `${ref}^0`).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (there === undefined) {
      yield* git(project, "tag", "--annotate", `--message=${notes}`, release.tag, release.commitId);
    } else if (there !== release.commitId) {
      return yield* Effect.fail(`${release.tag} is already the tag of another commit.`);
    }
    yield* git(project, "push", "--quiet", "--", release.remoteId, ref);
    return `Pushed ${release.tag}`;
  });

const waitForCi = (project: string, release: typeof Release.Type) =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis;
    const look = Effect.all({
      now: Clock.currentTimeMillis,
      found: checksOf(project, release.commitId),
    });
    const { found } = yield* until(
      look,
      (each) =>
        each.found.state === "failing" ||
        (each.found.state !== "pending" && each.now - from >= CI_STARTS_WITHIN_MS),
    );
    if (found.state === "failing") {
      return yield* Effect.fail(`CI failed on ${release.tag}: ${failing(found)}.`);
    }
    const passed = found.checks.length;
    if (passed === 0) return "This repository runs no checks";
    return passed === 1 ? "1 check passed" : `${passed} checks passed`;
  });

export const define = (settings: typeof Settings.Type) => {
  const { name, title, project, accessMode, model } = settings;
  return Workflow.define(
    name,
    { version: 1, title, project, accessMode, payload: Schema.Struct({}), outline },
    () =>
      Effect.gen(function* () {
        const release = yield* Workflow.step("check", { returns: Release }, check(project));
        if (release.changes === "") {
          return yield* Workflow.stop(`Nothing changed since ${release.after}.`);
        }
        yield* Workflow.title(`Release ${release.tag}`);
        const { value } = yield* Workflow.agent("notes", {
          brief: [
            `Write the release notes of ${release.tag} for the people who use this project.`,
            "Say what changed for them in short bullets, the most useful first, and leave out what they can't notice. No title and no version number.",
            "The commits below are all you need, so run no commands. Return the notes as Markdown.",
            quoted(
              release.after === undefined ? "Every commit" : `The commits since ${release.after}`,
              release.changes,
            ),
          ].join("\n\n"),
          returns: Notes,
          project,
          model,
          workspace: { type: "root" },
          runtimeMode: "auto-accept-edits",
        });
        const answer = yield* Workflow.ask("publish", {
          title: `Publish ${release.tag}?`,
          choices: ["Publish", "Not yet"],
          data: value.notes,
        });
        if (Option.isNone(answer) || answer.value.choice === "Not yet") {
          return yield* Workflow.stop("Nothing was published.");
        }
        yield* Workflow.step("tag", { returns: Schema.String }, tag(project, release, value.notes));
        yield* Workflow.step("ci", { returns: Schema.String }, waitForCi(project, release));
        yield* Workflow.step(
          "release",
          { returns: Schema.String },
          Effect.map(
            run(
              "source-control.publishRelease",
              { folder: project, tag: release.tag, notes: value.notes },
              Schema.Struct({ url: Schema.String }),
            ),
            ({ url }) => `[${release.tag}](${url})`,
          ),
        );
      }),
  );
};

export default Extension.make({ activate: Effect.flatMap(Chosen.read(Settings), define) });
