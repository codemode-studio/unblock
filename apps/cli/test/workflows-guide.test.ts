import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { gitIn, invoke, invokeAs, repository, scripted, why } from "./scripted-kernel.ts";
import {
  SLOW,
  home,
  log,
  ready,
  run,
  startKernel,
  stopKernel,
  until,
  untilRun,
  useWorkflowKernel,
} from "./workflows-kernel.ts";

interface Readable {
  readonly run: { readonly title: string; readonly status: string; readonly at?: string };
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly text: string | null;
    readonly result: unknown;
  }>;
  readonly questions: ReadonlyArray<object>;
}

const AGENT: Caller = { who: "agent", level: "auto", thread: "thread-a" };
/** Writing an extension takes full access, which a person gives the thread. */
const WRITER: Caller = { ...AGENT, level: "full-access" };

const read = (runId: string) => invoke<Readable>("workflows.get", { runId, readable: true });

/** The first count `workflows.waiting` sends that is `wanted`. */
const waiting = (wanted: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "workflows.waiting", input: {} }).pipe(
      Stream.map(({ item }) => (item as { readonly count: number }).count),
      Stream.filter((count) => count === wanted),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

useWorkflowKernel();

it(
  "gives an agent a guide whose workflow checks, asks, survives a restart, and finishes after a failed step is tried again",
  { timeout: 150_000 },
  async () => {
    const project = repository(NodePath.join(home, "vorea"));
    const remote = NodePath.join(home, "vorea.git");

    const runId = await run(
      Effect.gen(function* () {
        const { path, guide } = yield* invokeAs<{ path: string; guide: string }>(
          WRITER,
          "extensions.create",
          { id: "ship-release" },
        );
        const listed = yield* invokeAs<{ guide: string }>(AGENT, "workflows.list", {});
        expect(listed.guide).toBe(guide);
        const section = NodeFS.readFileSync(guide, "utf8").split("## 8. Write a workflow")[1] ?? "";
        const example = /```ts\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
        const written = example
          .replace("/home/ana/code/vorea", project)
          .replace(/const MODEL = .*/, `const MODEL = ${JSON.stringify(scripted)};`);
        NodeFS.writeFileSync(NodePath.join(path, "src", "index.ts"), written);
        const manifest = NodePath.join(path, "extension.json");
        NodeFS.writeFileSync(
          manifest,
          NodeFS.readFileSync(manifest, "utf8").replace(/"version": "[^"]*"/, '"version": "0.2.0"'),
        );
        yield* until((all) => all.get("ship-release")?.version === "0.2.0");
        const { problems } = yield* invokeAs<{ problems: ReadonlyArray<unknown> }>(
          WRITER,
          "extensions.check",
          { id: "ship-release" },
        );
        expect(problems).toEqual([]);
        yield* invokeAs(WRITER, "extensions.commit", { id: "ship-release" });

        const { workflows } = yield* invoke<{
          workflows: ReadonlyArray<{
            name: string;
            title: string;
            outline?: ReadonlyArray<object>;
          }>;
        }>("workflows.list", {});
        expect(workflows.find((each) => each.name === "ship-release")).toMatchObject({
          title: "Ship a release",
          outline: [
            { title: "Check that nothing is uncommitted" },
            { title: "Write the release notes" },
            { title: "Ask me to publish", stopsAt: "Not yet" },
            { title: "Tag and push" },
          ],
        });
        expect(workflows.find((each) => each.name === "asks-later")?.title).toBe("Asks later");

        yield* waiting(0);
        const started = yield* invokeAs<{ runId: string }>(AGENT, "workflows.start", {
          workflow: "ship-release",
          input: { tag: "v1.0.0" },
        });
        const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn", {
          workflowRunId: started.runId,
        });
        const working = yield* read(started.runId);
        expect(working.run).toMatchObject({
          title: "Release v1.0.0",
          at: "Writing the release notes",
        });
        yield* invoke("scripted.text", {
          turn,
          itemId: "notes",
          text: "- Checkout survives a locked phone",
          completed: true,
        });
        yield* invoke("scripted.complete", { turn });
        yield* waiting(1);
        return started.runId;
      }),
    );

    await stopKernel();
    await startKernel();

    const done = await run(
      Effect.gen(function* () {
        yield* ready;
        yield* waiting(1);
        const asked = yield* read(runId);
        expect(asked.run.at).toBe("Publish v1.0.0?");
        expect(asked.steps.map((step) => [step.title, step.text])).toEqual([
          ["Checked for uncommitted changes", "v1.0.0"],
          ["Wrote the release notes", "- Checkout survives a locked phone"],
          ["Ask me to publish", null],
        ]);
        expect(asked.questions).toMatchObject([
          {
            title: "Publish v1.0.0?",
            text: "- Checkout survives a locked phone",
            choices: [{ value: "Publish" }, { value: "Not yet" }],
          },
        ]);
        const answer = { runId, name: "publish", choice: "Publish" };
        expect(yield* why(invokeAs(AGENT, "workflows.answer", answer))).toContain(
          "not available to agents",
        );
        yield* invoke("workflows.answer", answer);
        yield* waiting(0);

        const paused = yield* untilRun(runId, (each) => each.status === "paused");
        expect(paused).toMatchObject({ at: expect.not.stringMatching(/^tag:/) });
        const failed = (yield* read(runId)).steps.at(-1);
        expect(failed).toMatchObject({
          title: "Tag and push",
          status: "failed",
          text: expect.stringContaining("origin"),
        });

        gitIn(home, "init", "-q", "--bare", remote);
        gitIn(project, "remote", "add", "origin", remote);
        yield* invoke("workflows.resume", { runId });
        yield* untilRun(runId, (each) => each.status === "completed");
        return yield* read(runId);
      }),
    );
    expect(done.steps.at(-1)).toMatchObject({ title: "Tagged and pushed", text: "v1.0.0" });
    expect(done.steps.map((step) => step.result)).toEqual([null, null, null, null]);
    expect(gitIn(remote, "tag")).toBe("v1.0.0");
  },
);

it("counts waiting questions without loading the engine", SLOW, async () => {
  await stopKernel();
  await startKernel();
  await run(ready);
  await run(waiting(0));
  expect(log.some((line) => line.includes("Loaded the workflow engine"))).toBe(false);
});
