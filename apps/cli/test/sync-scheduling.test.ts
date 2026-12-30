import * as NodePath from "node:path";
import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import type { Automation } from "../../../extensions/automations/src/model.ts";
import {
  gitIn,
  repository,
  invoke,
  invokeAs,
  scripted,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { applied, arrived, set, SLOW, synced, until } from "./sync-kernels.ts";

/** A PC and a Mac that sync, each with a checkout of one repository, and the PC's project for it. */
const checkouts = async () => {
  const { pc, mac } = await synced();
  const [project] = await Promise.all(
    [pc, mac].map(async (k) => {
      const folder = repository(NodePath.join(k.home, "monodrive"));
      gitIn(folder, "remote", "add", "origin", "https://github.com/example/monodrive.git");
      await set(k, "threads.linkFolders", [k.home]);
      return (await k.run(invoke<{ project: { id: string } }>("projects.add", { folder }))).project;
    }),
  );
  return { pc, mac, projectId: project!.id };
};
const review = {
  name: "Review",
  triggers: [{ kind: "schedule", everyMinutes: 60 }],
  prompt: "Review the build",
  accessMode: "full-access",
  modelSelection: scripted,
  workspace: "folder",
};

const latest = (k: ScriptedKernel, id: string, started = false) =>
  k.run(
    Effect.gen(function* () {
      const client = yield* KernelClient.KernelClient;
      const last = yield* client["stream.subscribe"]({ id: "automations.all", input: {} }).pipe(
        Stream.map(({ item }) => {
          const change = item as { documents?: Automation[]; document?: Automation };
          return (
            change.documents?.find((a) => a.id === id) ??
            (change.document?.id === id ? change.document : undefined)
          )?.lastRun;
        }),
        Stream.filter(
          (run) =>
            run != null &&
            (started
              ? run.threadId !== null || run.status === "failed"
              : run.status !== "pending" && run.status !== "running"),
        ),
        Stream.runHead,
      );
      return Option.getOrThrow(last);
    }),
  );

it(
  "hands a schedule over and back on a single link, preserving its due time across restarts",
  SLOW,
  async () => {
    const { pc, mac, projectId } = await checkouts();
    const { automation } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", { ...review, projectId }),
    );
    const automationId = automation.id;
    await applied(mac, `automations/${automationId}`);
    const get = async (k: ScriptedKernel) =>
      (await k.run(invoke<{ automation: Automation }>("automations.get", { automationId })))
        .automation;
    const inspect = async (k: ScriptedKernel) =>
      k.run(
        invoke<{ machine: string; local: boolean; targets: { machine: string; name: string }[] }>(
          "automations.scheduling",
          { automationId, inspect: true },
        ),
      );
    const before = await get(pc);
    const here = await inspect(pc);
    expect(here).toMatchObject({ local: true, targets: [{ name: "mac" }] });
    const machine = here.targets[0]!.machine;
    const move = (target: string) =>
      pc.run(invoke("automations.moveSchedule", { automationId, machine: target }));
    expect(await mac.run(why(invoke("automations.run", { automationId })))).toContain("schedules");
    expect(
      await pc.run(
        why(
          invokeAs({ who: "agent", level: "full-access" }, "automations.moveSchedule", {
            automationId,
            machine,
          }),
        ),
      ),
    ).toBeTruthy();
    await move(machine);
    await move(machine);
    expect(await get(pc)).toMatchObject({ machine, nextRunAt: null });
    expect(await get(mac)).toMatchObject({ machine, nextRunAt: before.nextRunAt });
    await pc.restart();
    expect((await get(pc)).nextRunAt).toBeNull();
    expect(await inspect(pc)).toMatchObject({
      local: false,
      targets: [{ machine: before.machine }],
    });
    await move(before.machine);
    expect(await get(pc)).toMatchObject({ machine: before.machine, nextRunAt: before.nextRunAt });
    expect((await get(mac)).nextRunAt).toBeNull();
    await mac.run(invoke("automations.update", { automationId, name: "Morning" }));
    await applied(pc, `automations/${automationId}`, { name: "Morning" });
    expect((await get(pc)).name).toBe("Morning");
    expect((await inspect(pc)).targets).toEqual([{ machine, name: "mac" }]);
    expect((await get(pc)).nextRunAt).toEqual(before.nextRunAt);
  },
);
const threadsOn = async (k: ScriptedKernel) =>
  (await k.run(invoke<{ threads: unknown[] }>("threads.list", {}))).threads.length;

