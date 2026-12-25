import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { beforeAll, expect, it } from "vite-plus/test";

import { IN_ORDER } from "./in-order.ts";
import { git } from "./source-control-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";
import { MODEL, templatesKernel, type TemplatesKernel } from "./templates-kernel.ts";

const SLOW = { timeout: 120_000, ...IN_ORDER };
const AGENT: Caller = { who: "agent", level: "auto", thread: "thread-a" };

interface Workflow {
  readonly name: string;
  readonly title: string;
  readonly project: string;
}

let kernel: TemplatesKernel;
beforeAll(async () => {
  kernel = await templatesKernel("adding");
}, 60_000);

const extensionsFolder = () => NodePath.join(kernel.home(), "spaces", "default", "extensions");
const workflows = async () =>
  (await kernel.call<{ workflows: ReadonlyArray<Workflow> }>("workflows.list", {})).workflows;
const automations = async () =>
  (
    await kernel.call<{ automations: ReadonlyArray<{ id: string; name: string }> }>(
      "automations.list",
      {},
    )
  ).automations;

/** Everything adding makes, so nothing left behind goes unseen. */
const everything = async () => ({
  workflows: (await workflows()).map((each) => each.name),
  automations: (await automations()).map((each) => each.id),
  folders: NodeFS.readdirSync(extensionsFolder()).toSorted(),
  aside: NodeFS.readdirSync(NodePath.dirname(extensionsFolder())).filter((each) =>
    each.startsWith(".add-"),
  ),
});

it(
  "adds the same template to two projects under names that tell them apart, and once however often it is sent",
  SLOW,
  async () => {
    const vorea = await kernel.project("vorea");
    const fsearch = await kernel.project("fsearch");
    const first = await kernel.add("fix-bug", { project: vorea.id, key: "one" });
    const again = await kernel.add("fix-bug", { project: vorea.id, key: "one" });
    expect(again).toEqual(first);
    const second = await kernel.add("fix-bug", { project: "FSEARCH" });
    expect((await workflows()).map(({ title, project }) => [title, project])).toEqual([
      ["Fix a reported bug", vorea.path],
      ["Fix a reported bug in fsearch", fsearch.path],
    ]);
    expect(second.workflow).not.toBe(first.workflow);
    expect((await automations()).map((each) => each.name).toSorted()).toEqual([
      "Fix a reported bug",
      "Fix a reported bug in fsearch",
    ]);
    expect(
      await kernel.refused("workflows.add", {
        template: "land-stack",
        project: vorea.path,
        title: "fix a reported bug",
      }),
    ).toContain("There is already a workflow called");
  },
);

it(
  "is one change that passes the check an agent's own code does, and undoing it takes its automation along",
  SLOW,
  async () => {
    await kernel.project("configs");
    const before = await everything();
    const added = await overMcp(
      kernel.home(),
      async (request) => {
        const reply = (await request("tools/call", {
          name: "workflows_add",
          arguments: { template: "fix-bug", project: "configs" },
        })) as { content: ReadonlyArray<{ text: string }> };
        return JSON.parse(reply.content[0]!.text) as { workflow: string; change: string };
      },
      "auto",
    );
    const { problems } = await kernel.call<{ problems: ReadonlyArray<unknown> }>(
      "extensions.check",
      { id: added.workflow },
    );
    expect(problems).toEqual([]);
    const { diff } = await kernel.call<{ diff: string }>("extensions.diff", {
      change: added.change,
    });
    expect(diff).toContain("+++ b/fix-bug-configs/settings.json");
    expect((await kernel.call<{ diff: string }>("extensions.diff", {})).diff).toBe("");

    const removed = kernel.log().length;
    await kernel.call("extensions.undo", { change: added.change });
    await kernel.logged("Took the automation of an undone workflow along", removed);
    await kernel.logged("Extension removed", removed);
    expect(await everything()).toEqual(before);
  },
);

