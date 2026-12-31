import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  type Gate,
  gatedRelay,
  invoke,
  type Kernel,
  link,
  loggedSince,
  makeGate,
  makeRoot,
  mark,
  openGate,
  root,
  serve,
  SLOW,
  snapshotOf,
  startKernel,
  startsOf,
  un,
  why,
} from "./linked-kernels.ts";

interface Key {
  readonly source: string;
  readonly extension: string;
  readonly reference: string;
  readonly moveId: string;
}
interface Pad {
  readonly id: string;
  readonly name: string;
  readonly folder: string;
  readonly threadId: string;
  readonly cursor: number | null;
  readonly sending?: Key;
  readonly confirming?: Key;
  readonly incoming?: Key;
  readonly left?: { readonly reference: string };
  readonly why?: string;
}
interface Page {
  readonly items: ReadonlyArray<{ readonly text: string | null }>;
  readonly hasMore: boolean;
  readonly nextPosition: number | null;
}
type Outcome =
  | { readonly _tag: "Arrived"; readonly reference: string }
  | { readonly _tag: "Released"; readonly why?: string };

/** The pad lives on laptop and moves to box. desk links to both, which start with no link to each other. */
let laptop: Kernel;
let box: Kernel;
let desk: Kernel;
const toLaptop = makeGate();
const toBox = makeGate();
const relays: Array<{ close: () => Promise<void> }> = [];
const idOf = new Map<Kernel, string>();
const gateOf = (kernel: Kernel): Gate | undefined =>
  kernel === laptop ? toLaptop : kernel === box ? toBox : undefined;

const machineOf = (kernel: Kernel) => idOf.get(kernel) ?? "";
const padsOn = (kernel: Kernel) =>
  kernel.run(Effect.map(invoke<{ pads: ReadonlyArray<Pad> }>("movable.list"), ({ pads }) => pads));

/** Stops the kernel as a power cut does, then starts it again. */
const crash = (kernel: Kernel) => process.kill(kernel.pid, "SIGKILL");
const startAgain = async (kernel: Kernel) => {
  await serve(kernel);
  const gate = gateOf(kernel);
  if (gate !== undefined) gate.target = kernel.url;
};

const say = (kernel: Kernel, threadId: string, text: string) =>
  kernel.run(
    Effect.gen(function* () {
      yield* invoke("threads.send", { threadId, text });
      const turn = yield* invoke<{ turn: number; text: string }>("scripted.next-turn", {
        threadId,
      });
      yield* invoke("scripted.complete", { turn: turn.turn });
      yield* invoke("threads.wait", { threadId, timeoutSeconds: 60 });
      return turn.text;
    }),
  );

let made = 0;
/** A pad on laptop with notes and a chat of its own. */
const newPad = async () => {
  const name = `pad-${++made}`;
  const pad = await laptop.run(invoke<Pad>("movable.make", { name, notes: `Notes of ${name}.` }));
  await say(laptop, pad.threadId, `Hello from ${name}`);
  const key: Key = {
    source: machineOf(laptop),
    extension: "movable",
    reference: name,
    moveId: NodeCrypto.randomBytes(16).toString("hex"),
  };
  return { pad, key };
};

const ask = <A>(by: Kernel, name: "start" | "resume" | "cancel", key: Key) =>
  by.run(invoke<A>(`movable.${name}`, { key, to: machineOf(box) }));
const settled = (by: Kernel, key: Key, seconds = 90) =>
  by.run(
    Effect.map(
      invoke<{ outcome?: Outcome }>("movable.settled", { key, seconds }),
      ({ outcome }) => outcome,
    ),
  );
const hold = (kernel: Kernel, at: string) => kernel.run(invoke("movable.hold", { at }));
const reached = (kernel: Kernel, at: string) => kernel.run(invoke("movable.reached", { at }));
const letGo = (kernel: Kernel, at: string) => kernel.run(invoke("movable.let-go", { at }));

