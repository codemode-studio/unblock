import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import type { Automation } from "../../../extensions/automations/src/model.ts";
import type { Status } from "../../../extensions/sync/src/model.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  scripted,
  type ScriptedKernel,
} from "./scripted-kernel.ts";
import { applied, SLOW, status, synced, until } from "./sync-kernels.ts";

const addProject = async (kernel: ScriptedKernel, name: string) => {
  const folder = repository(NodePath.join(kernel.home, name));
  gitIn(folder, "remote", "add", "origin", "https://github.com/example/vorea.git");
  const { project } = await kernel.run(
    invoke<{ project: { id: string } }>("projects.add", { folder }),
  );
  return project.id;
};
const list = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ automations: Automation[] }>("automations.list", {}))).automations;

const definition = (projectId: string) => ({
  name: "Review changes",
  projectId,
  accessMode: "full-access",
  triggers: [
    { kind: "schedule", timeOfDay: "08:15", timezone: "Europe/Lisbon" },
    { kind: "thread-finished", projectId },
  ],
  prompt: "Review this week's changes",
  modelSelection: scripted,
});

const approve = (key: string, hash: string) =>
  invoke<Status>("sync.approve", { approvals: [{ key, hash }] });

it(
  "automatically binds edits in either direction to local checkouts without arming a second schedule",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const source = await addProject(pc, "vorea");
    const { automation } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", definition(source)),
    );
    const automationId = automation.id;
    const key = `automations/${automationId}`;
    const missing = await until(mac, (now) => now.held.some((item) => item.key === key));
    expect(missing.held.find((item) => item.key === key)?.reason).toContain(
      "github.com/example/vorea",
    );
    const target = await addProject(mac, "my-checkout");
    expect(source).not.toBe(target);
    await applied(mac, key);
    expect(await list(mac)).toMatchObject([
      { prompt: automation.prompt, projectId: target, nextRunAt: null },
    ]);
    mac.kill();
    await until(pc, (now) => now.machines[0]?.state === "away");
    const prompt = "Check release notes";
    await pc.run(invoke("automations.update", { automationId, prompt }));
    await mac.restart();
    await applied(mac, key, { prompt });
    expect(automation.nextRunAt).not.toBeNull();
    expect(await list(mac)).toMatchObject([
      {
        id: automationId,
        prompt,
        machine: automation.machine,
        enabled: true,
        projectId: target,
        lastRun: null,
        nextRunAt: null,
        nextRuns: {},
        triggers: [automation.triggers[0], { kind: "thread-finished", projectId: target }],
      },
    ]);
    await mac.run(invoke("automations.update", { automationId, accessMode: "approval-required" }));
    await applied(pc, key, { accessMode: "approval-required" });
    expect(await list(pc)).toMatchObject([
      {
        accessMode: "approval-required",
        projectId: source,
        machine: automation.machine,
        nextRunAt: automation.nextRunAt,
      },
    ]);
    await pc.run(invoke("automations.remove", { automationId }));
    const removed = (change: Status["changes"][number]) =>
      change.key === key && change.after === undefined;
    const deleted = await until(mac, ({ changes }) => changes.some(removed));
    expect(await list(mac)).toEqual([]);
    await pc.restart();
    await mac.run(invoke("sync.undo", { change: deleted.changes.find(removed)!.id }));
    const restored = await until(
      pc,
      ({ held, changes }) =>
        held.some((item) => item.key === key) ||
        changes.some((item) => item.key === key && item.undoable && item.after !== undefined),
    );
    expect(restored.held.filter((item) => item.key === key)).toEqual([]);
    expect(await list(pc)).toMatchObject([
      { id: automationId, machine: automation.machine, nextRunAt: expect.any(Number) },
    ]);
    expect(await list(mac)).toMatchObject([
      { id: automationId, machine: automation.machine, nextRunAt: null },
    ]);
  },
);

it("keeps fenced actions, credentials and local paths off the wire", SLOW, async () => {
  const { pc, mac } = await synced();
  const input = definition(await addProject(pc, "vorea"));
  await pc.run(
    invokeAs(
      { who: "agent", thread: "thread-parent", level: "full-access" },
      "automations.create",
      { ...input, name: "Fenced" },
    ),
  );
  await pc.run(
    invoke("automations.create", {
      ...input,
      name: "Secret",
      action: { kind: "command", command: "scripted.echo", input: { token: "local-only-secret" } },
    }),
  );
  await pc.run(
    invoke("automations.create", { ...input, name: "Path", prompt: `Review ${pc.home}/documents` }),
  );
  const { held } = await status(pc);
  expect(
    held
      .filter(({ key }) => key.startsWith("automations/"))
      .map(({ title }) => title)
      .toSorted(),
  ).toEqual(["Fenced", "Path", "Secret"]);
  const { automation } = await pc.run(
    invoke<{ automation: Automation }>("automations.create", input),
  );
  const key = `automations/${automation.id}`;
  const remote = await until(mac, (now) => now.held.some((item) => item.key === key));
  expect(
    remote.held.filter((item) => item.key.startsWith("automations/")).map((item) => item.key),
  ).toEqual([key]);
});

it(
  "waits for the workflow extension and binds the action automatically to the project here",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const [source, target] = await Promise.all([
      addProject(pc, "vorea"),
      addProject(mac, "checkout"),
    ]);
    const { workflow, automationId } = await pc.run(
      invoke<{ workflow: string; automationId: string }>("workflows.add", {
        template: "land-stack",
        project: source,
        title: "Land a stack",
        triggers: [{ kind: "manual" }],
      }),
    );
    const key = `automations/${automationId}`;
    const extension = `extensions/${workflow}`;
    const { held } = await until(
      mac,
      (now) =>
        now.held.some((row) => row.key === key) &&
        now.held.some((row) => row.key === extension && row.approval !== undefined),
    );
    expect(held.find((row) => row.key === key)?.approval).toBeUndefined();
    await mac.run(approve(extension, held.find((row) => row.key === extension)!.approval!.hash));
    await applied(mac, key);
    expect(await list(mac)).toMatchObject([
      {
        id: automationId,
        projectId: target,
        action: { command: "workflows.start", input: { workflow } },
      },
    ]);
  },
);

it(
  "holds ambiguous checkouts and flags a matching local job without merging it",
  SLOW,
  async () => {
    const { pc, mac } = await synced();
    const source = await addProject(pc, "vorea");
    const target = await addProject(mac, "my-checkout");
    const extra = await addProject(mac, "second-checkout");
    const name = "Existing review";
    const { automation: local } = await mac.run(
      invoke<{ automation: Automation }>("automations.create", { ...definition(target), name }),
    );
    const { automation: incoming } = await pc.run(
      invoke<{ automation: Automation }>("automations.create", definition(source)),
    );
    const key = `automations/${incoming.id}`;
    const ambiguous = await until(mac, ({ held }) => held.some((item) => item.key === key));
    expect(ambiguous.held.find((item) => item.key === key)).toMatchObject({
      reason: expect.stringContaining("Several checkouts"),
    });
    await mac.run(invoke("projects.remove", { projectId: extra }));
    const asks = await until(mac, ({ held }) =>
      held.some((item) => item.key === key && item.reason.includes(name)),
    );
    expect(asks.held.find((item) => item.key === key)?.approval).toBeUndefined();
    expect((await list(mac)).map((each) => each.id)).toEqual([local.id]);
    await mac.run(invoke("automations.update", { automationId: local.id, enabled: false }));
    await applied(mac, key);
    expect((await list(mac)).find((item) => item.id === incoming.id)).toMatchObject({
      nextRunAt: null,
    });
  },
);
