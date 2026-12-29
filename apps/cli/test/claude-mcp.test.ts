import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { invoke, start } from "./scripted-kernel.ts";

const FIXTURES = NodeURL.fileURLToPath(new URL("./fixtures", import.meta.url));

let kernel: Awaited<ReturnType<typeof start>>;
let folder: string;
let notes: string;

beforeAll(async () => {
  const scratch = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
  NodeFS.mkdirSync(scratch, { recursive: true });
  folder = NodeFS.mkdtempSync(NodePath.join(scratch, "claude-mcp-config-"));
  notes = NodePath.join(folder, "notes");
  NodeFS.mkdirSync(notes);
  NodeFS.writeFileSync(
    NodePath.join(folder, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        notes: {
          command: process.execPath,
          args: [NodePath.join(FIXTURES, "fake-mcp", "server.mjs"), notes],
        },
      },
    }),
  );
  kernel = await start("claude-mcp-", {
    PATH: `${NodePath.join(FIXTURES, "fake-claude-mcp")}${NodePath.delimiter}${process.env.PATH ?? ""}`,
    CLAUDE_CONFIG_DIR: folder,
  });
  await kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["extension.watch"]().pipe(
        Stream.filter((event) =>
          event._tag === "Snapshot"
            ? event.extensions.some(({ id, state }) => id === "agent-claude" && state === "active")
            : event._tag !== "Removed" &&
              event.status.id === "agent-claude" &&
              event.status.state === "active",
        ),
        Stream.runHead,
      );
      yield* invoke("agent-claude.refresh", {});
    }),
  );
});

afterAll(async () => {
  await kernel?.stop();
  NodeFS.rmSync(folder, { recursive: true, force: true });
});

const started = () =>
  NodeFS.readFileSync(NodePath.join(notes, "log"), "utf8").match(/^start /gm)?.length;

const create = Effect.suspend(() => {
  const project = NodePath.join(kernel.home, "monodrive");
  NodeFS.mkdirSync(project, { recursive: true });
  return Effect.map(
    invoke<{ threadId: string }>("threads.create", {
      folder: project,
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
      accessMode: "full-access",
    }),
    ({ threadId }) => threadId,
  );
});

/** Sends `text` and answers the thread as read once its run ends. */
const reply = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const sent = yield* invoke<{ sequence: number }>("threads.send", { threadId, text });
    const waited = yield* invoke<{ status: string }>("threads.wait", {
      threadId,
      afterSequence: sent.sequence,
      timeoutSeconds: 30,
    });
    expect(waited.status).toBe("completed");
    return JSON.stringify(yield* invoke("threads.read", { threadId }));
  });

it(
  "starts a server of Claude's own config once to learn its tools, then in a later thread only when one is called",
  { timeout: 60_000 },
  async () => {
    const seen = await kernel.run(
      Effect.gen(function* () {
        const first = yield* reply(yield* create, "What can you do?");
        const learned = started();
        const later = yield* create;
        const second = yield* reply(later, "What can you do?");
        const listed = started();
        const called = yield* reply(later, "Use the tool.");
        return { first, learned, second, listed, called, used: started() };
      }),
    );

    expect(seen).toEqual({
      first: expect.stringContaining("listed echo"),
      learned: 1,
      second: expect.stringContaining("listed echo"),
      listed: 1,
      called: expect.stringContaining("said by the tool"),
      used: 2,
    });
  },
);

it(
  "leaves the servers of Claude's own config to Claude once starting on first use is off",
  { timeout: 60_000 },
  async () => {
    const answer = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("settings.set", {
          id: "agent-claude.mcpOnFirstUse",
          layer: "user",
          value: false,
        });
        return yield* reply(yield* create, "What can you do?");
      }),
    );

    expect(answer).toContain("no servers");
  },
);
