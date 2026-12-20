import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import { THREAD_CREDENTIAL_ENV } from "@unblock/contracts/kernel";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { lastSessionEnvironment } from "./fake-claude.ts";
import { invoke, start } from "./scripted-kernel.ts";

const CLAUDE_IN_CHROME = "fcoeoabgfenejglbffodgkkbkcdhcgfn";

let kernel: Awaited<ReturnType<typeof start>>;
let home: string;

beforeAll(async () => {
  home = NodeFS.mkdtempSync(
    NodePath.join(import.meta.dirname, "../../../.scratch/tmp/claude-chrome-"),
  );
  for (const browser of [
    [".config", "google-chrome"],
    ["Library", "Application Support", "Google", "Chrome"],
  ]) {
    NodeFS.mkdirSync(NodePath.join(home, ...browser, "Default", "Extensions", CLAUDE_IN_CHROME), {
      recursive: true,
    });
  }
  kernel = await start("claude-chrome-", {
    HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
  });
});

afterAll(async () => {
  await kernel?.stop();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

it(
  "never lets a thread's Claude Code drive the user's Chrome, even with Claude in Chrome installed",
  {
    timeout: 60_000,
  },
  async () => {
    await kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* client["extension.watch"]().pipe(
          Stream.filter((event) =>
            event._tag === "Snapshot"
              ? event.extensions.some(
                  ({ id, state }) => id === "agent-claude" && state === "active",
                )
              : event._tag !== "Removed" &&
                event.status.id === "agent-claude" &&
                event.status.state === "active",
          ),
          Stream.runHead,
        );
        const claude = yield* invoke<{ installed: boolean }>("agent-claude.refresh", {});
        expect(claude.installed).toBe(true);
        const folder = NodePath.join(home, "monodrive");
        NodeFS.mkdirSync(folder, { recursive: true });
        const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
          folder,
          modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
          accessMode: "full-access",
        });
        const sent = yield* invoke<{ sequence: number }>("threads.send", {
          threadId,
          text: "Open the docs in my browser.",
        });
        const waited = yield* invoke<{ status: string; timedOut: boolean }>("threads.wait", {
          threadId,
          afterSequence: sent.sequence,
          timeoutSeconds: 30,
        });
        expect(waited.timedOut).toBe(false);
      }),
    );

    const environment = lastSessionEnvironment();
    expect(environment).toContain(`${THREAD_CREDENTIAL_ENV}=`);
    expect(environment).not.toContain("CLAUDE_CODE_ENABLE_CFC");
  },
);
