import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

const REPO = path.join(import.meta.dirname, "..");
const DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const DIR = path.resolve(process.env.UNBLOCK_STABLE_DIR || path.join(DATA, "unblock", "stable"));
const HOME = path.resolve(process.env.UNBLOCK_HOME || path.join(os.homedir(), ".un"));
const MAIN = path.join(DIR, "apps/cli/src/main.ts");
const TARGET = path.join(DIR, ".scratch/target/app");
const BINARY = path.join(TARGET, "release/unblock");
const BUILT = path.join(DIR, ".scratch/stable.json");
const WINDOW_LOG = path.join(DIR, ".scratch/desktop.log");
const CI_REPOSITORY = "codemode-studio/unblock";
const CI_FAILURES = new Set(["failure", "timed_out", "startup_failure"]);
const THREAD_VARIABLES = [
  "UNBLOCK_THREAD_CREDENTIAL",
  "UNBLOCK_THREAD_SOCKET",
  "UNBLOCK_THREAD_HOME",
  "UNBLOCK_MACHINE",
];

const USAGE = `Usage: vp run stable <command>
  pin [ref] [--force]    move the stable checkout to ref, install its packages and build its desktop app in release mode
  start [--no-window]    start the kernel from the stable checkout unless one runs on the home, then open its desktop window
  stop                   stop the kernel on the home with un stop
  status                 the pinned commit, how far it is behind origin/main, its CI state and whether the kernel runs
  path                   print where the stable checkout is
The ref is origin/main, fetched first, when left out. A commit whose CI failed needs --force.
The checkout is a detached git worktree of this repository at $UNBLOCK_STABLE_DIR, or unblock/stable under $XDG_DATA_HOME (~/.local/share).
The home is $UNBLOCK_HOME, or ~/.un: your real Unblock.`;

class StableError extends Error {}

const git = (cwd: string, ...args: string[]) => {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (ran.status !== 0) {
    throw new StableError(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  }
  return ran.stdout.trim();
};

const build = (cwd: string, command: string, args: string[], env: Record<string, string> = {}) => {
  const ran = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", 2, 2],
  });
  if (ran.status !== 0) {
    throw new StableError(
      `\`${command} ${args.join(" ")}\` failed in ${cwd}, so the stable checkout cannot start. Fix what it printed and pin again.`,
    );
  }
};

const un = (...args: string[]) =>
  spawnSync(process.execPath, [MAIN, ...args], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: HOME },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

interface Kernel {
  readonly running: boolean;
  readonly pid?: number;
}

const kernel = (): Kernel => {
  const ran = un("status", "--json");
  if (ran.status !== 0 && ran.status !== 3) throw new StableError(ran.stderr.trim());
  return JSON.parse(ran.stdout) as Kernel;
};

const checkedOut = () => fs.existsSync(path.join(DIR, ".git"));

const builtCommit = () =>
  fs.existsSync(BUILT)
    ? (JSON.parse(fs.readFileSync(BUILT, "utf8")) as { commit: string }).commit
    : null;

const pinned = () => {
  if (!checkedOut()) {
    throw new StableError(
      `There is no stable checkout at ${DIR}. Run \`vp run stable pin\` first.`,
    );
  }
  const commit = git(DIR, "rev-parse", "HEAD");
  if (builtCommit() !== commit) {
    throw new StableError(
      `The stable checkout at ${DIR} is at ${commit.slice(0, 8)}, which was never built there. Run \`vp run stable pin\` again.`,
    );
  }
  return commit;
};

const subjectOf = (commit: string) => git(REPO, "log", "-1", "--format=%s", commit);

