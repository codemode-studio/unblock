import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { GIT_ENV, writeGitConfig } from "../../../scripts/git-isolation.ts";
import { socketPaths } from "../src/paths.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const SLOW = { timeout: 120_000 };

interface State {
  readonly phase: string;
  readonly track: string;
  readonly reason?: string;
  readonly current?: { readonly version: string | null; readonly commit: string };
  readonly available?: { readonly version: string; readonly commit: string };
  readonly step?: string;
  readonly error?: string;
  readonly failed?: { readonly version: string; readonly reason: string };
}

const KERNEL = `import ${JSON.stringify(NodePath.join(REPO, "apps/cli/src/main.ts"))};\n`;
const BROKEN_KERNEL = `console.error("This release cannot start."); process.exit(1);\n`;
const BUILD = `import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const root = path.join(import.meta.dirname, "..");
console.log(JSON.stringify({ step: "install" }));
console.log(JSON.stringify({ step: "build" }));
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
fs.mkdirSync(path.join(root, ".scratch"), { recursive: true });
fs.writeFileSync(path.join(root, ".scratch/stable.json"), JSON.stringify({ commit }));
`;
const BROKEN_BUILD = `console.error("error[E0425]: cannot find value in this scope"); process.exit(101);\n`;

interface Release {
  readonly tag: string;
  readonly kernel?: string;
  readonly build?: string;
}

const run = (cwd: string, command: string, args: ReadonlyArray<string>, env = {}) =>
  NodeChildProcess.spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...GIT_ENV, ...env },
    encoding: "utf8",
  });

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const ran = run(cwd, "git", args);
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
};

const folders: Array<{ readonly home: string; readonly base: string; readonly stable: string }> =
  [];

/**
 * A stable checkout at the first release, pinned and built, of a repository whose origin is a
 * local remote holding every release as a tag. Each release's kernel is this checkout's, and its
 * build writes the stable marker as the real one does, unless the release says otherwise.
 */
const fixture = (releases: ReadonlyArray<Release>) => {
  writeGitConfig();
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  const base = NodeFS.mkdtempSync(NodePath.join(scratch, "updater-"));
  const remote = NodePath.join(base, "remote.git");
  const work = NodePath.join(base, "work");
  const clone = NodePath.join(base, "clone");
  const stable = NodePath.join(base, "stable");
  const home = NodePath.join(base, "home");
  git(base, "init", "--quiet", "--bare", remote);
  git(base, "init", "--quiet", work);
  for (const release of releases) {
    const write = (file: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(work, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(work, file), text);
    };
    write("apps/cli/src/main.ts", release.kernel ?? KERNEL);
    write("scripts/stable.ts", release.build ?? BUILD);
    write("RELEASE", release.tag);
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", release.tag);
    git(work, "tag", release.tag);
  }
  git(work, "push", "--quiet", remote, "HEAD:refs/heads/main", "--tags");
  git(base, "clone", "--quiet", remote, clone);
  git(clone, "worktree", "add", "--quiet", "--detach", stable, releases[0]!.tag);
  NodeFS.mkdirSync(NodePath.join(stable, ".scratch"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(stable, ".scratch/stable.json"),
    JSON.stringify({ commit: git(stable, "rev-parse", "HEAD") }),
  );
  const env = { UNBLOCK_HOME: home, UNBLOCK_STABLE_CHECKOUT: stable };
  const un = (...args: ReadonlyArray<string>) =>
    run(base, process.execPath, [NodePath.join(stable, "apps/cli/src/main.ts"), ...args], env);
  const started = un("serve", "--detach");
  if (started.status !== 0) throw new Error(started.stderr);
  folders.push({ home, base, stable });

  const command = (id: string, input: object = {}) => {
    const ran = un("run", id, "--input", JSON.stringify(input));
    if (ran.status !== 0) throw new Error(ran.stderr.trim());
    return JSON.parse(ran.stdout) as State;
  };
  const refusal = (id: string, input: object = {}) => {
    const ran = un("run", id, "--input", JSON.stringify(input));
    expect(ran.status).not.toBe(0);
    return ran.stderr.trim();
  };
  const connected = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          KernelClient.layerLocalSocket.pipe(
            Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
          ),
        ),
        Effect.scoped,
      ),
      runOptions(),
    );
  const as = (caller: Caller, id: string) =>
    connected(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        return yield* client["command.invoke"]({ id, input: {}, caller });
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      ),
    );
  /**
   * Prepares the update and answers the states updater.state went through, from the one before
   * until it is ready or failed.
   */
  const prepare = async () => {
    let subscribed!: () => void;
    const following = new Promise<void>((resolve) => {
      subscribed = resolve;
    });
    const seen: Array<State> = [];
    const done = connected(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* client["stream.subscribe"]({ id: "updater.state", input: {} }).pipe(
          Stream.map(({ item }) => item as State),
          Stream.takeUntil((state) => {
            subscribed();
            seen.push(state);
            return state.phase === "ready" || state.error !== undefined;
          }),
          Stream.runDrain,
        );
      }),
    );
    await following;
    command("updater.prepare");
    await done;
    return seen;
  };
  /** Resolves once the restart that `updater.restart` began has written how it went. */
  const restarted = () => {
    const report = `${stable}.update.json`;
    return new Promise<unknown>((resolve) => {
      const done = () => {
        if (!NodeFS.existsSync(report)) return false;
        watcher.close();
        resolve(JSON.parse(NodeFS.readFileSync(report, "utf8")));
        return true;
      };
      const watcher = NodeFS.watch(base, done);
      done();
    });
  };
  const head = () => git(stable, "rev-parse", "HEAD");
  const tagged = (tag: string) => git(clone, "rev-parse", `${tag}^{commit}`);
  return { stable, command, refusal, as, prepare, restarted, head, tagged, un };
};