const lives = (pad: Pad | undefined) =>
  pad !== undefined && (pad.sending ?? pad.confirming ?? pad.incoming ?? pad.left) === undefined;

/** The places a person or an agent finds the chat in `kernel`. A pad's own chat is only its owner's. */
const listedIn = (kernel: Kernel, threadId: string, query: string) =>
  kernel.run(
    Effect.gen(function* () {
      type Threads = { threads: ReadonlyArray<{ threadId: string }> };
      const sidebar = yield* snapshotOf<{ rows: ReadonlyArray<{ threadId?: string }> }>(
        "threads.sidebar",
      );
      const open = yield* invoke<Threads>("threads.list", { limit: 100 });
      const owned = yield* invoke<Threads>("threads.list", {
        owner: { extension: "movable" },
        limit: 100,
      });
      const found = yield* invoke<{ matches: ReadonlyArray<{ threadId: string }> }>(
        "threads.search",
        { query, limit: 50 },
      );
      return Object.entries({
        sidebar: sidebar.rows,
        open: open.threads,
        owned: owned.threads,
        search: found.matches,
      }).flatMap(([place, rows]) => (rows.some((row) => row.threadId === threadId) ? place : []));
    }),
  );

/** Where the pad lives, checked to be one machine that has all of it, where its chat runs. */
const homeOf = async (key: Key) => {
  const here = (await padsOn(laptop)).find((pad) => pad.id === key.reference);
  const there = (await padsOn(box)).find((pad) => pad.name === key.reference);
  expect([lives(here), lives(there)].filter(Boolean), JSON.stringify({ here, there })).toHaveLength(
    1,
  );
  const [kernel, pad] = lives(there) ? [box, there!] : [laptop, here!];
  expect(NodeFS.readFileSync(NodePath.join(pad.folder, "NOTES.md"), "utf8")).toBe(
    `Notes of ${key.reference}.`,
  );
  const { items } = await kernel.run(
    invoke<{ items: ReadonlyArray<{ text: string | null }> }>("threads.read", {
      threadId: pad.threadId,
    }),
  );
  expect(items.map(({ text }) => text)).toContain(`Hello from ${key.reference}`);
  expect(await say(kernel, pad.threadId, "Are you there?")).toContain("Are you there?");
  if (kernel === box) {
    expect(here?.left?.reference).toBe(pad.id);
    expect(NodeFS.existsSync(here?.folder ?? "")).toBe(false);
  } else expect(there).toBeUndefined();
  return kernel.name;
};

beforeAll(async () => {
  makeRoot("carried-");
  const extensions = ["scripted", "movable"];
  [laptop, box, desk] = await Promise.all([
    startKernel("laptop", extensions),
    startKernel("box", extensions),
    startKernel("desk", extensions),
  ]);
  for (const kernel of [laptop, box, desk]) {
    const { id } = await kernel.run(invoke<{ id: string }>("movable.machine"));
    idOf.set(kernel, id);
  }
  for (const [kernel, gate] of [
    [laptop, toLaptop],
    [box, toBox],
  ] as const) {
    gate.target = kernel.url;
    const relay = await gatedRelay(gate);
    relays.push(relay);
    await link(desk, kernel, "full-access", relay.url);
  }
}, SLOW.timeout);

afterEach(() => {
  openGate(toLaptop);
  openGate(toBox);
});

