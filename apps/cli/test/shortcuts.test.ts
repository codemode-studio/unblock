import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";

const SLOW = { timeout: 60_000 };

interface Binding {
  readonly command: string;
  readonly key: string;
  readonly when?: string;
  readonly source: "default" | "custom";
  readonly unassigned: boolean;
  readonly conflicts: ReadonlyArray<string>;
}

interface Snapshot {
  readonly bindings: ReadonlyArray<Binding>;
  readonly commands: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly issues: ReadonlyArray<string>;
}

let kernel: ScriptedKernel;

const of = (snapshot: Snapshot, command: string) =>
  snapshot.bindings
    .filter((binding) => binding.command === command)
    .map(({ key, when, source, unassigned, conflicts }) => ({
      key,
      when,
      source,
      unassigned,
      conflicts,
    }));

const conflicts = (snapshot: Snapshot, command: string) =>
  of(snapshot, command).map((each) => each.conflicts);

const bindings = (until: (snapshot: Snapshot) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "shortcuts.bindings", input: {} }).pipe(
      Stream.map(({ item }) => item as Snapshot),
      Stream.filter(until),
      Stream.runHead,
      Effect.map((found) => (found._tag === "Some" ? found.value : undefined)),
    );
  });

const settingsFile = () => NodePath.join(kernel.home, "settings.json");

const savedRules = () =>
  JSON.parse(NodeFS.readFileSync(settingsFile(), "utf8"))["shortcuts.rules"] as unknown;

beforeAll(async () => {
  kernel = await start("shortcuts-");
  await kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      yield* client["extension.watch"]().pipe(
        Stream.filter((event) =>
          event._tag === "Snapshot"
            ? event.extensions.some((each) => each.id === "shortcuts" && each.state === "active")
            : event._tag === "Updated" &&
              event.status.id === "shortcuts" &&
              event.status.state === "active",
        ),
        Stream.runHead,
      );
    }),
  );
}, 60_000);

afterAll(async () => {
  await kernel.stop();
});

