import * as NodeChildProcess from "node:child_process";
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
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };

let home: string;
let kernel: NodeChildProcess.ChildProcess;
const extensions = () => NodePath.join(home, "spaces", "default", "extensions");
const folder = () => NodePath.join(home, "project");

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

const active = Effect.gen(function* () {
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
    Stream.drop(1),
    Stream.filter(
      (all) => all.get("threads")?.state === "active" && all.get("scripted")?.state === "active",
    ),
    Stream.runHead,
  );
});

const invoke = <A>(id: string, input: object) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    // The command's output Schema decided this shape on the kernel's side.
    return (yield* client["command.invoke"]({ id, input })) as A;
  });

const why = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error._tag,
  );

const scripted = { instanceId: "scripted", model: "scripted-model" };

const createIn = (path: string, title?: string) =>
  Effect.suspend(() => {
    NodeFS.mkdirSync(path, { recursive: true });
    return invoke<{ threadId: string; branch: string | null }>("threads.create", {
      folder: path,
      modelSelection: scripted,
      accessMode: "full-access",
      ...(title === undefined ? {} : { title }),
    });
  });

/** One turn that sends `text` and answers `answer`, finished and waited for. */
const turn = (threadId: string, text: string, answer: string) =>
  Effect.gen(function* () {
    const sent = yield* invoke<{ messageId: string; sequence: number }>("threads.send", {
      threadId,
      text,
    });
    const next = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.text", {
      turn: next.turn,
      itemId: `answer-${next.turn}`,
      text: answer,
      completed: true,
    });
    yield* invoke("scripted.complete", { turn: next.turn });
    yield* invoke("threads.wait", { threadId, afterSequence: sent.sequence, timeoutSeconds: 60 });
    return sent.messageId;
  });

interface Match {
  readonly threadId: string;
  readonly title: string;
  readonly matchedIn: string;
  readonly excerpt: string;
  readonly messageId?: string;
  readonly author?: string;
}
const search = (query: string, limit?: number) =>
  Effect.map(
    invoke<{ matches: ReadonlyArray<Match> }>("threads.search", {
      query,
      ...(limit === undefined ? {} : { limit }),
    }),
    ({ matches }) => matches,
  );

const gitIn = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

beforeAll(async () => {
  const scratch = NodePath.join(REPO, ".scratch", "tmp");
  NodeFS.mkdirSync(scratch, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(scratch, "search-"));
  NodeFS.mkdirSync(folder());
  const target = NodePath.join(extensions(), "scripted");
  NodeFS.cpSync(NodePath.join(SCRIPTED, "src"), NodePath.join(target, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(SCRIPTED, "extension.json"),
    NodePath.join(target, "extension.json"),
  );
  kernel = NodeChildProcess.spawn(process.execPath, [MAIN, "serve"], {
    env: { ...process.env, UNBLOCK_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: kernel.stdout! });
  await new Promise<void>((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.includes("Kernel listening")) resolve();
    });
    kernel.once("exit", (code) => reject(new Error(`The kernel exited with code ${code}.`)));
  });
  await run(active);
});

