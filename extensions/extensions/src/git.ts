import { Command } from "@unblock/sdk";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { File } from "./bundle.ts";
import { firstLine, run, runBytes } from "./run.ts";

const NAME = "Unblock";
const EMAIL = "unblock@localhost";

/** Git's name for a tree without files, the same in every repository. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.fsmonitor=false",
];

/** Variables that point Git at some other repository, open a prompt or print what it sends. */
const NOT_THE_USERS =
  /^(?:GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|ASKPASS|SSH|TRACE\w*|CURL_VERBOSE)|SSH_ASKPASS)$/;

/** The user's own Git: their config, credential helpers, proxy and SSH setup, never a prompt. */
const usersEnvironment = () => ({
  ...Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined || NOT_THE_USERS.test(name) ? [] : [[name, value]],
    ),
  ),
  GCM_INTERACTIVE: "never",
  GIT_ALLOW_PROTOCOL: "https:ssh",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  SSH_ASKPASS_REQUIRE: "never",
});

const hostOf = (url: string) =>
  URL.parse(url)?.host || (/^(?:[^@/]+@)?(\[[^\]]+\]|[^:/]+):/.exec(url)?.[1] ?? "The Git server");

/** Says why a server could not be read without repeating anything it or a helper printed. */
const remoteFailure = (url: string, stderr: string) => {
  const host = hostOf(url);
  const reasons: ReadonlyArray<readonly [RegExp, string]> = [
    [
      /host key verification failed/i,
      `${host}’s SSH host key isn’t in known_hosts. Connect to it once with ssh, then try again.`,
    ],
    [
      /permission denied \(|permission denied, please try again/i,
      `${host} refused your SSH key. Check that your key is loaded and has access to the repository.`,
    ],
    [
      /could not read (?:username|password)|terminal prompts disabled/i,
      `Git has no saved sign-in for ${host}. ${
        host === "github.com" ? "Run gh auth setup-git" : "Set up a Git credential helper for it"
      }, or use an SSH URL.`,
    ],
    [
      /authentication failed/i,
      `${host} refused Git’s saved sign-in. Sign in again, or use an SSH URL.`,
    ],
    [
      /returned error: 403|access denied/i,
      `Your account on ${host} can’t read this repository. Ask its owner for access.`,
    ],
    [/remote branch .* not found/i, "The repository has no branch or tag with that name."],
    [
      /repository .*not found|returned error: 404|does not appear to be a git repository/i,
      `${host} has no such repository, or your account can’t see it. Check the URL and your access.`,
    ],
    [
      /redirect|returned error: 30\d/i,
      `${host} sends this URL somewhere else. Use the address it moved to.`,
    ],
    [/certificate/i, `Couldn’t verify the certificate of ${host}.`],
  ];
  return new Command.Failure({
    reason:
      reasons.find(([pattern]) => pattern.test(stderr))?.[1] ??
      `Couldn’t download from ${host}. Check your connection and the repository URL.`,
  });
};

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

  /** Runs Git against a server as the user does, except that it never asks for anything. */
  const remote = Effect.fnUntraced(function* (
    url: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const env = usersEnvironment();
    const configured = yield* run("git", ["config", "--get", "core.sshCommand"], { cwd, env });
    const ssh = process.env.GIT_SSH_COMMAND || configured.stdout.trim() || "ssh";
    const output = yield* run(
      "git",
      [...CONFIG, "-c", "core.askPass=", "-c", "http.followRedirects=false", ...args],
      { cwd, env: { ...env, GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes -o UpdateHostKeys=no` } },
    ).pipe(
      Effect.timeoutOrElse({
        duration: "1 minute",
        orElse: () =>
          Effect.fail(
            new Command.Failure({ reason: "The Git server didn’t respond in time. Try again." }),
          ),
      }),
    );
    if (output.exitCode !== 0) return yield* remoteFailure(url, output.stderr);
    return output.stdout;
  });

  /** Git's own answer about a checkout made by `clone`. */
  const inCheckout = (folder: string, args: ReadonlyArray<string>) =>
    run("git", ["-C", folder, ...CONFIG, ...args], { cwd: folder, env: environment });

  /** Checks out one branch or tag, the server's default branch when none is named. */
  const clone = Effect.fnUntraced(function* (
    source: { readonly url: string; readonly ref?: string | undefined },
    cwd: string,
    history = false,
  ) {
    const folder = path.join(cwd, "checkout");
    yield* remote(
      source.url,
      [
        "clone",
        "--quiet",
        "--single-branch",
        history ? "--filter=blob:none" : "--depth=1",
        ...(source.ref === undefined ? [] : [`--branch=${source.ref}`]),
        "--no-tags",
        "--no-recurse-submodules",
        "--template=",
        "--",
        source.url,
        folder,
      ],
      cwd,
    );
    const [head, branch] = yield* Effect.all([
      inCheckout(folder, ["rev-parse", "--verify", "HEAD"]),
      inCheckout(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    ]);
    const name = branch.stdout.trim();
    const ref =
      name !== ""
        ? { kind: "branch" as const, name }
        : { kind: "tag" as const, name: source.ref ?? "" };
    if (head.exitCode !== 0 || ref.name === "") {
      return yield* new Command.Failure({ reason: "That repository has no commits yet." });
    }
    return { folder, commit: head.stdout.trim(), ref };
  });

  /** The commit a branch or tag is at on the server now. */
  const tip = Effect.fnUntraced(function* (source: {
    readonly url: string;
    readonly ref: { readonly kind: "branch" | "tag"; readonly name: string };
  }) {
    const { kind, name } = source.ref;
    const ref = `refs/${kind === "branch" ? "heads" : "tags"}/${name}`;
    const listed = yield* remote(
      source.url,
      ["ls-remote", "--quiet", "--", source.url, ref, `${ref}^{}`],
      directory,
    );
    const commits = new Map(
      listed
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
        .map(([commit = "", found = ""]) => [found, commit] as const),
    );
    const commit = commits.get(`${ref}^{}`) ?? commits.get(ref);
    if (commit === undefined) {
      return yield* new Command.Failure({
        reason: `The repository no longer has the ${kind} ${name}.`,
      });
    }
    return commit;
  });

  const contains = (checkout: string, commit: string) =>
    Effect.map(inCheckout(checkout, ["rev-list", "HEAD"]), ({ stdout }) =>
      stdout.split("\n").includes(commit),
    );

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

  /**
   * Makes the folder a repository the first time, with what it holds as the starting point, or
   * with nothing when nobody here asked to record it.
   */
  const ensure = Effect.fnUntraced(function* (withFolders = true) {
    if (yield* exists) return;
    const init = yield* run("git", [...CONFIG, "init", "--quiet", "--end-of-options", directory], {
      cwd: directory,
      env: environment,
    });
    if (init.exitCode !== 0) return yield* failed("git init failed", init);
    // Git before 2.28, as Ubuntu 20.04 has, can't name the first branch in init.
    yield* git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    const ignore = path.join(directory, ".gitignore");
    if (!(yield* fs.exists(ignore))) yield* fs.writeFileString(ignore, "node_modules/\n");
    yield* git(["add", "--all", ...(withFolders ? [] : ["--", ".gitignore"])]);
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

  /** The latest commit that changed `folder`. */
  const latest = (folder: string) =>
    Effect.map(git(["rev-list", "--max-count=1", "HEAD", "--", folder]), (commit) => commit.trim());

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

  /** The Git tree recorded for `folder`, the same for the same files. */
  const treeOf = (folder: string, commit = "HEAD") =>
    Effect.map(git(["rev-parse", "--verify", `${commit}:${folder}`]), (tree) => tree.trim());

  /** The tree recorded for each folder, by name. Nothing is recorded before the repository exists. */
  const treesAt = Effect.fnUntraced(function* (commit: string) {
    if (!(yield* exists)) return new Map<string, string>();
    const listed = yield* git(["ls-tree", "-d", "-z", commit]);
    return new Map(
      listed.split("\0").flatMap((line) => {
        const [, tree, name] = /^\d+ tree (\w+)\t(.+)$/s.exec(line) ?? [];
        return tree === undefined || name === undefined ? [] : [[name, tree] as const];
      }),
    );
  });

  const trees = treesAt("HEAD");
  let atStart: ReadonlyMap<string, string> | undefined;
  /** The trees of what was there when recording started. */
  const start = Effect.gen(function* () {
    if (atStart !== undefined || !(yield* exists)) return atStart ?? new Map<string, string>();
    const first = yield* git(["rev-list", "--max-parents=0", "HEAD"]);
    return (atStart = yield* treesAt(first.trim().split("\n")[0] ?? "HEAD"));
  });
  /** Records `folder` as it already is, for one that was only there when recording started. */
  const recordAsIs = Effect.fnUntraced(function* (folder: string, message: string) {
    if (!(yield* isClean(folder))) return undefined;
    yield* git(["commit", "--quiet", "--allow-empty", "-m", message]);
    return (yield* git(["rev-parse", "HEAD"])).trim();
  });

  /** The files of a recorded tree as they are stored, or what it holds that isn't a file. */
  const filesOf = Effect.fnUntraced(function* (tree: string) {
    const listed = (yield* git(["ls-tree", "-r", "-z", tree])).split("\0").flatMap((line) => {
      const [, mode, blob, name] = /^(\d+) \w+ (\w+)\t(.+)$/s.exec(line) ?? [];
      return mode === undefined || blob === undefined || name === undefined
        ? []
        : [{ mode, blob, name }];
    });
    const odd = listed.find(({ mode }) => !mode.startsWith("100"));
    if (odd !== undefined) return odd.name;
    const read = yield* runBytes(
      "git",
      ["--git-dir", gitDirectory, ...CONFIG, "cat-file", "--batch"],
      {
        cwd: directory,
        env: environment,
        input: listed.map(({ blob }) => `${blob}\n`).join(""),
      },
    );
    if (read.exitCode !== 0) return yield* failed("git cat-file failed", { ...read, stdout: "" });
    let at = 0;
    return listed.map(({ mode, name }): File => {
      const from = read.stdout.indexOf("\n", at) + 1;
      const size = Number(read.stdout.toString("latin1", at, from).split(" ")[2]);
      at = from + size + 1;
      const isProgram = mode === "100755";
      return { path: name, isProgram, bytes: read.stdout.subarray(from, from + size) };
    });
  });

  /** The tree the files under `folder` would be recorded as. */
  const treeIn = Effect.fnUntraced(function* (folder: string) {
    const index = path.join(gitDirectory, "un-tree-index");
    const inFolder = (...args: ReadonlyArray<string>) =>
      Effect.flatMap(
        run("git", ["--git-dir", gitDirectory, "--work-tree", folder, ...CONFIG, ...args], {
          cwd: folder,
          env: { ...environment, GIT_INDEX_FILE: index },
        }),
        (output) =>
          output.exitCode === 0
            ? Effect.succeed(output.stdout.trim())
            : Effect.fail(failed(`git ${args[0]} failed`, output)),
      );
    yield* inFolder("read-tree", "--empty");
    yield* inFolder("add", "--all", "--force", "--", ".");
    return yield* inFolder("write-tree");
  });

  const compare = (before: string | undefined, after: string | undefined) =>
    git(["diff", "--no-color", before ?? EMPTY_TREE, after ?? EMPTY_TREE]);

  /** What `folder` holds that isn't recorded, ignored files included, since those would be lost. */
  const unrecorded = (folder: string) =>
    Effect.map(git(["status", "--porcelain", "-z", "--ignored", "--", folder]), (status) =>
      status
        .split("\0")
        .map((line) => line.slice(3))
        .find((file) => file !== "" && !file.endsWith("node_modules/")),
    );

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
    yield* git(["commit", "--quiet", "--allow-empty", "-m", message]);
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

  return {
    ensure,
    clone,
    tip,
    contains,
    record,
    drop,
    latest,
    lineCounts,
    tracks,
    treeOf,
    trees,
    start,
    recordAsIs,
    filesOf,
    treeIn,
    compare,
    unrecorded,
    isClean,
    revert,
    diff,
  };
});
export type Repository = Effect.Success<ReturnType<typeof makeRepository>>;
