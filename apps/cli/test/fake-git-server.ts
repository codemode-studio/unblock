import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { GIT_ENV } from "../../../scripts/git-isolation.ts";

export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  }).trim();

/**
 * A `git` that reaches the given URLs as folders on this machine and is otherwise the real one.
 * `calls` lists what it asked a server for. `away("clone")` makes the server stop answering
 * partway through a clone, after its earlier calls went through.
 */
export const fakeGitServer = (runtime: string, remotes: Readonly<Record<string, string>>) => {
  const bin = NodePath.join(runtime, "bin");
  const log = NodePath.join(runtime, "git-calls");
  const down = NodePath.join(runtime, "server-down");
  NodeFS.mkdirSync(bin);
  const config = Object.entries(remotes)
    .map(([url, folder]) => `-c ${JSON.stringify(`url.file://${folder}.insteadOf=${url}`)}`)
    .join(" ");
  NodeFS.writeFileSync(
    NodePath.join(bin, "git"),
    `#!/bin/sh
PATH=${JSON.stringify(process.env["PATH"] ?? "")}
for arg do
  case "$arg" in
    clone|ls-remote) call="$arg" ;;
    https://*) url="$arg" ;;
  esac
  last="$arg"
done
if [ -z "$call" ]; then exec git "$@"; fi
test "$GIT_TERMINAL_PROMPT" = 0 && test "$GIT_ALLOW_PROTOCOL" = https:ssh || exit 1
printf '%s %s\\n' "$call" "$url" >> ${JSON.stringify(log)}
if [ "$call" = "$(cat ${JSON.stringify(down)} 2>/dev/null)" ]; then
  if [ "$call" = clone ]; then mkdir "$last" && echo half > "$last/extension.json"; fi
  echo "fatal: unable to access '$url': Could not resolve host: secret-marker" >&2
  exit 128
fi
export GIT_ALLOW_PROTOCOL=file
exec git ${config} "$@"
`,
    { mode: 0o700 },
  );
  return {
    bin,
    calls: () =>
      NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [],
    away: (call: "clone" | "ls-remote" | undefined) => NodeFS.writeFileSync(down, call ?? ""),
  };
};

/** Commits `files` to the repository at `folder`, made the first time, and says which commit. */
export const publish = (folder: string, files: Readonly<Record<string, string>>) => {
  if (!NodeFS.existsSync(NodePath.join(folder, ".git"))) {
    NodeFS.mkdirSync(folder, { recursive: true });
    git(folder, "init", "-q", "--initial-branch=main");
  }
  for (const [name, contents] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(folder, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, name), contents);
  }
  git(folder, "add", ".");
  git(folder, "commit", "-q", "-m", "publish");
  return git(folder, "rev-parse", "HEAD");
};
