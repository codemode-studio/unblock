import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { type Decision, nextNightly, PromotionRefused, promote, releases } from "./release-tags.ts";

const REPO = path.join(import.meta.dirname, "..");
const REPOSITORY = process.env.GITHUB_REPOSITORY || "codemode-studio/unblock";

const USAGE = `Usage: node scripts/release.ts <track> [--version X.Y.Z] [--push]
  nightly    tag the newest main commit whose CI passed as vX.Y.Z-nightly.N, unless the last nightly has it
  stable     tag the latest nightly's commit as the version it previewed, or as --version
Prints what it would tag. --push creates the tag and pushes it to origin.`;

class ReleaseError extends Error {}

const run = (command: string, args: ReadonlyArray<string>) => {
  const ran = spawnSync(command, args, { cwd: REPO, encoding: "utf8" });
  if (ran.error) throw new ReleaseError(`${command} could not run: ${ran.error.message}`);
  if (ran.status !== 0) {
    throw new ReleaseError(`${command} ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  }
  return ran.stdout.trim();
};

const isAncestor = (ancestor: string, descendant: string) =>
  spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: REPO }).status ===
  0;

/** The releases whose commit is on main, which the workflow has checked out. */
const tagged = () =>
  releases(
    run("git", [
      "for-each-ref",
      "--format=%(refname:short) %(*objectname) %(objectname)",
      "refs/tags",
    ])
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [tag = "", peeled = "", object = ""] = line.split(" ");
        return { tag, commit: peeled || object };
      })
      .filter(({ commit }) => isAncestor(commit, "HEAD")),
  );

const passedOnMain = () => {
  const [latest] = JSON.parse(
    run("gh", [
      "run",
      "list",
      "--repo",
      REPOSITORY,
      "--workflow",
      "CI",
      "--branch",
      "main",
      "--event",
      "push",
      "--status",
      "success",
      "--limit",
      "1",
      "--json",
      "headSha",
    ]),
  ) as ReadonlyArray<{ headSha: string }>;
  if (latest === undefined) throw new ReleaseError("No CI run on main has passed yet.");
  return latest.headSha;
};

const decide = (track: string, version: string | undefined): Decision => {
  if (track === "nightly") {
    if (version !== undefined) throw new ReleaseError("--version is for a stable release.");
    return nextNightly(tagged(), passedOnMain(), isAncestor);
  }
  if (track === "stable") {
    const { tag, commit } = promote(tagged(), version);
    return { tag, commit };
  }
  throw new ReleaseError(USAGE);
};

const main = () => {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: { version: { type: "string" }, push: { type: "boolean", default: false } },
    });
  } catch {
    throw new ReleaseError(USAGE);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) throw new ReleaseError(USAGE);
  const decision = decide(positionals[0] ?? "", values.version);
  if ("tag" in decision && values.push) {
    run("git", ["tag", decision.tag, decision.commit]);
    run("git", ["push", "origin", `refs/tags/${decision.tag}`]);
  }
  console.log(JSON.stringify({ ...decision, pushed: "tag" in decision && values.push }));
};

try {
  main();
} catch (error) {
  if (!(error instanceof ReleaseError || error instanceof PromotionRefused)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
