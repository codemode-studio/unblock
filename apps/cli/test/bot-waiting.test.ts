import * as NodeFS from "node:fs";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import type { Bot } from "../../../extensions/bots/src/model.ts";
import { relay } from "./relay.ts";
import { invoke, invokeAs, scripted, type ScriptedKernel, upload, why } from "./scripted-kernel.ts";
import { computer, link, SLOW } from "./sync-kernels.ts";

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** A PC linked at full access to a studio, through a cable that can be cut or lose the studio's answers. */
const linked = async () => {
  const debug = { UNBLOCK_LOG_LEVEL: "debug" };
  const [pc, studio] = await Promise.all([computer("pc", debug), computer("studio", debug)]);
  const cable = { cut: false, mute: false, sockets: new Set<WebSocket>() };
  const { listen } = await studio.run(invoke<{ listen: { url: string } }>("machines.status", {}));
  const { url, close } = await relay(listen.url, (device, kernel) => {
    if (cable.cut) return device.terminate();
    cable.sockets.add(device);
    const early: Array<Buffer> = [];
    device.on("message", (data: Buffer) => {
      if (kernel.readyState === WebSocket.OPEN) kernel.send(data);
      else early.push(Buffer.from(data));
    });
    kernel.once("open", () => {
      for (const message of early.splice(0)) kernel.send(message);
    });
    kernel.on("message", (data: Buffer) => {
      if (!cable.mute) device.send(data);
    });
  });
  closing.push(close);
  const { code } = await studio.run(
    invoke<{ code: string }>("machines.pair", { kind: "link", level: "full-access" }),
  );
  await pc.run(
    invoke("machines.link", { candidates: [{ url, route: "given" }], code, name: "studio" }),
  );
  return {
    pc,
    studio,
    /** Passes requests on but none of the answers. */
    mute: () => {
      cable.mute = true;
    },
    cut: () => {
      cable.cut = true;
      for (const socket of cable.sockets) socket.terminate();
      cable.sockets.clear();
    },
    join: () => {
      cable.cut = false;
      cable.mute = false;
    },
  };
};

const create = async (kernel: ScriptedKernel, name: string) =>
  (
    await kernel.run(
      invoke<{ bot: Bot }>("bots.create", {
        name,
        modelSelection: scripted,
        accessMode: "auto-accept-edits",
      }),
    )
  ).bot;

interface Item {
  readonly id: string;
  readonly machine: string;
  readonly at: number;
  readonly messageId: string;
  readonly text: string;
  readonly held?: string;
  readonly files: ReadonlyArray<{ readonly name: string; readonly path: string }>;
}
/** What waits on `kernel`, once `holds` accepts it. */
const waiting = (kernel: ScriptedKernel, holds: (items: ReadonlyArray<Item>) => boolean) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const found = yield* client["stream.subscribe"]({ id: "bots.waiting", input: {} }).pipe(
        Stream.scan(
          (): ReadonlyMap<string, Item> | undefined => undefined,
          (all, { item }) => {
            const change = item as
              | { _tag: "Snapshot"; documents: ReadonlyArray<Item> }
              | { _tag: "Put"; document: Item }
              | { _tag: "Deleted"; key: string };
            if (change._tag === "Snapshot") {
              return new Map(change.documents.map((each) => [each.id, each]));
            }
            const next = new Map(all);
            if (change._tag === "Put") next.set(change.document.id, change.document);
            else next.delete(change.key);
            return next;
          },
        ),
        Stream.filter((all) => all !== undefined && holds([...all.values()])),
        Stream.runHead,
      );
      return [...Option.getOrThrow(found)!.values()].toSorted((a, b) => a.at - b.at);
    }),
  );

const asked = async (kernel: ScriptedKernel, bot: string) => {
  const { bot: now } = await kernel.run(invoke<{ bot: Bot }>("bots.get", { bot }));
  const { projection } = await kernel.run(
    invoke<{ projection: { messages: ReadonlyArray<{ role: string; text: string }> } }>(
      "threads.get",
      { threadId: now.threadId },
    ),
  );
  return projection.messages.filter(({ role }) => role === "user").map(({ text }) => text);
};

