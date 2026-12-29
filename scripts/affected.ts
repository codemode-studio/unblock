import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** What the desktop crate compiles in, or its tests read. */
export const DESKTOP_FILES = [
  "apps/app/**",
  "apps/app/.cargo/**",
  "assets/**",
  "extensions/*/{views,locales}/**",
  "extensions/shortcuts/src/bindings.ts",
  "**/LICENSE*",
];

/** What Tear's tests import. */
export const TEAR_FILES = [
  "packages/{contracts,sdk,kernel}/{src,test}/**",
  "packages/{orchestration,orchestration-contracts,orchestration-shared}/{src,test}/**",
  "packages/source-control-core/src/**",
  "extensions/{sync,extensions,projects}/{src,test}/**",
  "pnpm-lock.yaml",
];

const git = (root: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });

/** The files that differ from `base`, edited and new ones in the checkout included. */
export const changedSince = (
  root: string,
  base: string,
  paths: ReadonlyArray<string> = [],
): ReadonlyArray<string> =>
  [
    git(root, "diff", "--name-only", "--no-renames", "-z", base, "--", ...paths),
    git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", ...paths),
  ].flatMap((files) => files.split("\0").filter(Boolean));

export const touches = (changed: ReadonlyArray<string>, patterns: ReadonlyArray<string>) =>
  changed.some((file) => patterns.some((pattern) => path.matchesGlob(file, pattern)));

const CLI_TESTS = "apps/cli/test/*.test.ts";
const SERVER_FILES = [
  "{packages,extensions}/*/src/**",
  "{packages,extensions}/*/{package,extension}.json",
  "apps/cli/{src,test}/**",
  "apps/cli/package.json",
  "pnpm-lock.yaml",
];

const byScore = (scores: ReadonlyMap<string, number>) =>
  [...scores].toSorted(([, a], [, b]) => b - a).map(([test]) => test);

/** Tests ranked by how often a commit changed them together with these files. */
const changedTogether = (log: string, files: ReadonlySet<string>) => {
  const scores = new Map<string, number>();
  for (const commit of log.split("\0")) {
    const names = commit.split("\n").filter(Boolean);
    const shared = names.filter((name) => files.has(name)).length;
    const tests = names.filter((name) => path.matchesGlob(name, CLI_TESTS));
    if (shared === 0) continue;
    for (const test of tests) {
      const score = shared / Math.sqrt(names.length * tests.length);
      scores.set(test, (scores.get(test) ?? 0) + score);
    }
  }
  return byScore(scores);
};

/** Tests ranked by how many ids they quote that these sources define, rare ids first. */
const quoting = (tests: ReadonlyMap<string, string>, sources: ReadonlyArray<string>) => {
  const scores = new Map<string, number>();
  const ids = new Set(
    sources.flatMap((source) =>
      [...source.matchAll(/\.make\(\s*"([a-z][a-z0-9-]*\.[a-zA-Z.]+)"/g)].map(([, id]) => id),
    ),
  );
  for (const id of ids) {
    const quoted = [...tests].filter(([, text]) => new RegExp(`["'\`]${id}["'\`]`).test(text));
    for (const [test] of quoted) scores.set(test, (scores.get(test) ?? 0) + 1 / quoted.length);
  }
  return byScore(scores);
};

/** The CLI tests a change edits, and the ones it is most likely to break when it touches a server. */
export const cliTests = (
  root: string,
  base: string,
  changed: ReadonlyArray<string>,
  likely: number,
) => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
  const before = (file: string) => {
    try {
      return git(root, "show", `${base}:${file}`);
    } catch {
      return "";
    }
  };
  const all = fs.globSync(CLI_TESTS, { cwd: root }).toSorted();
  const edited = all.filter((test) => changed.includes(test));
  const server = changed.filter(
    (file) => touches([file], SERVER_FILES) && !path.matchesGlob(file, "**/*.test.ts"),
  );
  if (server.length === 0) return edited;

  const history = changedTogether(
    git(root, "log", "--format=%x00", "--name-only", "--no-renames", base),
    new Set(server),
  );
  const ids = quoting(
    new Map(all.map((test) => [test, read(test)])),
    server
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => [before(file), fs.existsSync(path.join(root, file)) ? read(file) : ""]),
  );
  const ranked = history.flatMap((test, index) => [test, ids[index] ?? test]).concat(ids);
  const unedited = [...new Set(ranked)].filter(
    (test) => all.includes(test) && !edited.includes(test),
  );
  const run = [...edited, ...unedited.slice(0, likely)];
  if (run.length === 0) run.push("apps/cli/test/kernel.test.ts");
  return run;
};
