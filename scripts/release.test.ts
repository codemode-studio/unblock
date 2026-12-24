import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { afterEach, expect, it } from "vite-plus/test";

import { GIT_ENV, SCRATCH, writeGitConfig } from "./git-isolation.ts";

let folder: string;
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

it("promotes only a commit on main, whatever a tag elsewhere says", () => {
  writeGitConfig();
  fs.mkdirSync(path.join(SCRATCH, "tmp"), { recursive: true });
  folder = fs.mkdtempSync(path.join(SCRATCH, "tmp", "release-"));
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", args, {
      cwd: folder,
      env: { ...process.env, ...GIT_ENV },
      encoding: "utf8",
    });
  fs.mkdirSync(path.join(folder, "scripts"));
  for (const name of ["release.ts", "release-tags.ts"]) {
    fs.copyFileSync(path.join(import.meta.dirname, name), path.join(folder, "scripts", name));
  }
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "on main");
  git("tag", "v0.1.0-nightly.1");
  git("checkout", "--quiet", "-b", "elsewhere");
  git("commit", "--quiet", "--allow-empty", "-m", "never reviewed");
  git("tag", "v9.9.9-nightly.1");
  git("checkout", "--quiet", "main");

  const decided = execFileSync(process.execPath, ["scripts/release.ts", "stable"], {
    cwd: folder,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
  });
  expect(JSON.parse(decided)).toMatchObject({ tag: "v0.1.0", pushed: false });
});