it(
  "a message whose answer was lost arrives once, and so does its mention, 101 others later",
  SLOW,
  async () => {
    const { pc, studio, mute, cut, join } = await linked();
    const radar = await create(studio, "Radar");
    const scribe = await create(studio, "Scribe");
    const mentions = [{ kind: "bot", id: scribe.id }];
    const message = {
      machine: "studio",
      bot: radar.id,
      messageId: "lost",
      text: "Check the nightly build",
      mentions,
    };

    await pc.run(invoke("machines.call", { machine: "studio", command: "bots.list", input: {} }));
    mute();
    const answered = pc.run(invoke<{ state: string }>("bots.enqueue", message));
    await studio.logged("Command ended", "command=bots.send");
    cut();
    expect(await answered).toEqual({ state: "waiting" });

    await studio.run(
      Effect.gen(function* () {
        for (const { id } of [radar, scribe]) {
          yield* invoke("bots.memoryWrite", {
            bot: id,
            path: "index.md",
            content: "The nightly build moved to 03:00.",
          });
        }
        for (let index = 0; index < 101; index++) {
          yield* invoke("bots.send", {
            bot: radar.id,
            messageId: `other-${index}`,
            text: `Other ${index}`,
            mentions,
          });
        }
      }),
    );
    join();
    expect(await waiting(pc, (items) => items.every(({ held }) => held !== undefined))).toEqual([]);

    expect(await pc.run(invoke("bots.enqueue", message))).toMatchObject({
      state: "sent",
      botId: radar.id,
      deliveredTo: [{ botId: scribe.id }],
    });
    for (const { id } of [radar, scribe]) {
      const texts = await asked(studio, id);
      expect(texts).toHaveLength(102);
      expect(texts.filter((text) => text.includes(message.text))).toHaveLength(1);
    }
  },
);

/** Resolves once the bot has left `kernel`. */
const gone = (kernel: ScriptedKernel, bot: string) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["stream.subscribe"]({ id: "bots.all", input: {} }).pipe(
        Stream.filter(({ item }) => {
          const change = item as { documents?: ReadonlyArray<Bot>; key?: string };
          return change.documents?.every(({ id }) => id !== bot) ?? change.key === bot;
        }),
        Stream.runHead,
      );
    }),
  );

it(
  "waiting messages follow a bot that moves here, and one whose answer was lost arrives once",
  SLOW,
  async () => {
    const { pc, studio, mute, cut, join } = await linked();
    await link(studio, pc, "pc", "full-access");
    const radar = await create(studio, "Radar");
    const scribe = await create(studio, "Scribe");
    const stays = await create(studio, "Stays");
    await pc.run(invoke("machines.call", { machine: "studio", command: "bots.list", input: {} }));
    mute();
    const answered = pc.run(
      invoke("bots.enqueue", {
        machine: "studio",
        bot: radar.id,
        messageId: "lost",
        text: "Check the nightly build",
        mentions: [scribe, stays].map(({ id }) => ({ kind: "bot", id })),
      }),
    );
    await studio.logged("Command ended", "command=bots.send");
    cut();
    expect(await answered).toEqual({ state: "waiting" });

    for (const { id } of [radar, scribe]) {
      const { bot } = await studio.run(invoke<{ bot: Bot }>("bots.get", { bot: id }));
      const { threadId } = bot;
      const { turn } = await studio.run(
        invoke<{ turn: number }>("scripted.next-turn", { threadId }),
      );
      await studio.run(invoke("scripted.complete", { turn }));
      await studio.run(invoke("threads.wait", { threadId, timeoutSeconds: 60 }));
    }
    const bytes = Buffer.from("step 4 failed\n");
    const { attachment } = await pc.run(upload("build.log", "text/plain", bytes));
    const later = { messageId: "later", text: "Read this log", attachments: [attachment.id] };
    expect(
      await pc.run(invoke("bots.enqueue", { machine: "studio", bot: radar.id, ...later })),
    ).toEqual({ state: "waiting" });
    const byAgent = invokeAs({ who: "agent", level: "full-access", thread: "other" }, "bots.move", {
      machine: radar.machine,
      bot: radar.id,
      to: "pc",
    });
    expect(await studio.run(why(byAgent))).toContain("not available to agents");
    for (const { id, machine } of [scribe, radar]) {
      await studio.run(invoke("bots.move", { machine, bot: id, to: "pc" }));
      await gone(studio, id);
    }
    join();

    const stuck = await waiting(pc, ([next]) => next === undefined || next.held !== undefined);
    expect(stuck).toEqual([]);
    const [lost, withFile, ...others] = await asked(pc, radar.id);
    expect(lost).toContain("Check the nightly build");
    expect(withFile).toContain("Read this log");
    expect(others).toEqual([]);
    expect(await asked(pc, scribe.id)).toHaveLength(1);
    expect(await asked(studio, stays.id)).toHaveLength(1);
    const { attachments } = await pc.run(
      invoke<{ attachments: ReadonlyArray<{ name: string }> }>("scripted.next-turn", {}),
    );
    expect(attachments).toMatchObject([{ name: "build.log" }]);
  },
);