afterAll(async () => {
  const exited = new Promise((resolve) => kernel.once("exit", resolve));
  kernel.kill();
  await exited;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("searching threads", () => {
  it(
    "finds threads by title, branch, project and finished message text, at most limit of them",
    SLOW,
    async () => {
      const repo = NodePath.join(home, "vorea");
      NodeFS.mkdirSync(repo, { recursive: true });
      gitIn(repo, "init", "-q");
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# vorea\n");
      gitIn(repo, "add", ".");
      gitIn(repo, "commit", "-q", "-m", "first");
      const result = await run(
        Effect.gen(function* () {
          const titled = yield* createIn(NodePath.join(home, "monodrive"), "Cache the sync index");
          const branched = yield* createIn(repo, "Plain work");
          const projected = yield* createIn(NodePath.join(home, "fsearch"), "Other work");
          const spoken = yield* createIn(NodePath.join(home, "configs"), "Dotfiles");
          const messageId = yield* turn(
            spoken.threadId,
            "Where do the keybindings live?",
            "The keybindings live in hyprland.conf under bindings.",
          );
          const streaming = yield* createIn(NodePath.join(home, "configs"), "Streaming");
          yield* invoke("threads.send", { threadId: streaming.threadId, text: "Explain it" });
          const live = yield* invoke<{ turn: number }>("scripted.next-turn", {
            threadId: streaming.threadId,
          });
          yield* invoke("scripted.text", {
            turn: live.turn,
            itemId: "live",
            text: "A quokkaword arrives.",
            completed: false,
          });
          const whileStreaming = yield* search("quokkaword");
          yield* invoke("scripted.text", {
            turn: live.turn,
            itemId: "live",
            text: "A quokkaword arrives, finished.",
            completed: true,
          });
          yield* invoke("scripted.complete", { turn: live.turn });
          yield* invoke("threads.wait", { threadId: streaming.threadId, timeoutSeconds: 60 });
          for (let n = 0; n < 25; n++)
            yield* createIn(NodePath.join(home, "bot-box"), `Bulk task ${n}`);
          const branchName = (branched.branch ?? "").split("/").at(-1) ?? "";
          return {
            ids: {
              titled: titled.threadId,
              branched: branched.threadId,
              projected: projected.threadId,
              spoken: spoken.threadId,
              streaming: streaming.threadId,
            },
            messageId,
            byTitle: yield* search("sync index"),
            byBranch: yield* search(branchName),
            branchName,
            byProject: yield* search("fsearch"),
            byMessage: yield* search("hyprland.conf"),
            whileStreaming,
            finished: yield* search("quokkaword"),
            capped: (yield* search("Bulk task", 5)).length,
            byDefault: (yield* search("Bulk task")).length,
            refused: yield* why(invoke("threads.search", { query: "Bulk", limit: 51 })),
          };
        }),
      );
      const { ids } = result;
      expect(result.byTitle).toEqual([
        {
          threadId: ids.titled,
          projectId: expect.any(String),
          title: "Cache the sync index",
          matchedIn: "title",
          excerpt: "Cache the sync index",
        },
      ]);
      expect(result.branchName.length).toBeGreaterThan(3);
      expect(result.byBranch).toContainEqual(
        expect.objectContaining({
          threadId: ids.branched,
          matchedIn: "branch",
          excerpt: expect.stringContaining(result.branchName),
        }),
      );
      expect(result.byProject).toEqual([
        expect.objectContaining({
          threadId: ids.projected,
          matchedIn: "project",
          excerpt: "fsearch",
        }),
      ]);
      expect(result.byMessage).toEqual([
        expect.objectContaining({
          threadId: ids.spoken,
          title: "Dotfiles",
          matchedIn: "message",
          author: "assistant",
          excerpt: "The keybindings live in hyprland.conf under bindings.",
          messageId: expect.any(String),
        }),
      ]);
      expect(result.whileStreaming).toEqual([]);
      expect(result.finished).toEqual([
        expect.objectContaining({ threadId: ids.streaming, matchedIn: "message" }),
      ]);
      expect(result.capped).toBe(5);
      expect(result.byDefault).toBe(20);
      expect(result.refused).toEqual(expect.any(String));
    },
  );

  it(
    "finds text inside a long thread at a position threads.read and threads.history reach",
    SLOW,
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const { threadId } = yield* createIn(NodePath.join(home, "unblock"), "Long thread");
          const sent: Array<string> = [];
          for (let n = 0; n < 60; n++) {
            sent.push(
              yield* turn(
                threadId,
                n === 3 ? "Find the needle in turn three." : `Question ${n}.`,
                `Answer ${n}.`,
              ),
            );
          }
          const found = yield* invoke<{
            totalMatches: number;
            activeIndex: number;
            match: {
              entryId: string;
              occurrence: number;
              position: number;
              historyCursor: string;
            } | null;
            entries: ReadonlyArray<{
              entryId: string;
              startIndex: number;
              count: number;
              position: number;
            }>;
          }>("threads.find", { threadId, query: "needle" });
          const page = yield* invoke<{
            items: ReadonlyArray<{ position: number; item: { type: string; messageId?: string } }>;
          }>("threads.history", { threadId, cursor: found.match?.historyCursor });
          const read = yield* invoke<{ items: ReadonlyArray<{ position: number }> }>(
            "threads.read",
            {
              threadId,
              view: "activity",
              afterPosition: (found.match?.position ?? 0) - 1,
              limit: 1,
            },
          );
          const many = yield* invoke<{
            totalMatches: number;
            activeIndex: number;
            entries: ReadonlyArray<unknown>;
          }>("threads.find", { threadId, query: "Answer", index: 30 });
          const none = yield* invoke<{ totalMatches: number; match: unknown }>("threads.find", {
            threadId,
            query: "absent words",
          });
          return {
            needle: sent[3],
            found,
            last: page.items.at(-1),
            read: read.items[0],
            many,
            none,
          };
        }),
      );
      expect(result.found).toEqual({
        snapshotSequence: expect.any(Number),
        totalMatches: 1,
        activeIndex: 0,
        match: {
          entryId: result.needle,
          runId: expect.any(String),
          occurrence: 0,
          position: expect.any(Number),
          historyCursor: expect.any(String),
        },
        entries: [
          {
            entryId: result.needle,
            runId: expect.any(String),
            startIndex: 0,
            count: 1,
            position: result.found.match?.position,
            historyCursor: result.found.match?.historyCursor,
          },
        ],
      });
      expect(result.last).toEqual(
        expect.objectContaining({
          position: result.found.match?.position,
          item: expect.objectContaining({ type: "user_message", messageId: result.needle }),
        }),
      );
      expect(result.read?.position).toBe(result.found.match?.position);
      expect(result.many).toMatchObject({ totalMatches: 60, activeIndex: 30 });
      expect(result.many.entries).toHaveLength(17);
      expect(result.none).toMatchObject({ totalMatches: 0, match: null });
    },
  );
});
