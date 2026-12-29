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
import { applied, set, SLOW, synced } from "./sync-kernels.ts";

const setup = async (accessMode = "full-access") => {
  const { pc, mac } = await synced();
  const { bot } = await pc.run(
    invoke<{ bot: { id: string } }>("bots.create", {
      name: "Radar",
      instructions: "Check the build",
      accessMode,
      modelSelection: scripted,
    }),
  );
  await applied(mac, `bots/${bot.id}`);
  const { automationId } = await pc.run(
    invoke<{ automationId: string }>("bots.addRoutine", {
      bot: bot.id,
      name: "Morning",
      prompt: "Review changes",
      triggers: [{ kind: "schedule", everyMinutes: 60 }],
    }),
  );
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
  return { pc, mac, automationId, get, inspect };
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
  "hands a routine over and back on a single link, preserving its due time across restarts",
  SLOW,
  async () => {
    const { pc, mac, automationId, get, inspect } = await setup();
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
    await mac.run(invoke("automations.update", { automationId, name: "Review" }));
    await applied(pc, `automations/${automationId}`, { name: "Review" });
    expect((await get(pc)).name).toBe("Review");
    expect((await inspect(pc)).targets).toEqual([{ machine, name: "mac" }]);
    expect((await get(pc)).nextRunAt).toEqual(before.nextRunAt);
  },
);
it(
  "Auto sends a full-access routine to one synced computer and records the worker on both",
  SLOW,
  async () => {
    const { pc, mac, automationId, get, inspect } = await setup();
    await set(pc, "threads.placement", { mac: "prefer" });
    const here = await inspect(pc);
    expect(here.targets).toHaveLength(1);
    const worker = here.targets[0]!.machine;
    await pc.run(invoke("automations.run", { automationId }));
    const executed = await latest(pc, automationId);
    expect(executed).toMatchObject({ status: "succeeded", machine: worker });
    expect((await get(mac)).lastRun).toMatchObject({
      id: executed!.id,
      status: "succeeded",
      machine: worker,
    });
    expect([await events(pc), await events(mac)]).toEqual([0, 1]);
  },
);

const threadsOn = async (k: ScriptedKernel) =>
  (await k.run(invoke<{ threads: unknown[] }>("threads.list", {}))).threads.length;

const events = async (k: ScriptedKernel) =>
  (await k.run(invoke<{ events: unknown[] }>("events.list", { pattern: "bot.message.sent" })))
    .events.length;

it("keeps a lower-access routine local even with a synced preferred worker", SLOW, async () => {
  const { pc, mac, automationId, inspect } = await setup("auto-accept-edits");
  await set(pc, "threads.placement", { mac: "prefer" });
  expect((await inspect(pc)).targets).toHaveLength(1);
  await pc.run(invoke("automations.run", { automationId }));
  expect(await latest(pc, automationId)).toMatchObject({ status: "succeeded" });
  expect([await events(pc), await events(mac)]).toEqual([1, 0]);
});

it(
  "starts threads on the machine it names, rejoins one after a restart, and lets Auto choose again",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const [project] = await Promise.all(
      [pc, mac].map(async (k) => {
        const folder = repository(NodePath.join(k.home, "monodrive"));
        gitIn(folder, "remote", "add", "origin", "https://github.com/example/monodrive.git");
        await set(k, "threads.linkFolders", [k.home]);
        return (await k.run(invoke<{ project: { id: string } }>("projects.add", { folder })))
          .project;
      }),
    );
    const { automation } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", {
        name: "Review",
        projectId: project!.id,
        triggers: [{ kind: "schedule", everyMinutes: 60 }],
        prompt: "Review the build",
        accessMode: "full-access",
        modelSelection: scripted,
        workspace: "folder",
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