it(
  "a waiting message keeps its file and its place through a restart, for a person at this machine",
  SLOW,
  async () => {
    const { pc, studio, cut, join } = await linked();
    const radar = await create(studio, "Radar");
    const to = { machine: "studio", bot: radar.id };
    const bytes = Buffer.from("step 4 failed\n".repeat(30_000));
    cut();
    const { attachment } = await pc.run(upload("build.log", "text/plain", bytes));
    const first = {
      ...to,
      messageId: "first",
      text: "Read this log",
      attachments: [attachment.id],
    };
    expect(await pc.run(invoke("bots.enqueue", first))).toEqual({ state: "waiting" });
    expect(
      await pc.run(invoke("bots.enqueue", { ...to, messageId: "second", text: "Then fix it" })),
    ).toEqual({ state: "waiting" });

    await pc.restart();
    const kept = await waiting(pc, (items) => items.length === 2);
    expect(kept.map(({ text }) => text)).toEqual(["Read this log", "Then fix it"]);
    const file = kept[0]!.files[0]!;
    expect(NodeFS.readFileSync(file.path).equals(bytes)).toBe(true);

    const agent: Caller = { who: "agent", level: "full-access", thread: "other" };
    const seen = Effect.flatMap(KernelClient.KernelClient, (client) =>
      Stream.runHead(client["stream.subscribe"]({ id: "bots.waiting", input: {}, caller: agent })),
    );
    expect(await pc.run(why(seen))).toContain("Only a person at this machine");

    join();
    const stuck = await waiting(pc, ([next]) => next === undefined || next.held !== undefined);
    expect(stuck).toEqual([]);
    expect(NodeFS.existsSync(file.path)).toBe(false);
    const texts = await asked(studio, radar.id);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("Read this log");
    expect(texts[1]).toContain("Then fix it");
    const { bot } = await studio.run(invoke<{ bot: Bot }>("bots.get", { bot: radar.id }));
    const turn = await studio.run(
      invoke<{ attachments: ReadonlyArray<{ name: string; sizeBytes: number }> }>(
        "scripted.next-turn",
        { threadId: bot.threadId },
      ),
    );
    expect(turn.attachments).toMatchObject([{ name: "build.log", sizeBytes: bytes.length }]);
    const { projection } = await studio.run(
      invoke<{ projection: { thread: { runtimeMode: string } } }>("threads.get", {
        threadId: bot.threadId,
      }),
    );
    expect([bot.accessMode, projection.thread.runtimeMode]).toEqual([
      "auto-accept-edits",
      "auto-accept-edits",
    ]);
  },
);

it("a refused message holds the bot's later ones until the person removes it", SLOW, async () => {
  const { pc, studio } = await linked();
  const radar = await create(studio, "Radar");
  const scribe = await create(studio, "Scribe");
  await studio.run(invoke("bots.remove", { bot: scribe.id }));
  const to = { machine: "studio", bot: radar.id };
  const { attachment } = await pc.run(upload("ask.txt", "text/plain", Buffer.from("Ask Scribe")));
  const refused = {
    ...to,
    messageId: "refused",
    text: "",
    mentions: [{ kind: "bot", id: scribe.id }],
  };
  expect(
    await pc.run(invoke("bots.enqueue", { ...refused, attachments: [attachment.id] })),
  ).toEqual({ state: "waiting" });
  expect(
    await pc.run(invoke("bots.enqueue", { ...to, messageId: "later", text: "Then report" })),
  ).toEqual({ state: "waiting" });
  const [first, later] = await waiting(pc, (items) => items.length === 2);
  expect(first).toMatchObject({ messageId: "refused", held: expect.stringContaining(scribe.id) });
  expect(later!.held).toBeUndefined();
  expect(await pc.run(invoke("bots.enqueue", refused))).toEqual({ state: "waiting" });

  const { machine } = first!;
  await pc.run(invoke("bots.cancelWaiting", { ...to, machine, messageId: "refused" }));
  await waiting(pc, (items) => items.length === 0);
  const texts = await asked(studio, radar.id);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("Then report");
});
