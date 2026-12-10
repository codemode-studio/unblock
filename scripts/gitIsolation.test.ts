import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const repo = path.join(import.meta.dirname, "..");
const scratch = path.join(repo, ".scratch");

let dir: string;

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const ok = (cwd: string, ...args: string[]) => {
  const result = git(cwd, ...args);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-isolation-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("tests' Git", () => {
  it("cannot find this repository from a scratch folder that is not a repository", () => {
    expect(dir.startsWith(`${scratch}${path.sep}`)).toBe(true);

    const found = git(dir, "rev-parse", "--absolute-git-dir");

    expect({ status: found.status, stdout: found.stdout }).toEqual({ status: 128, stdout: "" });
    expect(found.stderr).toMatch(/not a git repository/);
  });

  it("commits in a scratch repository with the tests' identity, unsigned, running only that repository's hooks", () => {
    ok(dir, "init", "-q");
    const hooks = path.join(dir, ".git", "hooks");
    fs.writeFileSync(path.join(hooks, "post-commit"), "#!/bin/sh\ntouch ran-own-hook\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    ok(dir, "add", "a.txt");
    ok(dir, "commit", "-q", "-m", "first");

    const origins = ok(dir, "config", "--list", "--show-origin")
      .split("\n")
      .map((line) => line.split("\t")[0] ?? "")
      .filter((origin, index, all) => all.indexOf(origin) === index);

    expect({
      home: os.homedir().startsWith(`${scratch}${path.sep}`),
      author: ok(dir, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%G?"),
      hooksPath: git(dir, "config", "--get", "core.hooksPath").stdout,
      ranOwnHook: fs.existsSync(path.join(dir, "ran-own-hook")),
      origins: origins.map((origin) =>
        origin.startsWith("file:")
          ? path.relative(scratch, path.resolve(dir, origin.slice(5)))
          : origin,
      ),
    }).toEqual({
      home: true,
      author: "Unblock Tests <tests@unblock.invalid>|Unblock Tests <tests@unblock.invalid>|N",
      hooksPath: "",
      ranOwnHook: true,
      origins: [
        "tmp/home/.gitconfig",
        path.relative(scratch, path.join(dir, ".git", "config")),
        "command line:",
      ],
    });
  });
});
