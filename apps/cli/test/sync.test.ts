import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Preview, Status } from "../../../extensions/sync/src/model.ts";
import { userSettingsLockPath, withExclusiveFileLock } from "../src/space-lock.ts";
import { invoke, invokeAs, type ScriptedKernel, start, why } from "./scripted-kernel.ts";
import { steadyPort } from "./steady-port.ts";

const SLOW = { timeout: 120_000 };
const THEME = "settings/user/themes.selected";
const RULES = "settings/user/shortcuts.rules";
const SORT = "settings/user/threads.projectOrder";

const starting: Array<Promise<ScriptedKernel>> = [];
/** Also closes a kernel that was still starting when its test failed, and one that won't stop. */
afterEach(async () => {
  await Promise.allSettled(
    starting.splice(0).map(async (kernel) => {
      const { stop, kill } = await kernel;
      const late = setTimeout(kill, 5_000);
      await stop();
      clearTimeout(late);
    }),
  );
}, 60_000);

const theme = (dark: string) => ({ light: "themes.dawn", dark });

const set = (kernel: ScriptedKernel, id: string, value: unknown) =>
  kernel.run(invoke("settings.set", { id, value }));

const saved = (kernel: ScriptedKernel): Record<string, unknown> => {
  const file = NodePath.join(kernel.home, "settings.json");
  return JSON.parse(NodeFS.readFileSync(file, "utf8"));
};

/** A kernel on a home of its own, listening on this computer only. */
const computer = async (name: string) => {
  const kernel = await starting[starting.push(start(`sync-${name}-`)) - 1]!;
  await set(kernel, "machines.name", name);
  const port = await steadyPort(19_000);
  await set(kernel, "machines.listen", { enabled: true, host: "127.0.0.1", port });
  return kernel;
};

const link = async (from: ScriptedKernel, to: ScriptedKernel, name: string, level: string) => {
  const pairing = await to.run(invoke<{ link: string }>("machines.pair", { kind: "link", level }));
  await from.run(invoke("machines.link", { link: pairing.link, name }));
};

const status = (kernel: ScriptedKernel) => kernel.run(invoke<Status>("sync.status", {}));

const follow = (caller?: Caller) =>
  Effect.flatMap(KernelClient.KernelClient, (client) =>
    Stream.runHead(
      client["stream.subscribe"]({ id: "sync.changes", input: {}, ...(caller && { caller }) }),
    ),
  );

/** The first status of `kernel`, now or later, that `holds` accepts. */
const until = (kernel: ScriptedKernel, holds: (status: Status) => boolean) =>
  kernel.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const found = yield* client["stream.subscribe"]({ id: "sync.changes", input: {} }).pipe(
        Stream.map(({ item }) => item as Status),
        Stream.filter(holds),
        Stream.runHead,
      );
      return Option.getOrThrow(found);
    }),
  );

const arrived = (id: string, value: unknown) => (now: Status) =>
  now.changes.some(
    (change) =>
      change.key === id &&
      change.undoable &&
      JSON.stringify(change.after) === JSON.stringify(value),
  );
const isOn = (now: Status) => now.machines[0]?.state === "on";

/** A PC that holds a full-access link to a Mac, with sync on. */
const synced = async () => {
  const [pc, mac] = await Promise.all([computer("pc"), computer("mac")]);
  await link(pc, mac, "mac", "full-access");
  await pc.run(invoke("sync.enable", { machine: "mac" }));
  await Promise.all([until(pc, isOn), until(mac, isOn)]);
  return { pc, mac };
};

const inConflict = (now: Status) => now.choices.length === 1;
const isStopped = (now: Status) => now.machines[0]?.state === "stopped";
const values = (now: Status) => now.choices[0]!.choices.map((each) => each.value);