it(
  "leaves nothing behind when it is refused halfway or asked of too low a level",
  SLOW,
  async () => {
    const { path } = await kernel.project("monodrive");
    const before = await everything();
    const refused = (input: object, caller?: Caller) =>
      kernel.refused(
        "workflows.add",
        { template: "ship-release", project: path, models: [MODEL], ...input },
        caller,
      );
    expect(await refused({}, { ...AGENT, level: "auto-accept-edits" })).toContain(
      "works at auto, which needs that level",
    );
    expect(await refused({ accessMode: "full-access" }, AGENT)).toContain("works at full-access");
    expect(await refused({ accessMode: "auto-accept-edits" })).toContain("needs the auto level");
    expect(await refused({ template: "second-opinion", models: [MODEL, MODEL] })).toContain(
      "two different models",
    );
    expect(await refused({ triggers: [{ kind: "nothing.here" }] })).toContain("nothing.here");
    const files = { "extension.json": "{}", "src/index.ts": "" };
    expect(await kernel.refused("extensions.add", { id: "mine", title: "Mine", files })).toContain(
      "Only an extension that ships with Unblock",
    );

    const lock = NodePath.join(extensionsFolder(), ".git", "index.lock");
    NodeFS.mkdirSync(NodePath.dirname(lock), { recursive: true });
    NodeFS.writeFileSync(lock, "");
    expect(await refused({ triggers: [{ kind: "manual" }] })).toMatch(/index\.lock/);
    NodeFS.rmSync(lock);
    expect(await everything()).toEqual(before);
  },
);

it("keeps a project's name and path as data, whatever characters they have", SLOW, async () => {
  const name = "a \"b\" `c` ${process.exit()} 'd'; e\\";
  const split = await kernel.project("split", {}, `${name}\nf`);
  const first = await kernel.add("ship-release", { project: split.id });
  expect(first.workflow).toBe("ship-release-a-b-c-process-exit-d-e-f");
  expect(await workflows()).toContainEqual(
    expect.objectContaining({ title: "Ship a release", project: split.path }),
  );

  const { path, id } = await kernel.project("odd", {}, name);
  const { workflow } = await kernel.add("ship-release", { project: id });
  expect(await workflows()).toContainEqual(
    expect.objectContaining({ title: `Ship a release in ${name}`, project: path }),
  );
  const [settings, code] = ["settings.json", "src/index.ts"].map((file) =>
    NodeFS.readFileSync(NodePath.join(extensionsFolder(), workflow, file), "utf8"),
  );
  expect(JSON.parse(settings!)).toMatchObject({ project: path });
  expect(code).not.toContain("process.exit");

  const runId = await kernel.start(workflow);
  const writing = await kernel.turn(runId);
  expect(writing.cwd).toBe(path);
  await kernel.say(writing, { notes: "- It works" });
  await kernel.asked(runId, "publish");
  await kernel.answer(runId, "publish", "Publish");
  await kernel.ended(runId, "completed");
  expect(git(path, "tag")).toBe("v0.1.0");
});

it.each(["automations.create", "extensions.add"])(
  "ends with one workflow and one automation when the kernel dies during %s and it is sent again",
  SLOW,
  async (during) => {
    const { path } = await kernel.project(`died-${during.split(".")[0]}`);
    const before = await everything();
    const from = kernel.log().length;
    const input = { project: path, key: during, triggers: [{ kind: "manual" }] };
    const sent = kernel.add("land-stack", input).catch(() => undefined);
    await kernel.logged(`command=${during} `, from);
    await kernel.crash();
    await sent;
    const added = await kernel.add("land-stack", input);
    const after = await everything();
    expect(after.workflows).toHaveLength(before.workflows.length + 1);
    expect(after.automations.filter((each) => !before.automations.includes(each))).toEqual([
      added.automationId,
    ]);
    expect(after.folders).toEqual([...before.folders, added.workflow].toSorted());
    expect((await kernel.call<{ diff: string }>("extensions.diff", {})).diff).toBe("");
  },
);
