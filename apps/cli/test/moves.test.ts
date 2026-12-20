import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 180_000 };
const REMOTE = "https://git.example.invalid/donnes/monodrive.git";

const children: Array<NodeChildProcess.ChildProcess> = [];
let root: string;

afterAll(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return undefined;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      return exited;
    }),
  );
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const invoke = <A>(id: string, input: unknown = {}) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const active = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.filter((all) => ids.every((id) => all.get(id)?.state === "active")),
      Stream.runHead,
    );
  });

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A kernel on its own home with the scripted agent, listening on 127.0.0.1 and named `name`. */
const startKernel = async (name: string) => {
  const home = NodePath.join(root, name);
  const scripted = NodePath.join(home, "spaces", "default", "extensions", "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(scripted, "src"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(scripted, "extension.json"),
  );
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  const run = <A, E>(effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>) =>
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
  const url = await run(
    Effect.gen(function* () {
      yield* active(["threads", "scripted", "machines"]);
      yield* invoke("settings.set", { id: "machines.name", value: name });
      yield* invoke("settings.set", {
        id: "machines.listen",
        value: { enabled: true, host: "127.0.0.1", port: 0 },
      });
      const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status");
      return listen.url ?? "";
    }),
  );
  return { name, home, url, run };
};

type Kernel = Awaited<ReturnType<typeof startKernel>>;

const un = (home: string, args: ReadonlyArray<string>, input?: string) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", UNBLOCK_LOG_LEVEL: "" },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin!.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** A clone of the shared repository under `<home>/repos`, whose origin is one remote both know. */
const checkout = (kernel: Kernel) => {
  const origin = NodePath.join(root, "origin.git");
  if (!NodeFS.existsSync(origin)) {
    const seed = NodePath.join(root, "seed");
    NodeFS.mkdirSync(NodePath.join(seed, "src"), { recursive: true });
    gitIn(root, "init", "-q", "--bare", "--initial-branch=main", origin);
    gitIn(seed, "init", "-q", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(seed, "src", "app.ts"), "export const version = 1;\n");
    gitIn(seed, "add", ".");
    gitIn(seed, "commit", "-q", "-m", "start");
    gitIn(seed, "push", "-q", origin, "main");
  }
  const at = NodePath.join(kernel.home, "repos", "monodrive");
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  gitIn(root, "clone", "-q", "--origin", "local", origin, at);
  gitIn(at, "remote", "add", "origin", REMOTE);
  return at;
};

const scripted = { instanceId: "scripted", model: "scripted-model" };