it(
  "starts threads on the machine it names, rejoins one after a restart, and lets Auto choose again",
  SLOW,
  async () => {
    const { pc, mac, projectId } = await checkouts();
    const { automation } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", {
        ...review,
        projectId,
        runsOn: "mac",
      }),
    );
    const automationId = automation.id;
    const machine = automation.runsOn!;
    await applied(mac, `automations/${automationId}`, { runsOn: machine });
    const update = (change: object) => invoke("automations.update", { automationId, ...change });
    expect(await pc.run(why(update({ accessMode: "auto" })))).toContain("full-access");
    expect(await pc.run(why(update({ runsOn: "nowhere" })))).toContain("nowhere");

    const { run } = await pc.run(
      invoke<{ run: { id: string } }>("automations.run", { automationId }),
    );
    const started = await latest(pc, automationId, true);
    expect(started).toMatchObject({ id: run.id, machine, machineName: "mac", status: "running" });
    const threadId = started!.threadId;
    const { turn } = await mac.run(invoke<{ turn: number }>("scripted.next-turn", { threadId }));
    expect(
      await pc.run(why(invoke("automations.moveSchedule", { automationId, machine }))),
    ).toContain("in progress");
    await pc.restart();
    await mac.run(invoke("scripted.complete", { turn }));
    expect(await latest(pc, automationId)).toMatchObject({
      id: run.id,
      machine,
      status: "succeeded",
    });
    const { recentRuns } = await mac.run(
      invoke<{ recentRuns: unknown[] }>("threads.read", { threadId, limit: 4, runLimit: 10 }),
    );
    expect(recentRuns).toHaveLength(1);
    expect([await threadsOn(pc), await threadsOn(mac)]).toEqual([0, 1]);

    await pc.run(update({ runsOn: "auto" }));
    await pc.run(invoke("automations.run", { automationId }));
    const local = await pc.run(invoke<{ turn: number }>("scripted.next-turn", {}));
    await pc.run(invoke("scripted.complete", { turn: local.turn }));
    expect([await threadsOn(pc), await threadsOn(mac)]).toEqual([1, 1]);
  },
);

it(
  "only lets the computer that schedules an automation turn it into work for a bot",
  SLOW,
  async () => {
    const { pc, mac, projectId } = await checkouts();
    const { automation } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", { ...review, projectId }),
    );
    const automationId = automation.id;
    await applied(mac, `automations/${automationId}`);
    await pc.run(invoke("automations.run", { automationId }));
    const { turn } = await pc.run(invoke<{ turn: number }>("scripted.next-turn", {}));
    await pc.run(invoke("scripted.complete", { turn }));
    await latest(pc, automationId);

    const forItsBot = async (k: ScriptedKernel) => {
      const { bot } = await k.run(
        invoke<{ bot: { id: string } }>("bots.create", {
          name: "Radar",
          instructions: "Review builds.",
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      );
      const input = { bot: bot.id, text: "Review the build" };
      const action = { kind: "command", command: "bots.send", input };
      return invoke("automations.update", { automationId, action });
    };
    const both = async () => {
      const list = invoke<{ automations: Automation[] }>("automations.list", {});
      const { runs } = await pc.run(
        invoke<{ runs: unknown[] }>("automations.runs", { automationId }),
      );
      const [onPc, onMac] = await Promise.all([pc, mac].map((k) => k.run(list)));
      return { pc: onPc!.automations, mac: onMac!.automations, runs: runs.length };
    };
    /** The PC has what the Mac sent since it started. */
    const heard = async (model: string) => {
      await mac.restart();
      await set(mac, "bots.defaultModel", { ...scripted, model });
      await until(pc, arrived("settings/user/bots.defaultModel", { ...scripted, model }));
    };

    const refused = await mac.run(Effect.result(await forItsBot(mac)));
    await heard("first");
    expect(await both()).toMatchObject({
      pc: [{ id: automationId }],
      mac: [{ id: automationId }],
      runs: 1,
    });
    expect(refused).toMatchObject({
      failure: { message: expect.stringContaining("on the computer that schedules it") },
    });

    await pc.run(await forItsBot(pc));
    await heard("second");
    expect(await both()).toMatchObject({
      pc: [{ id: automationId, action: { command: "bots.send" } }],
      mac: [{ id: automationId, machine: automation.machine, nextRunAt: null }],
      runs: 1,
    });
    expect(await mac.run(why(invoke("automations.run", { automationId })))).toContain("schedules");
  },
);
