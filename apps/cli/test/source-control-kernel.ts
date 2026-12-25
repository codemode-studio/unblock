import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import { signInGh } from "./fake-gh.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import "./fake-tailscale.ts";
import { runOptions } from "./test-signal.ts";

export const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

export const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");

const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");

const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures/", import.meta.url));

export const PERSONAL = "gho_personalTokenThatMustNeverLeak0001";

export const WORK = "gho_workTokenThatMustNeverLeak0002";

export const SAVED = "ghp_savedTokenThatMustNeverLeak0003";

export const ROTATED = "ghp_rotatedTokenThatMustNeverLeak0004";

export const SIGNED_IN = [
  { login: "donnes-personal", token: PERSONAL, active: true },
  { login: "donnes-work", token: WORK },
];

const children: Array<NodeChildProcess.ChildProcess> = [];

const homes: Array<string> = [];

export let github: Awaited<ReturnType<typeof makeFakeGitHub>>;

beforeAll(async () => {
  github = await makeFakeGitHub();
  github.account("donnes-personal", PERSONAL);
  github.account("donnes-work", WORK);
  github.account("donnes-saved", SAVED);
  github.account("donnes-saved", ROTATED);
});

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  await github?.close();
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

export const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** Commits without `folder`'s index, whose lock the kernel takes a second after it makes a worktree. */
export const commitOnly = (folder: string, message: string) => {
  const commit = git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", message);
  git(folder, "update-ref", "-m", `commit: ${message}`, "HEAD", commit);
  return commit;
};

const install = (home: string, fixture: string) => {
  const target = NodePath.join(home, "spaces", "default", "extensions", fixture);
  NodeFS.cpSync(NodePath.join(FIXTURES, fixture, "src"), NodePath.join(target, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(FIXTURES, fixture, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
};

export const active = (all: ReadonlyMap<string, ExtensionStatus>, id: string) =>
  all.get(id)?.state === "active";

export const until = (predicate: (extensions: ReadonlyMap<string, ExtensionStatus>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        () => new Map<string, ExtensionStatus>(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((extension) => [extension.id, extension]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

export const invoke = (id: string, input: unknown, caller?: Caller) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["command.invoke"]({ id, input, ...(caller ? { caller } : {}) });
  });

export const refusal = (id: string, input: unknown, caller?: Caller) =>
  Effect.map(Effect.flip(invoke(id, input, caller)), (error) => error.message);

/** Where the kernel on `home` finds `owner/name` when Git reaches github.com over SSH. */
export const bareAt = (home: string, owner: string, name: string) =>
  NodePath.join(home, "remotes", owner, `${name}.git`);

/** Starts a kernel on a new home, or again on `again`'s home. */
export const startKernel = async (name: string, again?: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = again ?? NodeFS.mkdtempSync(NodePath.join(SCRATCH, `source-control-${name}-`));
  if (again === undefined) {
    homes.push(home);
    install(home, "git-folders");
    install(home, "scripted");
    install(home, "agent-variables");
    signInGh(home, SIGNED_IN);
  }
  const ssh = NodePath.join(home, "fake-ssh");
  NodeFS.mkdirSync(ssh, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(ssh, "ssh"),
    `#!/bin/sh\nfor last; do :; done\ncase "$last" in git-*-pack\\ *) cd "${home}/remotes" && exec sh -c "$last" ;; esac\n[ "$1" = "-G" ] || exit 255\ncase "$2" in *@github.com-personal) echo "hostname github.com" ;; *) echo "hostname \${2#*@}" ;; esac\n`,
    { mode: 0o755 },
  );
  const kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve", "--log-level", "debug"], {
    env: {
      ...process.env,
      PATH: `${ssh}${NodePath.delimiter}${process.env.PATH ?? ""}`,
      UNBLOCK_HOME: home,
      GH_TOKEN: "gho_fromTheKernelsShellNeverUsed",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(kernel);
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  const log: Array<string> = [];
  /** Resolves once the kernel logs a line after `from` that has `text`. */
  const logged = (text: string, from: number) =>
    new Promise<void>((resolve) => {
      if (log.slice(from).some((line) => line.includes(text))) return resolve();
      const listener = (line: string) => {
        if (!line.includes(text)) return;
        lines.off("line", listener);
        resolve();
      };
      lines.on("line", listener);
    });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      log.push(line);
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const connected = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    );
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
    Effect.runPromise(connected(effect), runOptions());
  await run(
    until(
      (all) =>
        active(all, "git") &&
        active(all, "git-folders") &&
        active(all, "threads") &&
        active(all, "scripted") &&
        active(all, "agent-variables") &&
        active(all, "agent-claude") &&
        active(all, "source-control") &&
        active(all, "github") &&
        active(all, "inbox"),
    ),
  );
  await run(
    Effect.all([
      invoke("settings.set", { id: "git.fetchInterval", value: 0 }),
      invoke("settings.set", { id: "inbox.pollInterval", value: 0 }),
      invoke("settings.set", { id: "github.apiUrl", value: github.url }),
    ]),
  );
  /** Kills it as a crash would, and waits until it is gone. */
  const kill = async () => {
    const exited = new Promise((resolve) => kernel.once("exit", resolve));
    kernel.kill("SIGKILL");
    await exited;
  };
  return { home, run, log, logged, kill };
};

/** A checkout of `owner/name` on github.com, on `branch`, listed as a project folder. */
export const checkout = async (
  kernel: Awaited<ReturnType<typeof startKernel>>,
  owner: string,
  name: string,
  branch = "main",
  origin = `https://github.com/${owner}/${name}.git`,
) => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(kernel.home, "repo-")));
  const work = NodePath.join(root, name);
  NodeFS.mkdirSync(work);
  git(work, "init", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(work, "README.md"), `${name}\n`);
  git(work, "add", "README.md");
  git(work, "commit", "-m", `Start ${name}`);
  git(work, "remote", "add", "origin", origin);
  if (branch !== "main") git(work, "switch", "-c", branch);
  await kernel.run(
    invoke("settings.set", {
      id: "git-folders.folders",
      value: [{ path: work, kind: "project" }],
    }),
  );
  return work;
};

/** The files under `folder`, outside `skipped`, that hold any of `values`. */
export const filesHolding = (
  folder: string,
  values: ReadonlyArray<string>,
  skipped: ReadonlyArray<string> = [],
): Array<string> =>
  NodeFS.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(folder, entry.name);
    if (skipped.includes(path)) return [];
    if (entry.isDirectory()) return filesHolding(path, values, skipped);
    if (!entry.isFile()) return [];
    const text = NodeFS.readFileSync(path, "latin1");
    return values.some((value) => text.includes(value)) ? [path] : [];
  });

export const stopKernel = (home: string) =>
  new Promise<void>((resolve, reject) =>
    NodeChildProcess.execFile(
      process.execPath,
      [MAIN, "stop"],
      { env: { ...process.env, UNBLOCK_HOME: home } },
      (error) => (error === null ? resolve() : reject(error)),
    ),
  );
