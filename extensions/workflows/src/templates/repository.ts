import * as NodeChildProcess from "node:child_process";
import { promisify } from "node:util";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { run } from "./command.ts";

const execFile = promisify(NodeChildProcess.execFile);
const MOST_OUTPUT = 64 * 1024 * 1024;

/** Runs Git in `folder` as you, with your own sign-ins. Nobody is there to answer a prompt. */
export const git = (folder: string, ...args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const { stdout } = await execFile("git", args, {
        cwd: folder,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        maxBuffer: MOST_OUTPUT,
        signal,
      });
      return stdout.trim();
    },
    catch: (error) => {
      const { stderr, message } = Object(error) as { stderr?: string; message?: string };
      return new Error(stderr?.trim() || message || `git ${args[0]} failed`);
    },
  });

/** The remote the project's repository is at: origin, or the first when none is called that. */
export const remoteOf = (project: string) =>
  Effect.map(git(project, "remote"), (listed) => {
    const [first = "origin", ...others] = listed.split("\n");
    return others.includes("origin") ? "origin" : first;
  });

/** Fetches, and gives the default branch with the commit it is at on the remote now. */
export const defaultBranch = (project: string) =>
  Effect.gen(function* () {
    yield* run("git.fetch", { folder: project }, Schema.Unknown);
    const remote = yield* remoteOf(project);
    const head = yield* git(project, "ls-remote", "--symref", "--", remote, "HEAD");
    const name = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head)?.[1];
    if (name === undefined) {
      return yield* Effect.fail("The remote has no default branch yet. Push one, then try again.");
    }
    const commit = yield* git(project, "rev-parse", "--verify", `refs/remotes/${remote}/${name}^0`);
    return { remote, name, commit };
  });

/**
 * Looks again and again, less often the longer it takes, until `done`. A look that fails after the
 * first one worked is tried a few more times, so a lost connection doesn't end the wait.
 */
export const until = <A, E, R>(
  look: Effect.Effect<A, E, R>,
  done: (found: A, looks: number) => boolean,
) =>
  Effect.gen(function* () {
    let seconds = 1;
    for (let looks = 1; ; looks++) {
      const found = yield* looks === 1
        ? look
        : Effect.retry(look, { times: 5, schedule: Schedule.spaced("10 seconds") });
      if (done(found, looks)) return found;
      yield* Effect.sleep(`${seconds} seconds`);
      seconds = Math.min(seconds * 1.5, 30);
    }
  });
