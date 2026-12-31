import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";

import { thrownIn } from "../apps/cli/src/crash.ts";
import { launchLockPath, spaceLockPath, tryAcquireExclusive } from "../apps/cli/src/file-lock.ts";
import {
  compileCache,
  DEFAULT_SPACE,
  isSpaceId,
  SPACE_DATABASES,
} from "../apps/cli/src/home-pure.ts";

/** `un status` exits with this when no kernel runs. */
const NOT_RUNNING = 3;
const LOCKED_WITHIN = 10_000;
/** How long a kernel someone is starting right now may take, after which it runs and is stopped. */
const LAUNCHED_WITHIN = 90_000;

export type Ran = SpawnSyncReturns<string>;

export interface Failure {
  readonly version: string;
  readonly commit: string;
  readonly reason: string;
}

type Un = (...args: ReadonlyArray<string>) => Ran;

/** The `un` of the copy in `tree`, on `home`. */
export const unOf =
  (tree: string, home: string): Un =>
  (...args) =>
    spawnSync(path.join(tree, "bin/un"), args, {
      cwd: os.homedir(),
      env: { ...process.env, UNBLOCK_HOME: home },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

export interface Versions {
  readonly home: string;
  /** The space to start when no kernel runs on the home. */
  readonly space: string | undefined;
  /** Runs the `un` of the version in use, which `point` and `back` change. */
  readonly un: Un;
  /** Puts the new version in use. */
  readonly point: () => void;
  /** Puts the version before in use again, whether or not `point` finished. Left out when it is gone. */
  readonly back?: () => void;
}

/** How a switch that went back ended. */
export interface WentBack {
  readonly reason: string;
  /** False when the version before isn't running on its own data again, so nothing may be tidied up. */
  readonly recovered: boolean;
}

interface Status {
  readonly extensions: {
    readonly active: ReadonlyArray<string>;
    readonly failed: ReadonlyArray<{
      readonly id: string;
      readonly state: string;
      readonly error: string;
    }>;
  };
}

/** A kernel didn't stop, so the version in use stays. */
export class SwitchRefused extends Error {}

export const firstLine = (text: string | null | undefined) =>
  text
    ?.split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "";

export const reasonOf = (ran: Ran) =>
  thrownIn(ran.stderr ?? "") ||
  firstLine(ran.stderr) ||
  firstLine(ran.stdout) ||
  ran.error?.message ||
  (ran.signal ? `killed by ${ran.signal}` : `exited with code ${ran.status ?? 1}`);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs `body` with the locks on `files`, waiting up to `within` milliseconds for another process to drop them. */
export const holding = async <A>(
  files: ReadonlyArray<string>,
  within: number,
  busy: string,
  body: () => A | Promise<A>,
): Promise<A> => {
  const deadline = Date.now() + within;
  const held: Array<DatabaseSync> = [];
  try {
    for (const file of files) {
      for (;;) {
        const lock = tryAcquireExclusive(file);
        if (lock !== "busy") {
          held.push(lock);
          break;
        }
        if (Date.now() >= deadline) throw new Error(busy);
        await setTimeout(50);
      }
    }
    return await body();
  } finally {
    for (const lock of held) lock.close();
  }
};

const statusOf = (un: Un, space: string) => {
  const ran = un("status", "--json", "--space", space);
  if (ran.status === NOT_RUNNING) return undefined;
  if (ran.status !== 0) throw new SwitchRefused(reasonOf(ran));
  return JSON.parse(ran.stdout) as Status;
};

const spacesOf = (home: string) => {
  const spaces = path.join(home, "spaces");
  return fs.existsSync(spaces) ? fs.readdirSync(spaces).filter(isSpaceId) : [];
};

/** The spaces on `home` with a kernel, and what each one says. */
export const runningSpaces = (home: string, un: Un) => {
  const running = new Map<string, Status>();
  for (const space of spacesOf(home)) {
    const status = statusOf(un, space);
    if (status !== undefined) running.set(space, status);
  }
  return running;
};

const fileOf = (home: string, space: string, name: string) =>
  path.join(home, "spaces", space, name);

/** Copies the databases of `spaces` and answers which there were. No kernel may run on them. */
const copyDatabases = (home: string, spaces: ReadonlyArray<string>, copies: string) => {
  if (fs.existsSync(copies)) fs.renameSync(copies, `${copies}-${Date.now()}`);
  const copied = new Set<string>();
  for (const space of spaces) {
    for (const name of SPACE_DATABASES) {
      const file = fileOf(home, space, name);
      if (!fs.existsSync(file)) continue;
      const db = new DatabaseSync(file);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      if ((fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) {
        throw new Error(`${file} is still in use.`);
      }
      const copy = path.join(copies, space, name);
      fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_FICLONE);
      copied.add(copy);
    }
  }
  return copied;
};

/** Moves each copy back where it came from, which takes no more disk, and forgets it. */
const restoreDatabases = (
  home: string,
  spaces: ReadonlyArray<string>,
  copies: string,
  copied: Set<string>,
) => {
  for (const space of spaces) {
    for (const name of SPACE_DATABASES) {
      const file = fileOf(home, space, name);
      const copy = path.join(copies, space, name);
      const back = copied.has(copy);
      if (back && !fs.existsSync(copy)) throw new Error(`The copy of ${file} is gone.`);
      for (const end of ["-wal", "-shm", "-journal"]) fs.rmSync(`${file}${end}`, { force: true });
      if (back) fs.renameSync(copy, file);
      else fs.rmSync(file, { force: true });
    }
  }
  fs.rmSync(copies, { recursive: true, force: true });
};

/** What went wrong in `body`, or nothing. */
const problemIn = async (body: () => unknown) => {
  try {
    await body();
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
};

/** Which built-in that worked in the kernel of `space` `before` doesn't load in the one now. */
const lostBuiltin = ({ home, un }: Versions, space: string, before: Status | undefined) => {
  if (before === undefined) return undefined;
  const now = statusOf(un, space);
  if (now === undefined) return `The kernel of space ${space} stopped right after it started.`;
  const lost = now.extensions.failed.find(
    ({ id, state }) =>
      state !== "active" &&
      before.extensions.active.includes(id) &&
      !fs.existsSync(path.join(home, "spaces", space, "extensions", id)),
  );
  return lost && `${lost.id} didn’t load: ${firstLine(lost.error)}`;
};

/** Ends a kernel this started that didn't stop when asked. */
const end = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

const switchAlone = async (
  versions: Versions,
  running: ReadonlyMap<string, Status>,
): Promise<WentBack | undefined> => {
  const { home, un } = versions;
  const spaces = running.size > 0 ? [...running.keys()] : [versions.space ?? DEFAULT_SPACE];
  const copies = path.join(home, "before-update");
  const started = new Map<string, number>();
  const start = (space: string) => {
    const ran = un("serve", "--detach", "--space", space);
    if (ran.status !== 0) throw new Error(reasonOf(ran));
    started.set(space, (JSON.parse(ran.stdout) as { pid: number }).pid);
  };
  const stopAll = () => spaces.map((space) => un("stop", "--space", space));
  const withoutKernels = (body: () => void) =>
    holding(
      spaces.map((space) => spaceLockPath(home, space)),
      LOCKED_WITHIN,
      "A kernel still holds its space.",
      body,
    );
  const startAll = async () => {
    const problems = [];
    for (const space of spaces) problems.push(await problemIn(() => start(space)));
    return problems.find((problem) => problem !== undefined);
  };

  const refused = stopAll().find(({ status }) => status !== 0);
  if (refused !== undefined) {
    await startAll();
    throw new SwitchRefused(reasonOf(refused));
  }

  await problemIn(() => fs.rmSync(compileCache(home), { recursive: true, force: true }));
  let copied: Set<string> | undefined;
  const problem = await problemIn(async () => {
    await withoutKernels(() => {
      copied = copyDatabases(home, spaces, copies);
      versions.point();
    });
    for (const space of spaces) {
      start(space);
      const lost = lostBuiltin(versions, space, running.get(space));
      if (lost !== undefined) throw new Error(lost);
    }
  });
  if (problem === undefined) {
    fs.rmSync(copies, { recursive: true, force: true });
    return undefined;
  }

  for (const [index, { status }] of stopAll().entries()) {
    const pid = started.get(spaces[index]!);
    if (status !== 0 && pid !== undefined) end(pid);
  }
  const { back } = versions;
  const stuck = back && (await problemIn(back));
  const data = await problemIn(() =>
    withoutKernels(() => {
      if (copied !== undefined) restoreDatabases(home, spaces, copies, copied);
    }),
  );
  const old = stuck ?? data ?? (back && (await startAll()));
  return {
    recovered: back !== undefined && stuck === undefined && data === undefined,
    reason: [
      problem,
      stuck && `The version before couldn’t be put back in use: ${stuck}`,
      data &&
        `The data from before the update couldn’t be put back, so nothing was started: ${data} It is in ${copies}.`,
      !stuck && !data && old && `The version before didn’t start either: ${old}`,
    ]
      .filter(Boolean)
      .join(" "),
  };
};

/**
 * Stops every kernel on the home, puts the new version in use and starts them again. When one
 * doesn't start, or lost a built-in, the version before and its databases come back, and this
 * answers why. Nobody can open a space meanwhile: the desktop waits until this is over.
 */
export const switchVersion = async (versions: Versions) => {
  const { home, un } = versions;
  const asked = versions.space ?? DEFAULT_SPACE;
  const spaces = new Set([...spacesOf(home), asked]);
  try {
    return await holding(
      [...spaces].map((space) => launchLockPath(home, space)),
      LAUNCHED_WITHIN,
      "A kernel is being started. Try again in a moment.",
      () => {
        const running = runningSpaces(home, un);
        const stopped = [...spaces].filter(
          (space) => !running.has(space) && (running.size > 0 || space !== asked),
        );
        return holding(
          stopped.map((space) => spaceLockPath(home, space)),
          LOCKED_WITHIN,
          "A space is in use by another command. Try again when it is done.",
          () => switchAlone(versions, running),
        );
      },
    );
  } catch (error) {
    throw new SwitchRefused(messageOf(error));
  }
};