describe("syncing a space's setup between two computers", () => {
  it(
    "shows what would change, asks whose values win, and brings over only what is marked",
    SLOW,
    async () => {
      const [pc, mac] = await Promise.all([computer("pc"), computer("mac")]);
      const rules = [{ key: "mod+shift+k", command: "chat.new" }];
      await link(pc, mac, "mac", "full-access");
      await set(pc, "themes.selected", theme("themes.forest"));
      await set(pc, "shortcuts.rules", rules);
      await set(pc, "terminal.shell", "/bin/pc-shell");
      await set(pc, "threads.modelPresets", []);
      await set(mac, "themes.selected", theme("themes.midnight"));
      await set(mac, "threads.projectOrder", "name");

      const preview = await pc.run(invoke<typeof Preview.Type>("sync.preview", { machine: "mac" }));
      const nothingYet = await status(mac);
      const undecided = await pc.run(why(invoke("sync.enable", { machine: "mac" })));
      await pc.run(invoke("sync.enable", { machine: "mac", prefer: "here" }));
      const there = await until(mac, (now) => arrived(RULES, rules)(now) && isOn(now));

      expect({
        here: preview.here,
        there: preview.there,
        differing: preview.differing,
      }).toEqual({
        here: { settings: 3 },
        there: { settings: 2 },
        differing: [
          {
            key: THEME,
            title: "Theme",
            here: theme("themes.forest"),
            there: theme("themes.midnight"),
          },
        ],
      });
      expect(nothingYet).toMatchObject({ machines: [], changes: [], choices: [] });
      expect(undecided).toContain("The two differ in Theme.");
      expect(saved(mac)).toMatchObject({
        "themes.selected": theme("themes.forest"),
        "shortcuts.rules": rules,
        "threads.projectOrder": "name",
      });
      expect(saved(pc)["threads.projectOrder"]).toBe("name");
      expect(saved(mac)).not.toHaveProperty(["terminal.shell"]);
      expect(
        there.choices.map(({ key, choices }) => [key, choices.map((each) => each.value)]),
      ).toEqual([[THEME, [theme("themes.forest"), theme("themes.midnight")]]]);
    },
  );

  it(
    "keeps edits both made while apart, through a kill, and settles and undoes them on both",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      await set(pc, "themes.selected", theme("themes.graphite"));
      await until(mac, arrived(THEME, theme("themes.graphite")));

      mac.kill();
      await until(pc, (now) => now.machines[0]?.state === "away");
      const unreachable = await pc.run(why(invoke("sync.preview", { machine: "mac" })));
      expect(unreachable).toBe(
        "sync.preview failed: mac can't be reached. Check that it is on and connected, then try again.",
      );
      const file = NodePath.join(mac.home, "settings.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          ...saved(mac),
          "themes.selected": theme("themes.midnight"),
          "threads.projectOrder": "name",
        }),
      );
      await set(pc, "themes.selected", theme("themes.forest"));
      await set(pc, "threads.sidebarGrouping", "by-project");
      await mac.restart();

      const [onPc, onMac] = await Promise.all([until(pc, inConflict), until(mac, inConflict)]);
      expect(values(onPc)).toEqual(values(onMac));
      expect(values(onPc).toSorted()).toHaveLength(2);
      expect(saved(pc)["themes.selected"]).toEqual(values(onPc)[0]);
      expect(saved(mac)["themes.selected"]).toEqual(values(onPc)[0]);
      expect(saved(pc)["threads.projectOrder"]).toBe("name");
      expect(saved(mac)["threads.sidebarGrouping"]).toBe("by-project");

      const [inForce, other] = onMac.choices[0]!.choices;
      await mac.run(invoke("sync.choose", { key: THEME, choice: other!.id, over: [inForce!.id] }));
      const settled = (now: Status) =>
        now.choices.length === 0 && arrived(THEME, other!.value)(now);
      const chosen = await until(pc, settled);
      const again = await mac.run(
        why(invoke("sync.choose", { key: THEME, choice: inForce!.id, over: [other!.id] })),
      );
      expect(again).toContain("The choices changed.");

      const change = chosen.changes.find((each) => each.key === THEME && each.undoable)!;
      const older = chosen.changes.find((each) => each.key === THEME && !each.undoable)!;
      const tooEarly = await pc.run(why(invoke("sync.undo", { change: older.id })));
      await pc.run(invoke("sync.undo", { change: change.id }));
      await until(mac, arrived(THEME, inForce!.value));
      expect(tooEarly).toContain("Undo that change first.");
      expect(saved(pc)["themes.selected"]).toEqual(inForce!.value);
      expect(saved(mac)["themes.selected"]).toEqual(inForce!.value);
    },
  );

  it("keeps one key separate here until it is shared again", SLOW, async () => {
    const { pc, mac } = await synced();
    await pc.run(invoke("sync.separate", { key: THEME, separate: true }));
    await set(pc, "themes.selected", theme("themes.forest"));
    await set(mac, "themes.selected", theme("themes.midnight"));
    await set(mac, "threads.projectOrder", "name");
    const apart = await until(pc, arrived(SORT, "name"));
    await set(pc, "threads.sidebarGrouping", "by-project");
    await until(mac, arrived("settings/user/threads.sidebarGrouping", "by-project"));
    const kept = [saved(pc)["themes.selected"], saved(mac)["themes.selected"]];
    await pc.run(invoke("sync.separate", { key: THEME, separate: false }));

    expect(apart.separate).toEqual([{ key: THEME, title: "Theme" }]);
    expect(kept).toEqual([theme("themes.forest"), theme("themes.midnight")]);
    expect(saved(pc)["themes.selected"]).toEqual(theme("themes.midnight"));
  });

  it("waits while the settings file can't be read, then goes on", SLOW, async () => {
    const { pc, mac } = await synced();
    const file = NodePath.join(mac.home, "settings.json");
    const whole = NodeFS.readFileSync(file, "utf8");
    NodeFS.writeFileSync(file, whole.slice(0, -4));
    await set(pc, "threads.projectOrder", "name");
    await mac.logged("Sync looks again", "not valid JSON");
    NodeFS.writeFileSync(file, whole);
    await until(mac, arrived(SORT, "name"));
  });

  it("puts a change in place once the settings file isn't locked anymore", SLOW, async () => {
    const { pc, mac } = await synced();
    const held = await Effect.runPromise(
      withExclusiveFileLock(
        userSettingsLockPath(mac.home),
        5_000,
        Effect.promise(async () => {
          await set(pc, "threads.projectOrder", "name");
          return until(mac, (now) => now.held.some(({ key }) => key === SORT));
        }),
      ),
    );
    const now = await until(mac, arrived(SORT, "name"));

    expect(held.held[0]?.reason).toContain("lock");
    expect(now.held).toEqual([]);
  });

  it("goes on when the settings file couldn't be read as the kernel started", SLOW, async () => {
    const { pc, mac } = await synced();
    const file = NodePath.join(pc.home, "settings.json");
    const whole = NodeFS.readFileSync(file, "utf8");
    pc.kill();
    NodeFS.writeFileSync(file, whole.slice(0, -4));
    // Threads don't load without settings, so the restart never counts as done.
    void pc.restart().catch(() => {});
    await pc.logged("Extension threads failed to load");
    const edited = { ...JSON.parse(whole), "themes.selected": theme("themes.forest") };
    NodeFS.writeFileSync(file, JSON.stringify(edited));
    await until(mac, arrived(THEME, theme("themes.forest")));
    await set(pc, "themes.selected", theme("themes.midnight"));
    await until(mac, arrived(THEME, theme("themes.midnight")));
  });

  it("holds a model whose agent isn't here until it is", SLOW, async () => {
    const { pc, mac } = await synced();
    const work = [{ id: "claude-work", name: "Work" }];
    const model = { instanceId: "claude-work", model: "claude-sonnet-4-6" };
    await set(pc, "agent-claude.instances", work);
    await set(pc, "threads.defaultModel", model);
    const holds = await until(mac, (now) => now.held.length > 0);
    const before = saved(mac);
    await set(mac, "agent-claude.instances", work);
    const now = await until(mac, arrived("settings/user/threads.defaultModel", model));

    expect(holds.held).toEqual([
      {
        key: "settings/user/threads.defaultModel",
        title: "Default model for new threads",
        reason:
          "The agent claude-work isn't on this computer. Add it here under that id, or keep this setting separate.",
      },
    ]);
    expect(before).not.toHaveProperty(["threads.defaultModel"]);
    expect(now.held).toEqual([]);
  });

  it("shows what syncs at full access on the computer itself alone", SLOW, async () => {
    const { pc } = await synced();
    const limited = { who: "person", level: "auto-accept-edits" } as const;
    const overLink = { machine: "mac", command: "sync.status", input: {} };
    const refusals = await pc.run(
      Effect.all([
        why(invokeAs(limited, "sync.status", {})),
        why(follow(limited)),
        why(invoke("machines.call", overLink)),
        why(invokeAs({ who: "agent", level: "full-access" }, "machines.call", overLink)),
      ]),
    );
    await pc.run(invoke("machines.unlink", { name: "mac" }));
    const unlinked = await until(pc, isStopped);

    const elsewhere =
      "machines.call failed: sync.status failed on mac: What syncs is shown only on the computer itself.";
    expect(refusals).toEqual([
      "sync.status needs the full-access level; this caller has auto-accept-edits.",
      "sync.changes needs the full-access level; this caller has auto-accept-edits.",
      elsewhere,
      elsewhere,
    ]);
    expect(unlinked.machines[0]).toMatchObject({ name: "mac", reason: "mac isn't linked here." });
  });

  it("stops on both, saying why, when the link drops below full access", SLOW, async () => {
    const { pc, mac } = await synced();
    const { machine } = await pc.run(invoke<{ machine: string }>("machines.status", {}));
    await mac.run(invoke("machines.narrow", { device: machine, level: "auto-accept-edits" }));
    const [onPc, onMac] = await Promise.all([until(pc, isStopped), until(mac, isStopped)]);
    await set(pc, "threads.projectOrder", "name");
    const again = await pc.run(why(invoke("sync.enable", { machine: "mac" })));

    const reason =
      "Sync stopped: mac allows only auto-accept-edits access now, and sync needs full access.";
    expect(onPc.machines[0]?.reason).toContain(reason);
    expect(onMac.machines[0]?.reason).toContain(reason);
    expect(again).toContain(reason);
    expect(saved(mac)).not.toHaveProperty(["threads.projectOrder"]);
  });

  it(
    "leaves everything in place when turned off, and takes up later edits when on again",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      await set(pc, "threads.projectOrder", "name");
      await until(mac, arrived(SORT, "name"));
      await mac.run(invoke("sync.disable", { machine: "pc" }));
      const off = await until(pc, isStopped);
      await pc.run(invoke("settings.reset", { id: "threads.projectOrder" }));
      await set(pc, "themes.selected", theme("themes.forest"));
      await set(mac, "themes.selected", theme("themes.midnight"));
      const stayed = saved(mac)["threads.projectOrder"];
      const on = await pc.run(invoke<Status>("sync.enable", { machine: "mac", prefer: "there" }));
      await until(mac, (now) =>
        now.changes.some((each) => each.key === SORT && !("after" in each)),
      );
      const left = await pc.run(invoke("sync.disable", { machine: "mac" }));

      expect(off.machines[0]?.reason).toBe("Sync was turned off on mac.");
      expect(stayed).toBe("name");
      expect(on.choices[0]?.choices.map(({ from, value }) => [from, value])).toEqual([
        ["mac", theme("themes.midnight")],
        ["pc", theme("themes.forest")],
      ]);
      expect(saved(pc)["themes.selected"]).toEqual(theme("themes.midnight"));
      expect(saved(mac)["themes.selected"]).toEqual(theme("themes.midnight"));
      expect(saved(mac)).not.toHaveProperty(["threads.projectOrder"]);
      expect(left).toEqual({ there: "off" });
      expect((await status(mac)).machines).toEqual([]);
    },
  );

  it("refuses agents, limited links and a computer with the same identity", SLOW, async () => {
    const [pc, mac] = await Promise.all([computer("pc"), computer("mac")]);
    await link(pc, mac, "mac", "auto-accept-edits");
    const limited = await pc.run(why(invoke("sync.enable", { machine: "mac" })));
    const agent = { who: "agent", thread: "thread-1", level: "full-access" } as const;
    const byAgent = await pc.run(
      Effect.all([
        why(invokeAs(agent, "sync.enable", { machine: "mac" })),
        why(invokeAs(agent, "sync.separate", { key: THEME, separate: true })),
        why(invoke("sync.meet", { format: 1, join: true })),
      ]),
    );
    const file = NodePath.join(pc.home, "access", "links.json");
    const { machine } = await pc.run(invoke<{ machine: string }>("machines.status", {}));
    const links = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    links.links[0] = { ...links.links[0], machine, level: "full-access" };
    NodeFS.writeFileSync(file, JSON.stringify(links));
    await pc.restart();
    const twin = await pc.run(why(invoke("sync.enable", { machine: "mac" })));

    expect(limited).toContain("sync needs full access");
    expect(byAgent).toEqual([
      "sync.enable is not available to agents.",
      "sync.separate is not available to agents.",
      "sync.meet is only for a machine linked to this one, calling over its link.",
    ]);
    expect(twin).toContain("Both computers have the same identity");
  });
});