const ciOf = (commit: string) => {
  const ran = spawnSync(
    "gh",
    [
      "run",
      "list",
      "--repo",
      CI_REPOSITORY,
      "--commit",
      commit,
      "--workflow",
      "CI",
      "--limit",
      "1",
      "--json",
      "conclusion,status",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (ran.error !== undefined) return "unknown: gh is not installed";
  if (ran.status !== 0) return `unknown: ${ran.stderr.trim().split("\n")[0]}`;
  const [latest] = JSON.parse(ran.stdout) as ReadonlyArray<{ conclusion: string; status: string }>;
  if (latest === undefined) return "not found";
  if (latest.status !== "completed") return "running";
  if (latest.conclusion === "success") return "passed";
  return CI_FAILURES.has(latest.conclusion) ? "failed" : latest.conclusion;
};

const pin = (ref: string | undefined, force: boolean) => {
  const exists = checkedOut();
  if (exists && builtCommit() !== null && kernel().running) {
    throw new StableError(
      `The stable kernel is running on ${HOME}. Stop it first with \`vp run stable stop\`.`,
    );
  }
  if (exists && git(DIR, "status", "--porcelain") !== "") {
    throw new StableError(
      `${DIR} has local changes that pinning would overwrite. Move them to a development checkout or discard them, then pin again.`,
    );
  }
  if (ref === undefined) git(REPO, "fetch", "origin");
  const wanted = ref ?? "origin/main";
  const resolved = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${wanted}^{commit}`], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (resolved.status !== 0) {
    throw new StableError(
      `${wanted} names no commit in this repository. Pass a branch, tag or commit.`,
    );
  }
  const commit = resolved.stdout.trim();
  const subject = subjectOf(commit);
  const ci = ciOf(commit);
  if (ci === "failed" && !force) {
    throw new StableError(
      `CI failed for ${commit.slice(0, 8)} (${subject}). Pin another commit, or pass --force to pin this one.`,
    );
  }
  if (exists) {
    fs.rmSync(BUILT, { force: true });
    git(DIR, "checkout", "--quiet", "--detach", commit);
  } else {
    git(REPO, "worktree", "add", "--quiet", "--detach", DIR, commit);
  }
  build(DIR, "vp", ["i", "--frozen-lockfile"]);
  build(
    path.join(DIR, "apps/app"),
    "cargo",
    ["build", "--locked", "--release", "--bin", "unblock"],
    {
      CARGO_TARGET_DIR: TARGET,
    },
  );
  fs.writeFileSync(BUILT, `${JSON.stringify({ commit })}\n`);
  console.log(JSON.stringify({ path: DIR, commit, subject, ci }, null, 2));
};

const openWindow = () => {
  const log = fs.openSync(WINDOW_LOG, "a", 0o600);
  const child = spawn(BINARY, [], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: HOME },
    detached: true,
    stdio: ["ignore", log, log],
  });
  fs.closeSync(log);
  child.unref();
  return { pid: child.pid ?? null, log: WINDOW_LOG };
};

const start = (window: boolean) => {
  if (THREAD_VARIABLES.some((key) => process.env[key])) {
    throw new StableError("Run `vp run stable start` outside a thread or remote shell.");
  }
  const commit = pinned();
  const before = kernel();
  let pid = before.pid ?? null;
  if (!before.running) {
    const started = un("serve", "--detach");
    if (started.status !== 0) throw new StableError(started.stderr.trim());
    pid = (JSON.parse(started.stdout) as { pid: number }).pid;
  }
  console.log(
    JSON.stringify(
      {
        path: DIR,
        commit,
        home: HOME,
        kernel: { pid, started: !before.running },
        window: window ? openWindow() : null,
      },
      null,
      2,
    ),
  );
};

const stop = () => {
  pinned();
  const stopped = un("stop");
  if (stopped.status !== 0) throw new StableError(stopped.stderr.trim());
  console.log(stopped.stdout.trim());
};

const status = () => {
  const commit = pinned();
  const originFetched = spawnSync("git", ["fetch", "origin"], { cwd: REPO }).status === 0;
  const { running, pid } = kernel();
  console.log(
    JSON.stringify(
      {
        path: DIR,
        commit,
        subject: subjectOf(commit),
        ci: ciOf(commit),
        behindOriginMain: Number(git(REPO, "rev-list", "--count", `${commit}..origin/main`)),
        originFetched,
        home: HOME,
        kernel: { running, pid: pid ?? null },
      },
      null,
      2,
    ),
  );
};

const flagged = (args: string[], flag: string) => {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { [flag]: { type: "boolean", default: false } },
    });
    return { set: values[flag] === true, positionals };
  } catch {
    throw new StableError(USAGE);
  }
};

const main = () => {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "pin": {
      const { set, positionals } = flagged(rest, "force");
      if (positionals.length > 1) throw new StableError(USAGE);
      return pin(positionals[0], set);
    }
    case "start": {
      const { set, positionals } = flagged(rest, "no-window");
      if (positionals.length > 0) throw new StableError(USAGE);
      return start(!set);
    }
    case "stop":
      return stop();
    case "status":
      return status();
    case "path":
      return console.log(DIR);
    default:
      throw new StableError(USAGE);
  }
};

try {
  main();
} catch (error) {
  if (!(error instanceof StableError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
