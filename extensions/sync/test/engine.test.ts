import { Store } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "vite-plus/test";

import * as Engine from "../src/engine.ts";
import { type Kind, SyncFailed } from "../src/kind.ts";
import type { State } from "../src/model.ts";
import { kind, storage } from "./memory.ts";

const THEME = "settings/theme";
const ROGUE = "00000000-0000-4000-8000-000000000001";

/** A computer with a theme and an order to share, and maybe a slow disk. */
const computer = (
  options: {
    readonly name?: string;
    /** Before and after a value is put in place. */
    readonly disk?: Effect.Effect<void, SyncFailed>;
    readonly after?: Effect.Effect<void>;
    readonly extensions?: Kind;
    readonly projects?: Kind;
    /** What an engine kept before this one. */
    readonly db?: Map<string, unknown>;
  } = {},
) => {
  const settings = new Map<string, unknown>();
  const db = options.db ?? new Map<string, unknown>();
  const shared = kind(() => ["theme", "order"], settings);
  const engine = Effect.runSync(
    Engine.make({
      kinds: Effect.succeed({
        settings: {
          ...shared,
          replace: (...input) =>
            Effect.andThen(options.disk ?? Effect.void, shared.replace(...input)).pipe(
              Effect.tap(() => options.after ?? Effect.void),
            ),
        },
        ...(options.extensions && { extensions: options.extensions }),
        ...(options.projects && { projects: options.projects }),
      }),
      name: Effect.succeed(options.name ?? "pc"),
      file: "1",
    }).pipe(Effect.provideService(Store.Storage, storage(db))),
  );
  return {
    settings,
    engine,
    state: (key: string) => db.get(`states/${key}`) as State | undefined,
  };
};

/** A kind whose values are the hashes of files, as an extension's are. */
const withFiles = (item: { value?: string; held?: string }) => {
  const [files, approved] = [new Set<string>(), new Set<string>()];
  const extensions: Kind = {
    list: () => Effect.sync(() => new Map([["cost", { title: "Cost", ...item }]])),
    replace: (_, __, value) =>
      Effect.sync(() => {
        const hash = String(value);
        if (!files.has(hash)) return { held: "No files." };
        if (!approved.has(hash)) return { held: "Not approved.", approval: { hash } };
        item.value = hash;
        return "saved";
      }),
    files: {
      want: (values) =>
        Effect.sync(() =>
          values.map(({ value }) => String(value)).filter((hash) => !files.has(hash)),
        ),
      read: (hash) => Effect.sync(() => (files.has(hash) ? new Uint8Array(1) : undefined)),
      write: (hash) => Effect.sync(() => void files.add(hash)),
    },
    approve: (_, hash) => Effect.sync(() => void approved.add(hash)),
  };
  return extensions;
};

/** A project that each computer has or hasn't by itself. */
const withProject = (at: { title?: string }): Kind => ({
  list: (known) =>
    Effect.sync(() =>
      at.title === undefined && known.length === 0
        ? new Map()
        : new Map([
            [
              "vorea",
              at.title === undefined
                ? { title: "vorea", here: null, address: "https://example.com/vorea" }
                : { title: "vorea", here: "one", stays: true, value: at.title },
            ],
          ]),
    ),
  replace: (_, __, value) =>
    Effect.sync(() => {
      at.title = String(value);
      return "saved";
    }),
});

let now = 1_700_000_000_000;
/** Runs on a clock that never gives the same time twice, so the later of two edits is clear. */
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Clock.Clock, (clock) => {
      const currentTimeMillis = Effect.sync(() => (now += 1));
      const moving = Object.assign(Object.create(clock) as Clock.Clock, { currentTimeMillis });
      return Effect.provideService(effect, Clock.Clock, moving);
    }),
  );

/** Two computers that both know the theme is "dawn". */
const met = async (options?: Parameters<typeof computer>[0]) => {
  const [pc, mac] = [computer(options), computer({ name: "mac" })];
  pc.settings.set("theme", "dawn");
  await run(pc.engine.meet(await run(mac.engine.join), undefined));
  await run(mac.engine.receive(await run(pc.engine.entries)));
  return { pc, mac };
};

