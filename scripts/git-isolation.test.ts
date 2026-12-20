import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { writeGitConfig } from "./git-isolation.ts";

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

  it("is written again only when it changed, and then as a new file, never emptied under a reader", () => {
    const config = process.env.GIT_CONFIG_GLOBAL ?? "";
    const current = fs.readFileSync(config, "utf8");
    const past = new Date(2000, 0, 1);
    fs.utimesSync(config, past, past);
    writeGitConfig();
    const unchangedAt = fs.statSync(config).mtime;

    const stale = `${current}# stale\n`;
    fs.writeFileSync(`${config}.stale`, stale);
    fs.renameSync(`${config}.stale`, config);
    const reader = fs.openSync(config, "r");
    let read: string;
    try {
      writeGitConfig();
      read = fs.readFileSync(reader, "utf8");
    } finally {
      fs.closeSync(reader);
      writeGitConfig();
    }

    expect({ unchangedAt, read, written: fs.readFileSync(config, "utf8") }).toEqual({
      unchangedAt: past,
      read: stale,
      written: current,
    });
  });
});

const node = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const ran = spawnSync(process.execPath, args, {
    cwd: repo,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(ran.status, ran.stderr).toBe(0);
  return ran.stdout;
};

const scratchTool = (...args: string[]) => node(process.env, "scripts/scratch.ts", ...args);

describe("a scratch kernel", () => {
  it("clones inside its own folder, finds the fake codex and tailscale first, and its Git and scratch git fetch a --remote from the bare repository", () => {
    const url = "https://git.example.invalid/donnes/monodrive.git";
    const bare = path.join(dir, "monodrive.git");
    ok(dir, "init", "-q");
    ok(dir, "commit", "-q", "--allow-empty", "-m", "first");
    ok(dir, "clone", "-q", "--bare", dir, bare);
    const head = ok(dir, "rev-parse", "HEAD");
    const name = `scratch-test-${process.pid}`;
    const up = JSON.parse(scratchTool("up", name, "--repo", "--remote", `${url}=${bare}`)) as {
      folder: string;
      home: string;
      clones: string;
      env: { PATH: string };
    };
    try {
      const setting = JSON.parse(
        node(
          { ...process.env, UNBLOCK_HOME: up.home },
          "apps/cli/src/main.ts",
          "run",
          "settings.get",
          "--input",
          JSON.stringify({ id: "threads.cloneFolder" }),
        ),
      ) as { value: unknown };

      expect({
        clones: path.relative(up.folder, up.clones),
        firstOnPath: up.env.PATH.split(path.delimiter).slice(0, 2),
        cloneFolder: setting.value,
        lsRemote: scratchTool("git", name, "--", "ls-remote", url),
      }).toEqual({
        clones: "clones",
        firstOnPath: ["fake-codex", "fake-tailscale"].map((fake) =>
          path.join(repo, "apps/cli/test/fixtures", fake),
        ),
        cloneFolder: up.clones,
        lsRemote: `${head}\tHEAD\n${head}\trefs/heads/main\n`,
      });
    } finally {
      scratchTool("down", name);
    }
  });
});
