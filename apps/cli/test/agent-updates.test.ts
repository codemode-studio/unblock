import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";
import { installGrok } from "./standalone-grok.ts";

const SLOW = { timeout: 60_000 };

interface AgentUpdate {
  readonly id: string;
  readonly version?: string;
  readonly latest?: string;
  readonly canUpdate: boolean;
  readonly command?: string;
  readonly update?: { readonly status: string; readonly message: string | null };
}

let kernel: ScriptedKernel;
let grok: ReturnType<typeof installGrok>;

const set = (id: string, value: unknown) => invoke("settings.set", { id, value });
const grokIn = (list: ReadonlyArray<AgentUpdate>) => list.find(({ id }) => id === "grok");
const listed = invoke<ReadonlyArray<AgentUpdate>>("threads.providerUpdates", {});
const updateGrok = invoke<ReadonlyArray<AgentUpdate>>("threads.updateProviders", {
  only: ["grok"],
});

interface ThreadItem {
  readonly projection: { readonly runs: ReadonlyArray<{ readonly status: string }> };
}

/** The thread as its stream first shows `text`. */
const threadShowing = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "threads.thread", input: { threadId } }).pipe(
      Stream.filter(({ item }) => JSON.stringify(item).includes(text)),
      Stream.runHead,
      Effect.map((found) => Option.getOrThrow(found).item as ThreadItem),
    );
  });

beforeAll(async () => {
  kernel = await start("agent-updates-");
  grok = installGrok(NodePath.join(kernel.home, "grok"));
  await kernel.run(
    Effect.gen(function* () {
      for (const agent of ["claude", "codex", "antigravity"]) {
        yield* set(`agent-${agent}.program`, NodePath.join(kernel.home, "missing"));
        yield* invoke(`agent-${agent}.refresh`, {});
      }
      yield* set("agent-grok.program", grok.program);
      yield* invoke("agent-grok.refresh", {});
      yield* set("threads.checkProviderUpdates", true);
    }),
  );
}, 60_000);

afterAll(async () => {
  await kernel.stop();
});

describe("updating agents", () => {
  it(
    "says which agent is behind, and tells a read-only automation nothing of this machine's folders",
    SLOW,
    async () => {
      const automation = { who: "automation", level: "read-only" } as const;
      const result = await kernel.run(
        Effect.gen(function* () {
          const mine = yield* listed;
          const theirs = yield* invokeAs<ReadonlyArray<AgentUpdate>>(
            automation,
            "threads.providerUpdates",
            {},
          );
          const refused = yield* why(
            invokeAs(automation, "threads.updateProviders", { only: ["grok"] }),
          );
          return { mine, theirs: grokIn(theirs), refused };
        }),
      );

      expect(result.mine).toEqual([
        expect.objectContaining({
          id: "grok",
          version: grok.behind,
          latest: grok.newest,
          canUpdate: true,
          command: `${grok.program} update`,
        }),
      ]);
      expect(result.theirs).toMatchObject({ version: grok.behind, latest: grok.newest });
      expect(JSON.stringify(result.theirs)).not.toContain(kernel.home);
      expect(result.refused).toContain("full-access");
      expect(grok.version()).toBe(grok.behind);
    },
  );

  it(
    "keeps the installer's own reason when it fails, and updates on the next try",
    SLOW,
    async () => {
      grok.set("refuses", true);
      const failed = await kernel.run(
        Effect.gen(function* () {
          const reason = yield* why(updateGrok);
          const left = grokIn(yield* listed);
          return { reason, status: left?.update?.status, canUpdate: left?.canUpdate };
        }),
      );
      grok.set("refuses", false);

      expect(failed).toEqual({
        reason: expect.stringContaining("The disk is full"),
        status: "failed",
        canUpdate: true,
      });
    },
  );

  it("replaces the program during a turn, which goes on", SLOW, async () => {
    const result = await kernel.run(
      Effect.gen(function* () {
        const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
          folder: kernel.home,
          modelSelection: { instanceId: "grok", model: "fake-swift" },
          accessMode: "full-access",
        });
        yield* invoke("threads.send", { threadId, text: "hang until stopped" });
        yield* threadShowing(threadId, "Working on it");
        const after = grokIn(yield* updateGrok);
        const during = yield* threadShowing(threadId, "Working on it");
        yield* invoke("threads.interrupt", { threadId });
        yield* invoke("threads.send", { threadId, text: "Hello" });
        yield* threadShowing(threadId, "Fake ACP grok answered.");
        return { after, turn: during.projection.runs.map(({ status }) => status) };
      }),
    );

    expect(result).toMatchObject({
      after: { version: grok.newest, canUpdate: false, update: { status: "succeeded" } },
      turn: ["running"],
    });
    expect(grok.version()).toBe(grok.newest);
  });
});
