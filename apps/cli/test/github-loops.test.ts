import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { FakePull, FakeRepository } from "./fake-github.ts";
import {
  checkout,
  git,
  github,
  invoke,
  refusal,
  startKernel,
  stopKernel,
} from "./source-control-kernel.ts";
import { until } from "./workflows-kernel.ts";

const SLOW = { timeout: 120_000 };
const LOGIN = "donnes-personal";
const MODEL = { instanceId: "scripted", model: "scripted-model" };

interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly runId: string;
  readonly cwd: string;
}

interface Run {
  readonly id: string;
  readonly status: string;
  readonly cause: string;
  readonly depth: number;
  readonly error: string | null;
}

const kernelOn = async (name: string) => {
  const repository = github.repository(LOGIN, name);
  repository.tips.set("main", {
    oid: "a".repeat(40),
    committedDate: new Date(Date.now() - 3_600_000).toISOString(),
  });
  let kernel = await startKernel(`loops-${name}`);
  const call = <A>(id: string, input: object, caller?: Parameters<typeof invoke>[2]) =>
    kernel.run(invoke(id, input, caller)) as Promise<A>;
  const folder = await checkout(kernel, LOGIN, name);
  const { project } = await call<{ project: { id: string } }>("projects.add", {
    folder,
    title: name,
  });

  /** Automates `kind`, returning once GitHub was read for it. */
  const automate = async (kind: string, more: object = {}, fields: object = {}) => {
    const from = kernel.log.length;
    const { automation } = await call<{ automation: { id: string } }>("automations.create", {
      name: kind,
      triggers: [{ kind: `github.${kind}`, repository: `${LOGIN}/${name}`, ...fields }],
      prompt: "Do your part.",
      projectId: project.id,
      modelSelection: MODEL,
      accessMode: "auto-accept-edits",
      ...more,
    });
    await kernel.logged(`Read ${LOGIN}/${name} for automations`, from);
    return automation.id;
  };
  const runs = async (automationId: string) =>
    (await call<{ runs: ReadonlyArray<Run> }>("automations.runs", { automationId })).runs
      .toReversed()
      .map(({ cause, status, depth }) => `${cause} ${status} ${depth}`);
  let turnAhead: Promise<Turn> | undefined;
  const nextTurn = () => {
    const next = turnAhead ?? call<Turn>("scripted.next-turn", {});
    turnAhead = undefined;
    return next;
  };
  /** Resolves once `automationId` left an event out, and fails when it starts a turn instead. */
  const leftOut = async (automationId: string, act: () => Promise<unknown>) => {
    const from = kernel.log.length;
    await act();
    const ahead = nextTurn();
    ahead.catch(() => undefined);
    turnAhead = ahead;
    await Promise.race([
      kernel.logged(`Left out an event of ${automationId}`, from),
      ahead.then(() => {
        throw new Error("The automation set itself off again.");
      }),
    ]);
  };
  /** Resolves once the kernel looked `times` over for what caused `cause` and still can't tell. */
  const lookedAgain = async (cause: string, times: number) => {
    for (let count = 0; count < times; count++) {
      const from = kernel.log.length;
      // oxlint-disable-next-line no-await-in-loop
      await kernel.logged(`Still looking for what caused ${cause}`, from);
    }
  };
  /** Runs a command as `turn`'s agent: `act` happens while it goes, and its output follows. */
  const tool = async (turn: Turn, itemId: string, act: () => Promise<string>) => {
    const item = { turn: turn.turn, itemId, command: "gh" };
    await call("scripted.tool", { ...item, completed: false });
    await call("scripted.tool", { ...item, output: await act(), completed: true });
  };
  return {
    repository,
    call,
    refused: (id: string, input: object, caller?: Parameters<typeof invoke>[2]) =>
      kernel.run(refusal(id, input, caller)),
    automate,
    runs,
    leftOut,
    lookedAgain,
    tool,
    project,
    folder,
    /** Adds a space extension whose entry is `source`. */
    install: async (id: string, source: string) => {
      const root = NodePath.join(kernel.home, "spaces", "default", "extensions", id);
      NodeFS.mkdirSync(NodePath.join(root, "src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, "src", "index.ts"), source);
      NodeFS.writeFileSync(
        NodePath.join(root, "extension.json"),
        JSON.stringify({ name: id, version: "0.1.0" }),
      );
      await kernel.run(until((all) => all.get(id)?.state === "active"));
    },
    reread: () => automate("releasePublished"),
    nextTurn,
    complete: ({ turn }: Turn) => call("scripted.complete", { turn }),
    restart: async () => {
      await stopKernel(kernel.home);
      kernel = await startKernel(`loops-${name}`, kernel.home);
    },
  };
};

/** A workflow whose one agent works in a worktree of its own. */
const workflowOf = (folder: string) => `
import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
export default Extension.make({
  activate: Workflow.define(
    "flow",
    { version: 1, accessMode: "auto-accept-edits", payload: Schema.Struct({}) },
    () =>
      Effect.asVoid(Workflow.agent("work", {
        brief: "Do your part.",
        project: ${JSON.stringify(folder)},
        model: ${JSON.stringify(MODEL)},
        workspace: { type: "worktree", baseRef: "main" },
      })),
  ),
});
`;

type World = Awaited<ReturnType<typeof kernelOn>>;

const issueUrl = (repository: FakeRepository, number: number) =>
  `https://github.com/${repository.owner}/${repository.name}/issues/${number}`;

const openIssue = ({ repository }: World, title: string, author = LOGIN) =>
  github.issue(repository, { title, author });

const commit = (folder: string, name: string) => {
  NodeFS.writeFileSync(NodePath.join(folder, `${name}.md`), name);
  git(folder, "add", ".");
  git(folder, "commit", "-m", name);
  return git(folder, "rev-parse", "HEAD");
};

const push = ({ repository }: World, oid: string) =>
  repository.tips.set("main", { oid, committedDate: new Date().toISOString() });

const checks = (pull: FakePull, conclusion: "SUCCESS" | "FAILURE") => {
  pull.checks = [{ name: "test", status: "COMPLETED", conclusion, job: 1 }];
};

/** The run of `turn` does `again`; the next one's does too, and then nothing starts. */
const stopsAfterOneMore = async (
  world: World,
  automationId: string,
  again: (turn: Turn, round: number) => Promise<void>,
) => {
  const first = await world.nextTurn();
  await again(first, 1);
  await world.complete(first);
  await world.reread();
  const second = await world.nextTurn();
  await world.leftOut(automationId, async () => {
    await again(second, 2);
    await world.complete(second);
    await world.reread();
  });
  const [one, two, ...rest] = await world.runs(automationId);
  expect(one).toMatch(/ (?:running|succeeded) 0$/);
  expect(two).toMatch(/ (?:running|succeeded) 1$/);
  expect(rest).toHaveLength(1);
  expect(rest[0]).toMatch(/ skipped 1$/);
};

describe("automations that set themselves off on GitHub", () => {
  it(
    "stop when their agent opens the issue, and never for one it only read, one of the person's or one of someone else's",
    SLOW,
    async () => {
      const world = await kernelOn("issues");
      const { repository } = world;
      const watched = await world.automate("issueOpened", { workspace: "folder" });
      openIssue(world, "Asked by the person");
      await world.reread();
      await stopsAfterOneMore(world, watched, (turn, round) =>
        world.tool(turn, `open-${round}`, async () =>
          issueUrl(repository, openIssue(world, `Opened by round ${round}`).number),
        ),
      );

      openIssue(world, "Asked for a long one");
      await world.reread();
      const long = await world.nextTurn();
      const later = github.issue(repository, {
        title: "Opened by a command well into its run",
        author: LOGIN,
        createdAt: new Date(Date.now() + 3_000).toISOString(),
      });
      const looking = world.lookedAgain(`#${later.number} opened`, 3);
      await world.tool(long, "long-running", async () => {
        await world.reread();
        await looking;
        return issueUrl(repository, later.number);
      });
      await world.complete(long);
      const after = await world.nextTurn();
      await world.complete(after);
      expect((await world.runs(watched)).at(-1)).toMatch(
        new RegExp(`^#${later.number} opened (?:running|succeeded) 1$`),
      );

      const by = openIssue(world, "Asked again");
      await world.reread();
      const reader = await world.nextTurn();
      await world.tool(reader, "read-first", async () => issueUrl(repository, by.number));
      const read = github.issue(repository, {
        title: "The person's, read by the agent after",
        author: LOGIN,
        createdAt: new Date(Date.now() - 4_000).toISOString(),
      });
      await world.tool(reader, "read", async () => issueUrl(repository, read.number));
      let during = 0;
      await world.tool(reader, "long", async () => {
        during = openIssue(world, "The person's, during a command").number;
        return `Nothing about ${issueUrl(repository, during)}0`;
      });
      const other = openIssue(world, "Someone else's", "donnes-work");
      await world.call("scripted.text", {
        turn: reader.turn,
        itemId: "mention",
        text: issueUrl(repository, other.number),
        completed: true,
      });
      await world.reread();
      await world.complete(reader);
      for (let count = 0; count < 3; count++) {
        // oxlint-disable-next-line no-await-in-loop
        await world.complete(await world.nextTurn());
      }
      const wanted = [by, read, { number: during }, other];
      expect((await world.runs(watched)).slice(5).toSorted()).toEqual(
        wanted.map(({ number }) =>
          expect.stringMatching(`^#${number} opened (succeeded|running) 0$`),
        ),
      );
    },
  );

  it("stop when their agent pushes the branch they watch", SLOW, async () => {
    const world = await kernelOn("pushes");
    const watched = await world.automate("pushed", {}, { branch: "main" });
    push(world, "b".repeat(40));
    await world.reread();
    await stopsAfterOneMore(world, watched, async (turn, round) => {
      push(world, commit(turn.cwd, `round-${round}`));
    });
    push(world, "c".repeat(40));
    await world.reread();
    await world.nextTurn();
    expect((await world.runs(watched)).at(-1)).toMatch(/^ccccccc pushed to main running 0$/);
  });

  it.each([
    {
      made: "issue",
      kind: "issueOpened",
      again: (world: World, turn: Turn, round: number) =>
        world.tool(turn, `open-${round}`, async () =>
          issueUrl(world.repository, openIssue(world, `Opened by round ${round}`).number),
        ),
    },
    {
      made: "pull request",
      kind: "pullRequestOpened",
      again: async ({ repository }: World, turn: Turn, round: number) => {
        github.pull(repository, {
          title: `Round ${round}`,
          head: `round-${round}`,
          author: LOGIN,
          headSha: commit(turn.cwd, `round-${round}`),
        });
      },
    },
    {
      made: "push",
      kind: "pushed",
      again: async (world: World, turn: Turn, round: number) => {
        push(world, commit(turn.cwd, `round-${round}`));
      },
    },
  ])(
    "stop when they start a workflow whose agent makes the $made",
    SLOW,
    async ({ kind, again }) => {
      const world = await kernelOn(`flows-${kind.toLowerCase()}`);
      await world.install("flow", workflowOf(world.folder));
      const watched = await world.automate(
        kind,
        { action: { kind: "command", command: "workflows.start", input: { workflow: "flow" } } },
        kind === "pushed" ? { branch: "main" } : {},
      );
      if (kind === "pushed") push(world, "b".repeat(40));
      else if (kind === "issueOpened") openIssue(world, "Asked by the person");
      else {
        github.pull(world.repository, {
          title: "The person's",
          head: "mine",
          author: LOGIN,
          headSha: "c".repeat(40),
        });
      }
      await world.reread();
      await stopsAfterOneMore(world, watched, (turn, round) => again(world, turn, round));
    },
  );

  it("stop when their agent's fix is what fails", SLOW, async () => {
    const world = await kernelOn("checks");
    const watched = await world.automate("checkFailed");
    const pull = github.pull(world.repository, { title: "Mine", head: "mine", author: LOGIN });
    checks(pull, "FAILURE");
    await world.reread();
    await stopsAfterOneMore(world, watched, async (turn, round) => {
      pull.headSha = commit(turn.cwd, `fix-${round}`);
      checks(pull, "SUCCESS");
      await world.reread();
      checks(pull, "FAILURE");
    });
  });

  it("stop between two that feed each other, by a pull request and an issue", SLOW, async () => {
    const world = await kernelOn("pairs");
    const { repository } = world;
    const onIssue = await world.automate("issueOpened");
    const onPull = await world.automate("pullRequestOpened");
    openIssue(world, "Asked by the person");
    await world.reread();
    const first = await world.nextTurn();
    const pull = github.pull(repository, {
      title: "From the first",
      head: "first",
      author: LOGIN,
      headSha: commit(first.cwd, "first"),
    });
    await world.reread();
    const second = await world.nextTurn();
    await world.leftOut(onIssue, async () => {
      await world.tool(second, "open", async () =>
        issueUrl(repository, openIssue(world, "From the second").number),
      );
      await world.complete(first);
      await world.reread();
    });
    expect(await world.runs(onPull)).toEqual([`#${pull.number} opened running 1`]);
    expect((await world.runs(onIssue)).at(-1)).toMatch(/ skipped 1$/);
  });

  it(
    "stop for a bot's routine and the thread it starts, and not for what the person asks the bot",
    SLOW,
    async () => {
      const world = await kernelOn("routines");
      const { repository } = world;
      const { bot } = await world.call<{ bot: { id: string } }>("bots.create", {
        name: "Radar",
        modelSelection: MODEL,
        accessMode: "auto-accept-edits",
      });
      const { automationId } = await world.call<{ automationId: string }>("bots.addRoutine", {
        bot: bot.id,
        name: "On issues",
        triggers: [{ kind: "github.issueOpened", repository: `${LOGIN}/routines` }],
        prompt: "Look at it.",
      });
      await world.reread();
      openIssue(world, "Asked by the person");
      await world.reread();
      const first = await world.nextTurn();
      await world.tool(first, "open", async () =>
        issueUrl(repository, openIssue(world, "Opened by the bot").number),
      );
      await world.complete(first);
      await world.reread();
      const second = await world.nextTurn();
      const agent = { who: "agent" as const, thread: second.threadId, level: "auto" as const };
      await world.call(
        "bots.startThread",
        { bot: bot.id, projectId: world.project.id, text: "Open the issue." },
        agent,
      );
      const coding = await world.nextTurn();
      expect(coding.threadId).not.toBe(second.threadId);
      await world.complete(second);
      await world.leftOut(automationId, async () => {
        await world.tool(coding, "open", async () =>
          issueUrl(repository, openIssue(world, "Opened by its thread").number),
        );
        await world.reread();
      });
      await world.complete(coding);

      await world.call("bots.send", { bot: bot.id, text: "Open one for me." });
      const asked = await world.nextTurn();
      expect(asked.threadId).toBe(first.threadId);
      await world.tool(asked, "open", async () =>
        issueUrl(repository, openIssue(world, "Asked of the bot").number),
      );
      await world.complete(asked);
      await world.reread();
      await world.nextTurn();
      expect((await world.runs(automationId)).map((run) => run.split(" ").at(-1))).toEqual([
        "0",
        "1",
        "1",
        "0",
      ]);
    },
  );

  it(
    "wait once the hour is full, across a restart, until the person lets them run more",
    SLOW,
    async () => {
      const world = await kernelOn("limits");
      const watched = await world.automate("issueOpened", {
        eventRunsPerHour: 1,
        workspace: "folder",
      });
      const get = async () =>
        (
          await world.call<{
            automation: { waiting?: { events: number; until: number } };
          }>("automations.get", { automationId: watched })
        ).automation;
      openIssue(world, "One");
      openIssue(world, "Two");
      openIssue(world, "Three", "donnes-work");
      await world.reread();
      await world.complete(await world.nextTurn());
      await world.restart();
      await world.reread();
      const { waiting } = await get();
      expect(waiting?.events).toBe(2);
      expect(waiting!.until).toBeGreaterThan(Date.now() + 3_500_000);

      await world.call("automations.run", { automationId: watched });
      await world.complete(await world.nextTurn());

      const agent = { who: "agent" as const, level: "auto" as const };
      const change = { automationId: watched, eventRunsPerHour: 11 };
      expect(await world.refused("automations.update", change, agent)).toContain(
        "Only a person lets events start more than 10 runs an hour.",
      );
      await world.call("automations.update", { ...change, eventRunsPerHour: 2 }, agent);
      await world.complete(await world.nextTurn());
      expect((await get()).waiting?.events).toBe(1);
      await world.call("automations.update", change);
      await world.complete(await world.nextTurn());
      expect((await get()).waiting).toBeUndefined();
    },
  );
});
