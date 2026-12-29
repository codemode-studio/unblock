/**
 * Prints what CI runs, as job outputs. A push to main runs what it can break since the last commit
 * that passed, on x86_64. Pull requests and releases run everything on every platform.
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";

import { changedSince, cliTests, DESKTOP_FILES, touches } from "./affected.ts";
import { passedOnMain } from "./release-tags.ts";

const LIKELY = 12;
const CLI_SHARDS = { x86_64: 4, arm64: 16 };

const root = path.join(import.meta.dirname, "..");

const onMain = (commit: string) => {
  try {
    execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", commit, "HEAD"]);
    return true;
  } catch {
    return false;
  }
};

const everything = () => ({
  base: "",
  linux: Object.entries(CLI_SHARDS).flatMap(([arch, shards]) => [
    ...Array.from({ length: shards }, (_, shard) => ({
      arch,
      suite: `cli ${shard + 1}`,
      tests: `--shard=${shard + 1}/${shards}`,
    })),
    { arch, suite: "packages", tests: "" },
  ]),
  desktop: true,
  macos: true,
});

const affected = (base: string) => {
  const changed = changedSince(root, base);
  const cli = cliTests(root, base, changed, LIKELY).map((file) => path.relative("apps/cli", file));
  return {
    base,
    linux: [
      { arch: "x86_64", suite: "packages", tests: "" },
      ...(cli.length > 0 ? [{ arch: "x86_64", suite: "cli", tests: cli.join(" ") }] : []),
    ],
    desktop: touches(changed, DESKTOP_FILES),
    macos: false,
  };
};

const base =
  process.env.GITHUB_EVENT_NAME === "push"
    ? passedOnMain(process.env.GITHUB_REPOSITORY ?? "")
    : undefined;
const plan = base !== undefined && onMain(base) ? affected(base) : everything();
for (const [name, value] of Object.entries(plan)) {
  console.log(`${name}=${typeof value === "string" ? value : JSON.stringify(value)}`);
}