/** Resolves once `folder` holds no attachment but pending uploads, as the folder reports changes. */
const gone = (folder: string) =>
  new Promise<void>((resolve, reject) => {
    const left = () => NodeFS.readdirSync(folder).some((name) => !name.startsWith("pending-"));
    const signal = runOptions()?.signal;
    const onAbort = () => {
      watcher.close();
      reject(new Error(`Attachments stayed in ${folder}.`));
    };
    const done = () => {
      watcher.close();
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const watcher = NodeFS.watch(folder, () => {
      if (!left()) done();
    });
    if (signal !== undefined) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (!left()) done();
  });

describe("moving a thread to a linked machine", () => {
  let fsearch: Kernel;
  let botBox: Kernel;

  beforeAll(async () => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "moves-")));
    [fsearch, botBox] = await Promise.all([startKernel("fsearch"), startKernel("bot-box")]);
    checkout(fsearch);
    checkout(botBox);
    await botBox.run(
      invoke("settings.set", {
        id: "threads.linkFolders",
        value: [NodePath.join(botBox.home, "repos")],
      }),
    );
    const pairing = await un(botBox.home, ["pair", "--link", "--level", "auto-accept-edits"]);
    expect(pairing.code, pairing.stderr).toBe(0);
    const linked = await un(
      fsearch.home,
      ["link", botBox.url, "--as", "bot-box"],
      `${pairing.stdout.split("\n")[0] ?? ""}\n`,
    );
    expect(linked.code, linked.stderr).toBe(0);
  }, SLOW.timeout);

  it(
    "moves a message's attachments, which the continuation of its stopped run carries there, and deleting the thread there removes them",
    SLOW,
    async () => {
      const bytes = Buffer.from("Cache the index.\n");
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const sent = await fsearch.run(
        Effect.gen(function* () {
          const made = yield* invoke<{ threadId: string }>("threads.create", {
            folder: NodePath.join(fsearch.home, "repos", "monodrive"),
            modelSelection: scripted,
            accessMode: "auto",
          });
          const begun = yield* invoke<{ attachmentId: string }>("threads.attachmentBegin", {
            name: "plan.md",
            mimeType: "text/markdown",
            size: bytes.length,
            sha256,
          });
          yield* invoke("threads.attachmentChunk", {
            attachmentId: begun.attachmentId,
            index: 0,
            data: bytes.toString("base64"),
          });
          yield* invoke("threads.attachmentFinish", { attachmentId: begun.attachmentId });
          yield* invoke("threads.send", {
            threadId: made.threadId,
            text: "Follow the plan.",
            attachments: [begun.attachmentId],
          });
          yield* invoke("scripted.next-turn", { threadId: made.threadId });
          yield* invoke("threads.interrupt", { threadId: made.threadId });
          yield* invoke("threads.wait", { threadId: made.threadId, timeoutSeconds: 60 });
          const options = yield* invoke<{
            options: ReadonlyArray<{ sends: string; stays: string }>;
          }>("threads.handoffOptions", { threadId: made.threadId, machine: "bot-box" });
          const moved = yield* invoke<{ handoff: { threadId: string }; done: boolean }>(
            "threads.handoff",
            { threadId: made.threadId, machine: "bot-box", timeoutSeconds: 120 },
          );
          return { options, moved };
        }),
      );
      const arrived = sent.moved.handoff.threadId;
      const attachments = NodePath.join(
        botBox.home,
        "spaces",
        "default",
        "data",
        "threads",
        "userdata",
        "attachments",
      );
      const kept = () =>
        NodeFS.existsSync(attachments)
          ? NodeFS.readdirSync(attachments).filter((name) => !name.startsWith("pending-"))
          : [];
      const there = await botBox.run(
        Effect.gen(function* () {
          const { thread } = yield* invoke<{ thread: { latestRunId: string | null } }>(
            "threads.read",
            { threadId: arrived },
          );
          for (;;) {
            const turn = yield* invoke<{
              turn: number;
              runId: string;
              attachments: ReadonlyArray<{ name: string; sha256: string | null }>;
            }>("scripted.next-turn", { threadId: arrived });
            yield* invoke("scripted.complete", { turn: turn.turn });
            if (turn.runId === thread.latestRunId) return turn;
          }
        }),
      );
      const stored = kept();
      const history = await botBox.run(
        invoke<{ items: ReadonlyArray<{ text: string | null }> }>("threads.read", {
          threadId: arrived,
          afterPosition: -1,
        }),
      );
      await botBox.run(
        Effect.gen(function* () {
          yield* invoke("threads.wait", { threadId: arrived, timeoutSeconds: 60 });
          yield* invoke("threads.delete", { threadId: arrived });
        }),
      );

      expect(sent.moved.done).toBe(true);
      expect(sent.options.options[0]?.sends).toContain("with its newest attachment of 1 KiB");
      expect(sent.options.options[0]?.stays).not.toContain("attachments");
      expect(there.attachments).toEqual([{ ...there.attachments[0], name: "plan.md", sha256 }]);
      expect(
        history.items.some(
          (item) =>
            item.text?.startsWith("Follow the plan.") === true &&
            item.text.includes(`[Attached, kept on this machine at: plan.md (${attachments}/`),
        ),
      ).toBe(true);
      expect(stored).toHaveLength(1);
      await gone(attachments);
    },
  );
});