afterAll(async () => {
  await Promise.all(relays.map((relay) => relay.close()));
  await Promise.all(
    [laptop, box, desk].flatMap((kernel) =>
      kernel === undefined ? [] : [un(kernel.home, ["stop"])],
    ),
  );
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("a move carried by a machine that links to both ends", () => {
  it("takes the notes and the chat along and leaves nothing that runs", SLOW, async () => {
    const { pad, key } = await newPad();
    await hold(box, "after arrive");
    await ask(desk, "start", key);
    const whilePaused = await laptop.run(
      why(invoke("threads.send", { threadId: pad.threadId, text: "Still there?" })),
    );
    await reached(box, "after arrive");
    const staged = (await padsOn(box)).find(({ name }) => name === pad.name);
    const whileStaged = await box.run(
      why(invoke("threads.send", { threadId: staged?.threadId, text: "Here yet?" })),
    );
    await letGo(box, "after arrive");
    const outcome = await settled(desk, key);

    expect(whilePaused).toContain("is moving");
    expect(whileStaged).toContain("is moving");
    expect(outcome).toEqual({ _tag: "Arrived", reference: staged?.id });
    expect(await homeOf(key)).toBe("box");
  });

  it("lists the chat as its owner's only, on the way and after it arrived", SLOW, async () => {
    const { pad, key } = await newPad();
    const atHome = await listedIn(laptop, pad.threadId, pad.name);
    await hold(box, "after arrive");
    await ask(desk, "start", key);
    await reached(box, "after arrive");
    const staged = (await padsOn(box)).find(({ name }) => name === pad.name)!;
    const onTheWay = await listedIn(box, staged.threadId, pad.name);
    await letGo(box, "after arrive");
    await settled(desk, key);
    const arrived = await listedIn(box, staged.threadId, pad.name);

    expect({ atHome, onTheWay, arrived }).toEqual({
      atHome: ["owned"],
      onTheWay: ["owned"],
      arrived: ["owned"],
    });
  });

  it("takes a chat of 2,500 messages whole, with the place it was read to", SLOW, async () => {
    const { threadId } = await laptop.run(
      invoke<{ threadId: string }>("movable.chat", { messages: 2_500 }),
    );
    await laptop.run(
      invoke("movable.make", { name: "long", notes: "Notes of long.", threadId, cursor: 1_999 }),
    );
    const key: Key = {
      source: machineOf(laptop),
      extension: "movable",
      reference: "long",
      moveId: NodeCrypto.randomBytes(16).toString("hex"),
    };
    await ask(desk, "start", key);
    const outcome = await settled(desk, key);
    const there = (await padsOn(box)).find(({ name }) => name === "long");
    const texts = await box.run(
      Effect.gen(function* () {
        const found: Array<string | null> = [];
        for (let afterPosition: number | null = -1; afterPosition !== null;) {
          const page: Page = yield* invoke<Page>("threads.read", {
            threadId: there?.threadId,
            afterPosition,
            limit: 100,
          });
          found.push(...page.items.map(({ text }) => text));
          afterPosition = page.hasMore ? page.nextPosition : null;
        }
        return found;
      }),
    );

    expect(outcome?._tag).toBe("Arrived");
    expect(texts).toEqual(Array.from({ length: 2_500 }, (_, index) => `message ${index}`));
    expect(there?.cursor).toBe(1_999);
  });

  it("releases the pad with the reason when its notes can't be sent", SLOW, async () => {
    const { pad, key } = await newPad();
    NodeFS.symlinkSync("/etc/hostname", NodePath.join(pad.folder, "host"));
    await ask(desk, "start", key);
    const outcome = await settled(desk, key);
    const here = (await padsOn(laptop)).find(({ id }) => id === pad.id);

    expect(outcome).toMatchObject({ _tag: "Released", why: expect.stringContaining("host is a") });
    expect(here?.why).toContain("host is a link");
    expect(await homeOf(key)).toBe("laptop");
  });

  it("refuses a machine it has no link to before the pad is paused", SLOW, async () => {
    const { pad, key } = await newPad();
    const refused = await laptop.run(why(invoke("movable.start", { key, to: machineOf(box) })));
    expect(refused).toContain("no link");
    expect(await say(laptop, pad.threadId, "Go on")).toBeTruthy();
  });

  it("is asked for only by a machine linked at full access", SLOW, async () => {
    const { key } = await newPad();
    const commands = [
      "Leave",
      "Standing",
      "Parcel",
      "Chunk",
      "Confirm",
      "End",
      "Receive",
      "ReceiveChunk",
      "Stage",
      "Commit",
      "Cancel",
    ].map((name) => `threads.move${name}`);
    await link(box, desk, "auto-accept-edits");
    const here = await laptop.run(
      Effect.forEach(commands, (command) => why(invoke(command, { key }))),
    );
    const linked = await box.run(
      Effect.forEach(commands, (command) =>
        why(invoke("machines.call", { machine: "desk", command, input: { key } })),
      ),
    );

    expect(here).toEqual(commands.map(() => expect.stringContaining("only for a machine linked")));
    expect(linked).toEqual(
      commands.map(() => expect.stringContaining("needs the full-access level")),
    );
  });

  it("lands once when the answer to every step is lost", SLOW, async () => {
    const { key } = await newPad();
    const steps = [
      [laptop, "after leave"],
      [laptop, "before contents"],
      [box, "after arrive"],
      [laptop, "after confirm"],
      [box, "after commit"],
      [laptop, "after left"],
    ] as const;
    for (const [kernel, at] of steps) await hold(kernel, at);
    const started = ask(desk, "start", key);
    let lost = 0;
    for (const [kernel, at] of steps) {
      await reached(kernel, at);
      const gate = kernel === laptop ? toLaptop : toBox;
      gate.cut = () => {
        gate.cut = () => false;
        lost += 1;
        return true;
      };
      await letGo(kernel, at);
    }
    await started;
    const outcome = await settled(desk, key);

    expect(lost).toBe(steps.length);
    expect(outcome).toMatchObject({ _tag: "Arrived" });
    expect(await homeOf(key)).toBe("box");
  });

  it("sends only what is missing after both links are cut on the way", SLOW, async () => {
    const { pad, key } = await newPad();
    const drawing = NodeCrypto.randomBytes(20 * 160 * 1024);
    NodeFS.writeFileSync(NodePath.join(pad.folder, "drawing.bin"), drawing);
    const from = mark(box);
    const chunks = () => loggedSince(box, from, "threads.upload.chunk").length;
    let cuts = 0;
    toBox.cut = () => {
      if (chunks() < 3) return false;
      toBox.cut = () => false;
      cuts += 1;
      return true;
    };
    toLaptop.cut = () => {
      if (chunks() < 8) return false;
      toLaptop.cut = () => false;
      cuts += 1;
      return true;
    };
    await ask(desk, "start", key);
    const outcome = await settled(desk, key);
    const there = (await padsOn(box)).find(({ name }) => name === pad.name);

    expect(cuts).toBe(2);
    expect(outcome?._tag).toBe("Arrived");
    expect(chunks()).toBe(21);
    expect(
      NodeFS.readFileSync(NodePath.join(there?.folder ?? "", "drawing.bin")).equals(drawing),
    ).toBe(true);
    expect(await homeOf(key)).toBe("box");
  });

  describe("ends with one pad after a crash", () => {
    type Name = "laptop" | "box" | "desk";
    const cases: ReadonlyArray<readonly [who: Name, on: Name, at: string, ends?: Name]> = [
      ["laptop", "laptop", "before contents"],
      ["laptop", "laptop", "before confirm"],
      ["laptop", "laptop", "after confirm", "box"],
      ["laptop", "laptop", "before left", "box"],
      ["laptop", "laptop", "after left", "box"],
      ["box", "box", "before folder"],
      ["box", "box", "before chat"],
      ["box", "box", "before arrive"],
      ["box", "box", "after arrive"],
      ["box", "box", "before commit", "box"],
      ["box", "box", "after commit", "box"],
      ["desk", "laptop", "after leave"],
      ["desk", "laptop", "before contents", "box"],
      ["desk", "box", "before arrive", "box"],
      ["desk", "laptop", "after confirm", "box"],
      ["desk", "box", "after commit", "box"],
      ["desk", "laptop", "after left", "box"],
    ];
    it.each(cases.map(([who, on, at, ends]) => ({ who, on, at, ends })))(
      "of $who with $on stopped $at",
      SLOW,
      async ({ who, on, at, ends }) => {
        const kernels = { laptop, box, desk };
        const { key } = await newPad();
        await hold(kernels[on], at);
        const started = ask(desk, "start", key).then(
          () => undefined,
          () => undefined,
        );
        await reached(kernels[on], at);
        crash(kernels[who]);
        await startAgain(kernels[who]);
        if (who !== on) await letGo(kernels[on], at);
        await started;
        if (who !== "desk") await ask(desk, "resume", key);
        const outcome = await settled(desk, key);
        const home = await homeOf(key);

        expect(outcome?._tag).toBe(home === "box" ? "Arrived" : "Released");
        if (ends !== undefined) expect(home).toBe(ends);
      },
    );
  });

  it("cancels at once before it is confirmed, though the other machine is away", SLOW, async () => {
    const { key } = await newPad();
    await hold(box, "before arrive");
    await ask(desk, "start", key);
    await reached(box, "before arrive");
    toBox.refuse = true;
    const outcome = await ask<Outcome>(desk, "cancel", key);
    const home = (await padsOn(laptop)).find(({ id }) => id === key.reference);
    toBox.refuse = false;
    await letGo(box, "before arrive");
    await ask(desk, "resume", key);

    expect(outcome).toEqual({ _tag: "Released" });
    expect(home?.sending).toBeUndefined();
    expect(home?.why).toBeUndefined();
  });

  it("asks the other machine once confirmed, and stays paused while it is away", SLOW, async () => {
    const { pad, key } = await newPad();
    const from = mark(box);
    await hold(laptop, "after confirm");
    await ask(desk, "start", key);
    await reached(laptop, "after confirm");
    toBox.refuse = true;
    await letGo(laptop, "after confirm");
    const unanswered = await desk.run(why(invoke("movable.cancel", { key, to: machineOf(box) })));
    const paused = await laptop.run(
      why(invoke("threads.send", { threadId: pad.threadId, text: "Still there?" })),
    );
    toBox.refuse = false;
    const outcome = await ask<Outcome>(desk, "cancel", key);

    expect(startsOf(box, from, "threads.moveCommit")).toEqual([]);
    expect(unanswered).toContain("Nothing was sent to box");
    expect(paused).toContain("is moving");
    expect(outcome).toEqual({ _tag: "Released" });
    expect(await homeOf(key)).toBe("laptop");
  });

  describe("carried on by box once desk is gone", () => {
    beforeAll(() => link(box, laptop, "full-access"), SLOW.timeout);

    it(
      "is finished by a second machine when the first is gone, which then agrees",
      SLOW,
      async () => {
        const { key } = await newPad();
        await hold(box, "after arrive");
        await ask(desk, "start", key);
        await reached(box, "after arrive");
        crash(desk);
        await letGo(box, "after arrive");
        await ask(box, "resume", key);
        const outcome = await settled(box, key);
        await startAgain(desk);
        const agreed = await settled(desk, key);

        expect(outcome?._tag).toBe("Arrived");
        expect(agreed).toEqual(outcome);
        expect(await homeOf(key)).toBe("box");
      },
    );

    it(
      "is cancelled by a second machine when the first is gone, which then agrees",
      SLOW,
      async () => {
        const { key } = await newPad();
        await hold(laptop, "after confirm");
        await ask(desk, "start", key);
        await reached(laptop, "after confirm");
        crash(desk);
        await letGo(laptop, "after confirm");
        const outcome = await ask<Outcome>(box, "cancel", key);
        await startAgain(desk);
        const agreed = await settled(desk, key);

        expect(outcome).toEqual({ _tag: "Released" });
        expect(agreed).toEqual(outcome);
        expect(await homeOf(key)).toBe("laptop");
      },
    );
  });
});
