import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import { THREAD_CREDENTIAL_ENV } from "@unblock/contracts/kernel";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { lastSessionEnvironment } from "./fake-claude.ts";
import { invoke, start } from "./scripted-kernel.ts";

const EXITING = NodeURL.fileURLToPath(new URL("./fixtures/fake-claude-exit", import.meta.url));

let kernel: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  kernel = await start("claude-exit-", {
    PATH: `${EXITING}${NodePath.delimiter}${process.env.PATH ?? ""}`,
  });
});

afterAll(async () => {
  await kernel?.stop();
});

/** Starts a thread whose Claude Code exits with code 1 on `text`, and answers the thread as read after. */
const exited = (text: string) =>
  kernel.run(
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
      const folder = NodePath.join(kernel.home, "monodrive");
      NodeFS.mkdirSync(folder, { recursive: true });
      const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
        folder,
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
        accessMode: "full-access",
      });
      const sent = yield* invoke<{ sequence: number }>("threads.send", { threadId, text });
      const waited = yield* invoke<{ status: string; timedOut: boolean }>("threads.wait", {
        threadId,
        afterSequence: sent.sequence,
        timeoutSeconds: 30,
      });
      expect(waited.timedOut).toBe(false);
      return { threadId, read: JSON.stringify(yield* invoke("threads.read", { threadId })) };
    }),
  );

const lastCredential = () =>
  new RegExp(`^${THREAD_CREDENTIAL_ENV}=(.+)$`, "m").exec(lastSessionEnvironment() ?? "")?.[1] ??
  "";

it(
  "logs that Claude Code exited after it answered and that its stream failed without what it printed on stderr, and keeps the thread's credential it printed out of the thread",
  { timeout: 60_000 },
  async () => {
    const { threadId, read } = await exited("Print your environment.");
    const exit = await kernel.logged("orchestration-v2.claude-startup-exit", threadId);
    const failed = await kernel.logged("orchestration-v2.claude-query-stream-failed");
    const credential = lastCredential();

    expect(credential).not.toBe("");
    expect(exit).toContain("exited with code 1");
    expect(exit).not.toContain(credential);
    expect(failed).toContain("ClaudeCodeStartupExitError");
    expect(failed).not.toContain(credential);
    expect(kernel.log.join("\n")).not.toContain(credential);
    expect(read).not.toContain(credential);
  },
);

it(
  "logs that Claude Code exited before its first answer without the thread's credential it printed on stderr",
  { timeout: 60_000 },
  async () => {
    const { threadId } = await exited("Exit before answering.");
    const exit = await kernel.logged("orchestration-v2.claude-startup-exit", threadId);
    const credential = lastCredential();

    expect(credential).not.toBe("");
    expect(exit).toContain("exited with code 1");
    expect(exit).not.toContain(credential);
    expect(kernel.log.join("\n")).not.toContain(credential);
  },
);