const action = (command: string) => ({ action: { kind: "command", command, input: {} } });

describe("one computer's side of sync", () => {
  it("replaces its own older value while a choice is open, and keeps the other's", async () => {
    const { pc, mac } = await met();
    pc.settings.set("theme", "midnight");
    await run(pc.engine.look);
    mac.settings.set("theme", "macchiato");
    await run(mac.engine.look);
    await run(pc.engine.receive(await run(mac.engine.entries)));
    const shown = pc.settings.get("theme");
    pc.settings.set("theme", "light");
    await run(pc.engine.look);
    await run(mac.engine.receive(await run(pc.engine.entries)));
    const [here, there] = [await run(pc.engine.status), await run(mac.engine.status)];

    expect(shown).toBe("macchiato");
    expect(here.choices[0]?.choices.map(({ from, value }) => [from, value])).toEqual([
      ["pc", "light"],
      ["mac", "macchiato"],
    ]);
    expect(there.choices[0]?.choices.map(({ value }) => value)).toEqual(["light", "macchiato"]);

    const [mine, other] = here.choices[0]!.choices;
    await run(pc.engine.choose("settings/theme", other!.id, [mine!.id]));
    expect(pc.state("settings/theme")?.entry.siblings).toMatchObject([
      { from: "mac", value: "macchiato" },
    ]);
  });

  it.each([
    ["pc", "the one that preferred the other's"],
    ["mac", "the one whose value was preferred"],
  ])("asks between two computers of the same name after an edit on %s, %s", async (editor) => {
    const [pc, mac] = [computer({ name: "studio" }), computer({ name: "studio" })];
    pc.settings.set("theme", "midnight");
    mac.settings.set("theme", "macchiato");
    await run(pc.engine.meet(await run(mac.engine.join), "there"));
    await run(mac.engine.receive(await run(pc.engine.entries)));
    const [here, there] = editor === "pc" ? [pc, mac] : [mac, pc];
    here.settings.set("theme", "light");
    await run(here.engine.look);
    await run(there.engine.receive(await run(here.engine.entries)));
    const expected = ["light", editor === "pc" ? "macchiato" : "midnight"];

    for (const { engine } of [here, there]) {
      const [conflict] = (await run(engine.status)).choices;
      expect(conflict?.choices.map(({ value }) => value)).toEqual(expected);
      expect(new Set(conflict?.choices.map(({ of }) => of)).size).toBe(2);
    }
  });

  it("keeps what is too large to send here, and says so", async () => {
    const { pc, mac } = await met();
    pc.settings.set("theme", "x".repeat(250_000));
    pc.settings.set("order", "name");
    await run(pc.engine.look);
    await run(mac.engine.receive(await run(pc.engine.entries)));

    expect((await run(pc.engine.status)).held).toEqual([
      { key: THEME, title: "theme", reason: "It is too large to send." },
    ]);
    expect([...mac.settings]).toEqual([
      ["theme", "dawn"],
      ["order", "name"],
    ]);
  });

  it("keeps both values it can't tell apart when an edit follows a crash", async () => {
    const applied = Deferred.makeUnsafe<void>();
    let crashes = false;
    const after = Effect.suspend(() =>
      crashes ? Effect.andThen(Deferred.succeed(applied, undefined), Effect.never) : Effect.void,
    );
    const pc = computer({ after });
    const [mac, box] = [computer({ name: "mac" }), computer({ name: "box" })];
    box.settings.set("theme", "forest");
    await run(pc.engine.receive(await run(box.engine.join)));
    mac.settings.set("theme", "macchiato");
    const arrival = await run(mac.engine.join);
    crashes = true;
    await run(
      Effect.gen(function* () {
        const receiving = yield* Effect.forkChild(pc.engine.receive(arrival));
        yield* Deferred.await(applied);
        yield* Fiber.interrupt(receiving);
      }),
    );
    crashes = false;
    pc.settings.set("theme", "moss");
    await run(pc.engine.look);
    const [conflict] = (await run(pc.engine.status)).choices;

    expect(conflict?.choices.map(({ value }) => value)).toEqual(["moss", "macchiato", "forest"]);
  });

  it("syncs from a computer whose clock says 1970", async () => {
    const [pc, mac] = [computer(), computer({ name: "mac" })];
    pc.settings.set("theme", "dawn");
    const clock = now;
    now = -5;
    await run(pc.engine.look);
    now = clock;
    await run(mac.engine.receive(await run(pc.engine.entries)));

    expect(mac.settings.get("theme")).toBe("dawn");
  });

  it.each(["here", "there"] as const)(
    "removes a setting on both when %s, which did, wins",
    async (side) => {
      const { pc, mac } = await met();
      const [removes, edits] = side === "here" ? [pc, mac] : [mac, pc];
      removes.settings.delete("theme");
      edits.settings.set("theme", "forest");
      const theirs = await run(mac.engine.join);
      const { differing } = await run(pc.engine.compare(theirs));
      await run(pc.engine.meet(theirs, side));
      await run(mac.engine.receive(await run(pc.engine.entries)));

      expect(differing.map(({ key }) => key)).toEqual([THEME]);
      expect([pc, mac].map(({ settings }) => settings.get("theme"))).toEqual([
        undefined,
        undefined,
      ]);
      expect((await run(pc.engine.status)).choices).toEqual([]);
    },
  );

  it("asks and answers `prefer` again when an exchange was cut short", async () => {
    const { pc, mac } = await met();
    pc.settings.set("theme", "forest");
    mac.settings.set("theme", "moss");
    const theirs = await run(mac.engine.join);
    await run(pc.engine.meet(theirs, "here"));
    await run(pc.engine.meet(theirs, "there"));

    expect(pc.settings.get("theme")).toBe("moss");
  });

  it("leaves a separate key alone whichever side wins", async () => {
    const { pc, mac } = await met();
    pc.settings.set("theme", "forest");
    await run(pc.engine.look);
    await run(pc.engine.separate(THEME, true));
    mac.settings.set("theme", "midnight");
    await run(pc.engine.meet(await run(mac.engine.join), "here"));
    await run(mac.engine.receive(await run(pc.engine.entries)));

    expect(pc.settings.get("theme")).toBe("forest");
    expect(mac.settings.get("theme")).toBe("midnight");
  });

  it("neither keeps, sends nor takes the bots and routines an older version shared", async () => {
    const write = { by: ROGUE, at: 9 };
    const entryOf = (value: unknown) => ({
      context: { [ROGUE]: 9 },
      siblings: [{ ...write, of: ROGUE, from: "mac", value }],
    });
    const shared = {
      "bots/bot-radar": { name: "Radar" },
      "automations/automation-morning": action("bots.send"),
      "automations/automation-memory": action("bots.consolidate"),
      "automations/automation-deploy": action("workflows.start"),
    };
    const db = new Map<string, unknown>();
    for (const [key, value] of Object.entries(shared)) {
      db.set(`states/${key}`, {
        key,
        entry: entryOf(value),
        on: [write],
        base: value,
        changes: [],
      });
    }
    const upgraded = computer({ db });
    const keys = async (engine: Engine.Engine) =>
      (await run(engine.entries)).map(({ key }) => key).filter((key) => key in shared);
    expect(await keys(upgraded.engine)).toEqual(["automations/automation-deploy"]);

    const fresh = computer();
    await run(
      fresh.engine.receive(
        Object.entries(shared).map(([key, value]) => ({ key, entry: entryOf(value) })),
      ),
    );
    expect(await keys(fresh.engine)).toEqual(["automations/automation-deploy"]);
  });

  it("takes in only entries an engine can make, and the rest of a batch with them", async () => {
    const { pc, mac } = await met();
    mac.settings.set("order", "name");
    await run(mac.engine.look);
    const good = (await run(mac.engine.entries)).find(({ key }) => key === "settings/order");
    const entry = (at: number, covered = at) => ({
      context: { [ROGUE]: covered },
      siblings: [{ by: ROGUE, at, of: ROGUE, from: "mac", value: "evil" }],
    });
    const bad = [
      { key: THEME, entry: entry(100, 99) },
      { key: THEME, entry: entry(0) },
      { key: THEME, entry: entry(-5) },
      { key: THEME, entry: entry(Number.MAX_SAFE_INTEGER) },
      { key: THEME, entry: { context: { [ROGUE]: Date.now() * 2 }, siblings: [] } },
      {
        key: THEME,
        entry: { ...entry(9), siblings: [...entry(9).siblings, ...entry(9).siblings] },
      },
      { key: THEME, entry: { context: { constructor: 9 }, siblings: entry(9).siblings } },
      { key: THEME, entry: { ...entry(9), siblings: [{ ...entry(9).siblings[0], of: "mac" }] } },
      { key: "nonsense", entry: entry(9) },
      { key: "plugins/evil", entry: entry(9) },
      { key: THEME },
      null,
    ];
    await run(pc.engine.receive([...bad, good]));
    const once = [pc.state(THEME), pc.state("settings/order")];
    await run(pc.engine.receive([...bad, good]));
    pc.settings.set("theme", "moss");
    await run(pc.engine.look);

    expect(once[0]?.entry.siblings.map(({ value }) => value)).toEqual(["dawn"]);
    expect([pc.state("nonsense"), pc.state("plugins/evil")]).toEqual([undefined, undefined]);
    expect(pc.settings.get("order")).toBe("name");
    expect(pc.state("settings/order")).toEqual(once[1]);
    expect(pc.state(THEME)?.base).toBe("moss");
  });

  it("answers status and sends entries only once a look under way is done", async () => {
    const [disk, blocked] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const pc = computer({
      disk: Effect.andThen(Deferred.succeed(blocked, undefined), Deferred.await(disk)),
    });
    const mac = computer();
    mac.settings.set("theme", "forest");
    const entries = await run(mac.engine.join);
    const status = await run(
      Effect.gen(function* () {
        const receiving = yield* Effect.forkChild(pc.engine.receive(entries));
        yield* Deferred.await(blocked);
        const asking = yield* Effect.forkChild(pc.engine.status, { startImmediately: true });
        const sending = yield* Effect.forkChild(pc.engine.entries, { startImmediately: true });
        yield* Effect.yieldNow;
        expect(sending.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(disk, undefined);
        yield* Fiber.join(receiving);
        return yield* Fiber.join(asking);
      }),
    );

    expect(status.changes.map(({ key, after }) => [key, after])).toEqual([[THEME, "forest"]]);
  });

  it("offers to undo only the latest change of a key", async () => {
    const pc = computer();
    for (const value of [true, false, true]) {
      pc.settings.set("order", value);
      await run(pc.engine.look);
    }
    const { changes } = await run(pc.engine.status);
    const [latest, , oldest] = changes;

    expect(changes.map(({ undoable }) => undoable)).toEqual([true, false, false]);
    await expect(run(pc.engine.undo(oldest!.id))).rejects.toThrow("Undo that change first.");
    await run(pc.engine.undo(latest!.id));
    expect(pc.settings.get("order")).toBe(false);
  });

  it("asks for files, then for approval of the ones shown, all of them or none", async () => {
    const item: { value?: string } = {};
    const pc = computer({ extensions: withFiles(item) });
    const mac = computer({ name: "mac", extensions: withFiles({ value: "one" }) });
    const key = "extensions/cost";
    await run(pc.engine.receive(await run(mac.engine.join)));
    const wanted = [...(await run(SubscriptionRef.get(pc.engine.wanted))).keys()];
    await run(pc.engine.keep("other", new Uint8Array(1)));
    const uninvited = await run(pc.engine.fileOf("other"));
    await run(pc.engine.keep("one", new Uint8Array(1)));
    await run(pc.engine.look);
    const { held } = await run(pc.engine.status);
    const outdated = pc.engine.approve([
      { key, hash: "one" },
      { key, hash: "older" },
    ]);

    expect(wanted).toEqual(["one"]);
    expect(uninvited).toBeUndefined();
    expect(held).toMatchObject([{ key, approval: { hash: "one", from: "mac" } }]);
    await expect(run(outdated)).rejects.toThrow("Cost changed since.");
    await run(pc.engine.look);
    expect(item.value).toBeUndefined();
    await run(pc.engine.approve([{ key, hash: "one" }]));
    expect(item.value).toBe("one");
    expect((await run(pc.engine.status)).held).toEqual([]);
  });

  it("asks nobody to approve what a newer version took the place of", async () => {
    const reading = { fails: false };
    const extensions = withFiles({});
    const list = Effect.suspend(() =>
      reading.fails ? new SyncFailed({ reason: "The disk is away." }) : extensions.list([]),
    );
    const pc = computer({ extensions: { ...extensions, list: () => list } });
    const item = { value: "one" };
    const mac = computer({ name: "mac", extensions: withFiles(item) });
    const send = async () => run(pc.engine.receive(await run(mac.engine.join)));
    await send();
    await run(pc.engine.keep("one", new Uint8Array(1)));
    await run(pc.engine.look);
    const asked = pc.state("extensions/cost")?.approval;
    reading.fails = true;
    item.value = "two";
    await send();
    const after = pc.state("extensions/cost");
    reading.fails = false;

    expect(asked).toEqual({ hash: "one" });
    expect(after?.entry.siblings.map(({ value }) => value)).toEqual(["two"]);
    expect(after).not.toHaveProperty("approval");
    await expect(run(pc.engine.approve([{ key: "extensions/cost", hash: "one" }]))).rejects.toThrow(
      "Cost changed since.",
    );
  });

  it("offers a rename made before it heard that the project was forgotten", async () => {
    const [here, there] = [{ title: "Vorea" }, {}];
    const pc = computer({ projects: withProject(here) });
    const mac = computer({ name: "mac", projects: withProject(there) });
    await run(mac.engine.receive(await run(pc.engine.join)));
    await run(mac.engine.forget("projects/vorea"));
    here.title = "Vorea app";
    await run(pc.engine.receive(await run(mac.engine.entries)));
    await run(mac.engine.receive(await run(pc.engine.entries)));

    expect(here.title).toBe("Vorea app");
    expect((await run(mac.engine.status)).offers.map(({ value }) => value)).toEqual(["Vorea app"]);
    expect((await run(pc.engine.status)).choices[0]?.choices.map(({ value }) => value)).toEqual([
      "Vorea app",
      undefined,
    ]);
  });

  it("takes what is held at the source for neither an edit nor a removal", async () => {
    const item: { value?: string; held?: string } = { value: "one" };
    const pc = computer({ extensions: withFiles(item) });
    await run(pc.engine.join);
    const before = await run(pc.engine.entries);
    Object.assign(item, { value: undefined, held: "It has a secret in it." });
    await run(pc.engine.look);

    expect(await run(pc.engine.entries)).toEqual(before);
    expect((await run(pc.engine.status)).held).toEqual([
      { key: "extensions/cost", title: "Cost", reason: "It has a secret in it." },
    ]);
  });

  it.each([
    ["an edit got in first", Effect.void],
    ["its file was locked", new SyncFailed({ reason: "The file is locked." })],
  ])("asks for another look when an arrival wasn't put in place because %s", async (_, disk) => {
    const edit = Effect.sync(() => void pc.settings.set("theme", "moss"));
    const pc: ReturnType<typeof computer> = computer({ disk: Effect.andThen(edit, disk) });
    const mac = computer({ name: "mac" });
    mac.settings.set("theme", "forest");
    await run(pc.engine.receive(await run(mac.engine.join)));
    const again = await run(
      Stream.runHead(pc.engine.unfinished).pipe(Effect.timeoutOption("1 second")),
    );

    expect(again._tag).toBe("Some");
  });
});
