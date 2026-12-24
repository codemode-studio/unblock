import { beforeAll, expect, it } from "vite-plus/test";

import { git, github } from "./source-control-kernel.ts";
import { check, templatesKernel, type TemplatesKernel } from "./templates-kernel.ts";

const SLOW = { timeout: 120_000 };

let kernel: TemplatesKernel;
beforeAll(async () => {
  kernel = await templatesKernel("crash");
}, 60_000);

it(
  "publishes a release once when the kernel dies after GitHub published it, and keeps its one tag",
  SLOW,
  async () => {
    const { path, bare, repository, first } = await kernel.project("vorea");
    repository.commitChecks.set(first, [check("test", "SUCCESS")]);
    const { workflow } = await kernel.add("ship-release", { project: path });
    const runId = await kernel.start(workflow);
    await kernel.say(await kernel.turn(runId), { notes: "- The first release" });
    await kernel.asked(runId, "publish");
    await kernel.crashAfter("POST /repos/donnes-personal/vorea/releases", () =>
      kernel.answer(runId, "publish", "Publish"),
    );
    await kernel.ended(runId, "completed");
    expect(repository.releases.map((each) => each.tagName)).toEqual(["v0.1.0"]);
    expect(git(bare, "rev-parse", "v0.1.0^0")).toBe(first);
  },
);

it("merges a stack once when the kernel dies after GitHub merged one of it", SLOW, async () => {
  const { path, pull } = await kernel.project("fsearch");
  const pulls = [pull("one"), pull("two", "one", "one")];
  const { workflow } = await kernel.add("land-stack", { project: path });
  const runId = await kernel.start(workflow);
  await kernel.asked(runId, "land");
  await kernel.crashAfter("mergePullRequest", () => kernel.answer(runId, "land", "Land them"));
  await kernel.ended(runId, "completed");
  expect(github.merges.map((each) => each.number)).toEqual(pulls.map((each) => each.number));
});