describe("keyboard shortcuts", () => {
  afterEach(async () => {
    await kernel.run(
      Effect.ignore(invoke("shortcuts.reset", { layer: "space" })).pipe(
        Effect.andThen(Effect.ignore(invoke("shortcuts.reset", { layer: "user" }))),
      ),
    );
  });
  it("starts from T3 Code's defaults for the commands the desktop has", SLOW, async () => {
    const listed = await kernel.run(invoke<Snapshot>("shortcuts.list", {}));

    expect(of(listed, "commandPalette.toggle")).toEqual([
      { key: "mod+k", when: "!terminalFocus", source: "default", unassigned: false, conflicts: [] },
    ]);
    expect(of(listed, "inbox.toggle")).toEqual([
      { key: "mod+i", when: "!terminalFocus", source: "default", unassigned: false, conflicts: [] },
    ]);
    expect(of(listed, "machines.toggle")).toEqual([
      {
        key: "mod+alt+m",
        when: "!terminalFocus",
        source: "default",
        unassigned: false,
        conflicts: [],
      },
    ]);
    expect(of(listed, "automations.toggle").map((each) => each.key)).toEqual(["mod+alt+a"]);
    expect(of(listed, "projectSearch.toggle").map((each) => each.key)).toEqual(["mod+shift+f"]);
    expect(of(listed, "thread.jump.3")).toEqual([
      {
        key: "mod+3",
        when: "!modelPickerOpen && isDesktop",
        source: "default",
        unassigned: false,
        conflicts: [],
      },
    ]);
    expect(listed.commands.map((each) => each.id)).not.toContain("usage.open");
    expect(listed.bindings.map((each) => each.command)).not.toContain("usage.open");
    expect(listed.commands.find((each) => each.id === "thread.jump.3")?.title).toBe(
      "Go to thread 3",
    );
    expect(listed.issues).toEqual([]);
  });

  it(
    "saves a rule over the default, reports the collision, unassigns and resets, and tells subscribers",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const followed = yield* Effect.forkChild(
            bindings((snapshot) => of(snapshot, "chat.find").some((each) => each.key === "mod+k")),
          );
          const set = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.find",
            key: "Mod+K",
            replace: { key: "mod+f", when: "!terminalFocus && !previewFocus" },
          });
          const streamed = yield* Fiber.join(followed);
          const file = savedRules();
          const removed = yield* invoke<Snapshot>("shortcuts.remove", {
            command: "chat.find",
            key: "mod+k",
          });
          const rebound = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.find",
            key: "mod+alt+f",
          });
          const reset = yield* invoke<Snapshot>("shortcuts.reset", { command: "chat.find" });
          return {
            set,
            streamed,
            file,
            removed,
            rebound,
            reset,
            after: NodeFS.readFileSync(settingsFile(), "utf8"),
          };
        }),
      );

      expect(of(result.set, "chat.find")).toEqual([
        {
          key: "mod+k",
          when: undefined,
          source: "custom",
          unassigned: false,
          conflicts: ["commandPalette.toggle"],
        },
      ]);
      expect(of(result.set, "commandPalette.toggle")[0]?.conflicts).toEqual(["chat.find"]);
      expect(of(result.streamed!, "chat.find").map((each) => each.key)).toEqual(["mod+k"]);
      expect(result.file).toEqual([{ key: "mod+k", command: "chat.find" }]);
      expect(of(result.removed, "chat.find")).toEqual([
        { key: "mod+k", when: "false", source: "custom", unassigned: true, conflicts: [] },
      ]);
      expect(of(result.rebound, "chat.find")).toEqual([
        {
          key: "mod+alt+f",
          when: "!terminalFocus && !previewFocus",
          source: "custom",
          unassigned: false,
          conflicts: [],
        },
      ]);
      expect(of(result.reset, "chat.find")).toEqual([
        {
          key: "mod+f",
          when: "!terminalFocus && !previewFocus",
          source: "default",
          unassigned: false,
          conflicts: [],
        },
      ]);
      expect(result.after).not.toContain("shortcuts.rules");
    },
  );

  it(
    "reports a collision between conditions that can hold together, and none between ones that cannot",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const together = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.find",
            key: "mod+k",
            when: "!terminalFocus && !previewFocus",
            only: true,
          });
          const apart = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.find",
            key: "mod+k",
            when: "terminalFocus || false",
            only: true,
          });
          yield* invoke("shortcuts.reset", { command: "chat.find" });
          return { together, apart };
        }),
      );
      expect(conflicts(result.together, "chat.find")).toEqual([["commandPalette.toggle"]]);
      expect(conflicts(result.together, "commandPalette.toggle")).toEqual([["chat.find"]]);
      expect(conflicts(result.apart, "chat.find")).toEqual([[]]);
      expect(conflicts(result.apart, "commandPalette.toggle")).toEqual([[]]);
    },
  );

  it(
    "gives a command with two keys a single one, and takes every key away at once",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const only = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.new",
            key: "mod+shift+y",
            when: "!terminalFocus",
            only: true,
          });
          const added = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.new",
            key: "mod+alt+y",
          });
          const swapped = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.new",
            key: "mod+shift+u",
            when: "!terminalFocus",
            replace: { key: "mod+shift+y", when: "!terminalFocus" },
          });
          yield* invoke("shortcuts.set", {
            command: "chat.new",
            key: "mod+shift+y",
            when: "!terminalFocus",
            replace: { key: "mod+shift+u", when: "!terminalFocus" },
          });
          const removed = yield* invoke<Snapshot>("shortcuts.remove", { command: "chat.new" });
          const again = yield* invoke<Snapshot>("shortcuts.remove", { command: "chat.new" });
          const reset = yield* invoke<Snapshot>("shortcuts.reset", { command: "chat.new" });
          const oneDefaultLeft = yield* invoke<Snapshot>("shortcuts.remove", {
            command: "chat.new",
            key: "mod+shift+o",
            when: "!terminalFocus",
          });
          yield* invoke("shortcuts.reset", { command: "chat.new" });
          return { only, added, swapped, removed, again, reset, oneDefaultLeft };
        }),
      );
      const keys = (snapshot: Snapshot) => of(snapshot, "chat.new").map((each) => each.key);

      expect(of(result.only, "chat.new")).toEqual([
        {
          key: "mod+shift+y",
          when: "!terminalFocus",
          source: "custom",
          unassigned: false,
          conflicts: [],
        },
      ]);
      expect(keys(result.added)).toEqual(["mod+shift+y", "mod+alt+y"]);
      expect(keys(result.swapped)).toEqual(["mod+shift+u", "mod+alt+y"]);
      expect(of(result.removed, "chat.new")).toEqual([
        { key: "mod+shift+y", when: "false", source: "custom", unassigned: true, conflicts: [] },
      ]);
      expect(of(result.again, "chat.new")).toEqual(of(result.removed, "chat.new"));
      expect(keys(result.reset)).toEqual(["mod+n", "mod+shift+o"]);
      expect(of(result.oneDefaultLeft, "chat.new")).toEqual([
        {
          key: "mod+n",
          when: "!terminalFocus",
          source: "custom",
          unassigned: false,
          conflicts: [],
        },
      ]);
    },
  );

  it(
    "refuses a thread's agent, an unknown command and a key that is not one, and changes nothing",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          const agent = { who: "agent", thread: "thread-1", level: "full-access" } as const;
          const input = { command: "sidebar.toggle", key: "mod+e" };
          return {
            agentReads: (yield* invokeAs<Snapshot>(agent, "shortcuts.list", {})).bindings.length,
            agentSets: yield* why(invokeAs(agent, "shortcuts.set", input)),
            agentResets: yield* why(invokeAs(agent, "shortcuts.reset", { command: input.command })),
            readOnly: yield* why(
              invokeAs({ who: "person", level: "read-only" }, "shortcuts.set", input),
            ),
            unknown: yield* why(invoke("shortcuts.set", { command: "usage.open", key: "mod+u" })),
            badKey: yield* why(invoke("shortcuts.set", { command: "sidebar.toggle", key: "mod+" })),
            badWhen: yield* why(invoke("shortcuts.set", { ...input, when: "terminalFocus &&" })),
            noSuchKey: yield* why(
              invoke("shortcuts.set", { command: "sidebar.toggle", key: "mod+notakey" }),
            ),
            listed: yield* invoke<Snapshot>("shortcuts.list", {}),
          };
        }),
      );

      expect(result.agentReads).toBeGreaterThan(0);
      expect(result.agentSets).toContain("A thread's agent can read keyboard shortcuts");
      expect(result.agentResets).toContain("A thread's agent can read keyboard shortcuts");
      expect(result.readOnly).toContain("shortcuts.set");
      expect(result.unknown).toContain("No command named usage.open takes a shortcut");
      expect(result.badKey).toContain('"mod+" is not a shortcut');
      expect(result.badWhen).toContain('"terminalFocus &&" is not a condition');
      expect(result.noSuchKey).toContain('"mod+notakey" ends in a key the desktop cannot read');
      expect(of(result.listed, "sidebar.toggle").map((each) => each.key)).toEqual(["mod+b"]);
    },
  );

  it(
    "edits the layer it is asked to and leaves the rules of the other out of it",
    SLOW,
    async () => {
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("spaces.create", { id: "work" });
          yield* invoke("shortcuts.set", {
            command: "sidebar.toggle",
            key: "mod+e",
            only: true,
            layer: "space",
          });
          const user = yield* invoke<Snapshot>("shortcuts.set", {
            command: "chat.find",
            key: "mod+alt+f",
            only: true,
            layer: "user",
          });
          const userFile = savedRules();
          const defaults = yield* invoke<Snapshot>("shortcuts.list", { layer: "user" });
          yield* invoke("shortcuts.reset", { command: "chat.find", layer: "user" });
          const afterUserReset = NodeFS.readFileSync(settingsFile(), "utf8");
          const space = yield* invoke<Snapshot>("shortcuts.reset", { layer: "space" });
          yield* invoke("shortcuts.set", {
            command: "chat.find",
            key: "mod+alt+f",
            only: true,
            layer: "user",
          });
          const firstOverride = yield* invoke<Snapshot>("shortcuts.set", {
            command: "sidebar.toggle",
            key: "mod+e",
            only: true,
            layer: "space",
          });
          yield* invoke("shortcuts.reset", { layer: "space", command: "sidebar.toggle" });
          const builtin = yield* invoke<Snapshot>("shortcuts.reset", {
            layer: "space",
            command: "chat.find",
          });
          const inherited = yield* invoke<Snapshot>("shortcuts.reset", { layer: "space" });
          yield* invoke("shortcuts.reset", { layer: "user" });
          return {
            user,
            defaults,
            userFile,
            afterUserReset,
            space,
            firstOverride,
            builtin,
            inherited,
          };
        }).pipe(Effect.ensuring(Effect.ignore(invoke("spaces.remove", { id: "work" })))),
      );

      expect(result.userFile).toEqual([{ key: "mod+alt+f", command: "chat.find" }]);
      expect(of(result.user, "sidebar.toggle").map((each) => each.key)).toEqual(["mod+e"]);
      expect(of(result.defaults, "chat.find").map((each) => each.key)).toEqual(["mod+alt+f"]);
      expect(of(result.firstOverride, "chat.find").map((each) => each.key)).toEqual(["mod+alt+f"]);
      expect(of(result.builtin, "chat.find").map((each) => each.key)).toEqual(["mod+f"]);
      expect(of(result.inherited, "chat.find").map((each) => each.key)).toEqual(["mod+alt+f"]);
      expect(result.afterUserReset).not.toContain("shortcuts.rules");
      expect(of(result.space, "sidebar.toggle").map((each) => each.key)).toEqual(["mod+b"]);
    },
  );

  it(
    "follows a hand edit of the settings file, keeps a rule it could not read when it writes, and resets all",
    SLOW,
    async () => {
      const broken = { key: "mod+", command: "sidebar.toggle" };
      const noSuchKey = { key: "mod+notakey", command: "diff.toggle" };
      const result = await kernel.run(
        Effect.gen(function* () {
          const followed = yield* Effect.forkChild(
            bindings((snapshot) =>
              of(snapshot, "sidebar.toggle").some((each) => each.key === "mod+e"),
            ),
          );
          NodeFS.writeFileSync(
            settingsFile(),
            JSON.stringify({
              "shortcuts.rules": [{ key: "mod+e", command: "sidebar.toggle" }, broken, noSuchKey],
            }),
          );
          const edited = yield* Fiber.join(followed);
          yield* invoke("shortcuts.set", { command: "chat.new", key: "mod+shift+y" });
          const file = savedRules();
          const reset = yield* invoke<Snapshot>("shortcuts.reset", {});
          return { edited, file, reset, after: NodeFS.readFileSync(settingsFile(), "utf8") };
        }),
      );

      expect(result.edited?.issues).toEqual([
        '"mod+" is not a shortcut. Write keys joined with +, like mod+shift+k.',
        '"mod+notakey" ends in a key the desktop cannot read. End it in a letter, a digit, a symbol or a key such as enter, escape, space, arrowup or f5.',
      ]);
      expect(of(result.edited!, "diff.toggle").map((each) => each.key)).toEqual(["mod+d"]);
      expect(result.file).toEqual([
        { key: "mod+e", command: "sidebar.toggle" },
        broken,
        noSuchKey,
        { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
        { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
        { key: "mod+shift+y", command: "chat.new" },
      ]);
      expect(result.reset.bindings.every((binding) => binding.source === "default")).toBe(true);
      expect(result.reset.issues).toEqual([]);
      expect(result.after).not.toContain("shortcuts.rules");
    },
  );
});
