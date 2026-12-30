import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, beforeAll } from "vite-plus/test";

import {
  gatedRelay,
  invoke,
  type Kernel,
  link,
  makeGate,
  makeRoot,
  openGate,
  root,
  SLOW,
  startKernel,
  un,
} from "./linked-kernels.ts";

export * from "./linked-kernels.ts";

export const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** In front of bot-box. */
export const gate = makeGate();

export const open = () => openGate(gate);

export const scripted = { instanceId: "scripted", model: "scripted-model" };

export const nextTurn = (threadId: string) =>
  invoke<{
    turn: number;
    runId: string;
    text: string;
    accessMode: string;
    cwd: string | null;
    mcp?: { url: string; authorization: string };
  }>("scripted.next-turn", { threadId });

export const complete = (turn: number) => invoke("scripted.complete", { turn });

export interface Move {
  readonly state: string;
  readonly machine: string;
  readonly threadId?: string;
  readonly error?: string;
}

export interface Read {
  readonly thread: {
    readonly latestRunId: string | null;
    readonly worktreePath: string | null;
    readonly move?: Move;
  };
}

export interface Moved {
  readonly handoff: {
    readonly state: string;
    readonly threadId?: string;
    readonly handoffId: string;
    readonly confirmingImport?: boolean;
  };
  readonly done: boolean;
  readonly next: string;
  readonly sends: string;
}

export const seed = (name: string) => {
  const origin = NodePath.join(root, `${name}.git`);
  const source = NodePath.join(root, `${name}-seed`);
  NodeFS.mkdirSync(NodePath.join(source, "src"), { recursive: true });
  gitIn(root, "init", "-q", "--bare", "--initial-branch=main", origin);
  gitIn(source, "init", "-q", "--initial-branch=main");
  NodeFS.writeFileSync(NodePath.join(source, "src", "app.ts"), "export const version = 1;\n");
  NodeFS.writeFileSync(NodePath.join(source, ".gitignore"), ".env\n");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-q", "-m", "start");
  gitIn(source, "push", "-q", origin, "main");
  return origin;
};

/** A clone under `<home>/repos/<name>` whose origin names a server both machines know, and `local` the copy here. */
const checkout = (kernel: Kernel, name: string) => {
  const at = NodePath.join(kernel.home, "repos", name);
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  gitIn(root, "clone", "-q", "--origin", "local", NodePath.join(root, `${name}.git`), at);
  gitIn(at, "remote", "add", "origin", `https://git.example.invalid/donnes/${name}.git`);
  return at;
};

export let fsearch: Kernel;

export let botBox: Kernel;

let here: string;

export let there: string;

let close: () => Promise<void>;

export let relayUrl: string;

export let ownThread: string;

export const newThread = (folder = here, extra: object = {}) =>
  fsearch.run(
    invoke<{ threadId: string; worktreePath: string }>("threads.create", {
      folder,
      modelSelection: scripted,
      accessMode: "full-access",
      ...extra,
    }),
  );

export const handoff = (threadId: string, timeoutSeconds = 120) =>
  fsearch.run(invoke<Moved>("threads.handoff", { threadId, machine: "bot-box", timeoutSeconds }));

export const read = (kernel: Kernel, threadId: string) =>
  kernel.run(invoke<Read>("threads.read", { threadId }));

/** Completes every scripted turn up to the one of the thread's latest run, then waits on it. */
export const finishRun = (kernel: Kernel, threadId: string) =>
  kernel.run(
    Effect.gen(function* () {
      const { thread } = yield* invoke<Read>("threads.read", { threadId });
      for (;;) {
        const turn = yield* nextTurn(threadId);
        yield* complete(turn.turn);
        if (turn.runId === thread.latestRunId) break;
      }
      yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
    }),
  );

export const movedHere = (kernel: Kernel) =>
  kernel.run(
    Effect.map(
      invoke<{ threads: ReadonlyArray<{ threadId: string }> }>("threads.list", { limit: 100 }),
      ({ threads }) =>
        threads.map((thread) => thread.threadId).filter((id) => id.startsWith("thread:import:")),
    ),
  );

beforeAll(async () => {
  makeRoot("handoff-");
  [fsearch, botBox] = await Promise.all([startKernel("fsearch"), startKernel("bot-box")]);
  seed("monodrive");
  seed("fsearch");
  here = checkout(fsearch, "monodrive");
  there = checkout(botBox, "monodrive");
  checkout(fsearch, "fsearch");
  gate.target = botBox.url;
  const opened = await gatedRelay(gate);
  close = opened.close;
  relayUrl = opened.url;
  await link(fsearch, botBox, "auto-accept-edits", relayUrl);
  await link(botBox, fsearch, "auto-accept-edits");
  ownThread = (
    await botBox.run(
      invoke<{ threadId: string }>("threads.create", {
        folder: there,
        modelSelection: scripted,
        accessMode: "full-access",
        workspace: { type: "folder" },
      }),
    )
  ).threadId;
}, SLOW.timeout);

afterAll(async () => {
  open();
  await close?.();
  await Promise.all(
    [fsearch, botBox].flatMap((kernel) =>
      kernel === undefined ? [] : [un(kernel.home, ["stop"])],
    ),
  );
  NodeFS.rmSync(root, { recursive: true, force: true });
});