afterEach(() => {
  for (const { home, base, stable } of folders.splice(0)) {
    run(base, process.execPath, [NodePath.join(REPO, "apps/cli/src/main.ts"), "stop"], {
      UNBLOCK_HOME: home,
    });
    for (const slot of [stable, `${stable}.a`, `${stable}.b`]) {
      if (NodeFS.existsSync(slot)) NodeFS.rmSync(slot, { recursive: true, force: true });
    }
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});

describe("updates to the stable checkout", () => {
  it(
    "offers each track's newest release, refuses a thread's agent and keeps the running version when a build fails",
    SLOW,
    async () => {
      const { command, refusal, as, prepare, head, tagged } = fixture([
        { tag: "v0.1.0" },
        { tag: "v0.1.1-nightly.1", build: BROKEN_BUILD },
      ]);
      const stable = command("updater.check");
      expect(stable).toMatchObject({
        phase: "idle",
        track: "stable",
        current: { version: "0.1.0", commit: tagged("v0.1.0") },
      });
      expect(stable.available).toBeUndefined();
      expect(refusal("updater.prepare")).toContain("Unblock is up to date.");

      command("settings.set", { id: "settings.updateTrack", value: "nightly" });
      const nightly = command("updater.check");
      expect(nightly).toMatchObject({
        phase: "idle",
        track: "nightly",
        available: { version: "0.1.1-nightly.1", commit: tagged("v0.1.1-nightly.1") },
      });

      const agent = { who: "agent", thread: "thread-1", level: "full-access" } as const;
      for (const id of ["updater.prepare", "updater.restart"]) {
        expect(await as(agent, id)).toContain("A thread's agent can check for updates but not");
      }
      expect(refusal("updater.restart")).toContain("No update is ready.");

      const settled = (await prepare()).at(-1)!;
      expect(settled.phase).toBe("idle");
      expect(settled.error).toContain(
        "Couldn’t prepare the update: Building 0.1.1-nightly.1 failed",
      );
      expect(settled.error).toContain("error[E0425]");
      expect(head()).toBe(tagged("v0.1.0"));
      expect(command("updater.check")).toMatchObject({
        phase: "idle",
        current: { version: "0.1.0" },
        available: { version: "0.1.1-nightly.1" },
      });
    },
  );

  it("builds the release beside the running one and restarts into it", SLOW, async () => {
    const { stable, command, prepare, restarted, head, tagged } = fixture([
      { tag: "v0.1.0" },
      { tag: "v0.2.0" },
    ]);
    expect(command("updater.check").available?.version).toBe("0.2.0");
    const steps = await prepare();
    expect(steps.flatMap((state) => (state.step ? [state.step] : []))).toEqual(
      expect.arrayContaining(["checkout", "install", "build"]),
    );
    expect(steps.at(-1)).toMatchObject({ phase: "ready", available: { version: "0.2.0" } });
    expect(head()).toBe(tagged("v0.1.0"));

    const report = restarted();
    expect(command("updater.restart").phase).toBe("restarting");
    expect(await report).toEqual({ updated: { from: "0.1.0", to: "0.2.0" } });
    expect(NodeFS.readlinkSync(stable)).toBe("stable.b");
    expect(head()).toBe(tagged("v0.2.0"));
    expect(command("updater.check")).toMatchObject({
      phase: "idle",
      current: { version: "0.2.0", commit: tagged("v0.2.0") },
    });
  });

  it("goes back to the running version when the new one does not start", SLOW, async () => {
    const { stable, command, prepare, restarted, head, tagged } = fixture([
      { tag: "v0.1.0" },
      { tag: "v0.2.0", kernel: BROKEN_KERNEL },
    ]);
    command("updater.check");
    expect((await prepare()).at(-1)?.phase).toBe("ready");

    const report = restarted();
    command("updater.restart");
    expect(await report).toMatchObject({
      failed: { version: "0.2.0", reason: expect.stringContaining("This release cannot start.") },
    });
    expect(NodeFS.readlinkSync(stable)).toBe("stable.a");
    expect(head()).toBe(tagged("v0.1.0"));
    expect(command("updater.check")).toMatchObject({
      phase: "ready",
      current: { version: "0.1.0" },
      available: { version: "0.2.0" },
      failed: { version: "0.2.0", reason: expect.stringContaining("This release cannot start.") },
    });
  });
});
