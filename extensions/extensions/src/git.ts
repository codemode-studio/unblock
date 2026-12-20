import { Command } from "@unblock/sdk";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { firstLine, run } from "./run.ts";

const NAME = "Unblock";
const EMAIL = "unblock@localhost";

const CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];

const failed = (
  what: string,
  output: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
) =>
  new Command.Failure({
    reason: `${what}: ${firstLine(output.stderr || output.stdout) || `exit code ${output.exitCode}`}`,
  });

/**
 * The Git repository in one folder, run with a fixed identity and an
 * environment of its own, so no user config, hooks, signing or `GIT_*`
 * variable reaches it. Every call names the folder's own `.git`, so git never
 * reaches a repository around it.
 */
export const makeRepository = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDirectory = path.join(directory, ".git");
  const environment = {
    PATH: yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin")),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: NAME,
    GIT_AUTHOR_EMAIL: EMAIL,
    GIT_COMMITTER_NAME: NAME,
    GIT_COMMITTER_EMAIL: EMAIL,
    LC_ALL: "C",
  };

  const clone = Effect.fnUntraced(function* (url: string, cwd: string) {
    const folder = path.join(cwd, "checkout");
    const result = yield* run(
      "git",
      [
        ...CONFIG,
        "-c",
        "http.followRedirects=false",
        "clone",
        "--quiet",
        "--depth=1",
        "--no-tags",
        "--no-recurse-submodules",
        "--template=",
        "--",
        url,
        folder,
      ],
      { cwd, env: { ...environment, GIT_ALLOW_PROTOCOL: "https" } },
    ).pipe(
      Effect.timeoutOrElse({
        duration: "1 minute",
        orElse: () =>
          Effect.fail(
            new Command.Failure({ reason: "The Git server didn’t respond in time. Try again." }),
          ),
      }),
    );
    if (result.exitCode !== 0) {
      return yield* new Command.Failure({
        reason:
          "Couldn’t download the extension. Check your connection and that the repository is public.",
      });
    }
    return folder;
  });

  const result = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
    run("git", ["--git-dir", gitDirectory, "--work-tree", directory, ...CONFIG, ...args], {
      cwd: directory,
      env: { ...environment, ...env },
    });

  const git = (args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) =>
    Effect.flatMap(result(args, env), (output) =>
      output.exitCode === 0
        ? Effect.succeed(output.stdout)
        : Effect.fail(failed(`git ${args[0]} failed`, output)),
    );

  /** Whether the repository exists. A `.git` that is not a real folder could point anywhere. */
  const exists = fs.lstat(gitDirectory).pipe(
    Effect.map((info) => info.type),
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound" ? Effect.succeed(undefined) : Effect.fail(error),
    ),
    Effect.flatMap((type) =>
      type === undefined || type === "Directory"
        ? Effect.succeed(type !== undefined)
        : Effect.fail(
            new Command.Failure({
              reason: `${gitDirectory} is not a folder, so changes cannot be recorded there. Move it away and try again.`,
            }),
          ),
    ),
  );

  /** Makes the folder a repository the first time, with what it holds as the starting point. */
  const ensure = Effect.gen(function* () {
    if (yield* exists) return;
    const init = yield* run(
      "git",
      [...CONFIG, "init", "--quiet", "--initial-branch=main", "--end-of-options", directory],
      { cwd: directory, env: environment },
    );
    if (init.exitCode !== 0) return yield* failed("git init failed", init);
    const ignore = path.join(directory, ".gitignore");
    if (!(yield* fs.exists(ignore))) yield* fs.writeFileString(ignore, "node_modules/\n");
    yield* git(["add", "--all"]);
    yield* git(["commit", "--quiet", "--allow-empty", "-m", "Start recording changes"]);
  });

  /** Commits the edits under `folder`, or returns undefined when there are none. */
  const record = Effect.fnUntraced(function* (folder: string, message: string, force = false) {
    yield* git(["add", "--all", ...(force ? ["--force"] : []), "--", folder]);
    const staged = yield* result(["diff", "--cached", "--quiet", "--", folder]);
    if (staged.exitCode === 0) return undefined;
    yield* git(["commit", "--quiet", "-m", message, "--", folder]);
    return (yield* git(["rev-parse", "HEAD"])).trim();
  });

  /** Takes `commit` back out of history while it is the latest one, leaving the files as they are. */
  const drop = Effect.fnUntraced(function* (commit: string) {
    if ((yield* git(["rev-parse", "HEAD"])).trim() !== commit) return;
    yield* git(["reset", "--quiet", `${commit}^`]);
  });

  const lineCounts = (commit: string) =>
    Effect.map(git(["show", "--numstat", "--format=", "--end-of-options", commit]), (numstat) => {
      let added = 0;
      let removed = 0;
      for (const line of numstat.split("\n")) {
        const [plus, minus] = line.split("\t");
        added += Number(plus) || 0;
        removed += Number(minus) || 0;
      }
      return { added, removed };
    });

  const tracks = (folder: string) =>
    Effect.map(git(["ls-files", "--", folder]), (files) => files.trim() !== "");

  const isClean = (folder: string) =>
    Effect.map(git(["status", "--porcelain", "--", folder]), (status) => status.trim() === "");

  const revert = Effect.fnUntraced(function* (commit: string, message: string) {
    const reverted = yield* result(["revert", "--no-commit", "--end-of-options", commit]);
    if (reverted.exitCode !== 0) {
      yield* result(["revert", "--abort"]);
      const conflict = `${reverted.stdout}${reverted.stderr}`.includes("CONFLICT");
      return yield* conflict
        ? new Command.Failure({
            reason: "A later change edits the same lines. Undo that change first.",
          })
        : failed("git revert failed", reverted);
    }
    yield* git(["commit", "--quiet", "-m", message]);
  });

  /**
   * The patch of one commit, or of every edit not yet committed when `commit`
   * is absent. Before the repository exists there is nothing recorded to
   * compare with, and asking does not create it.
   */
  const diff = Effect.fnUntraced(function* (commit: string | undefined) {
    if (!(yield* exists)) return "";
    if (commit !== undefined) {
      return yield* git(["show", "--format=", "--patch", "--no-color", "--end-of-options", commit]);
    }
    const scratchIndex = { GIT_INDEX_FILE: path.join(gitDirectory, "un-diff-index") };
    yield* git(["read-tree", "HEAD"], scratchIndex);
    yield* git(["add", "--all"], scratchIndex);
    return yield* git(["diff", "--cached", "--no-color", "HEAD"], scratchIndex);
  });

  return { ensure, clone, record, drop, lineCounts, tracks, isClean, revert, diff };
});
