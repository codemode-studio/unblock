import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import {
  complete,
  fsearch,
  invoke,
  newThread,
  nextTurn,
  scripted,
  serve,
  SLOW,
  un,
} from "./handoff-kernels.ts";
import { connect } from "./http-mcp.ts";

const LIMITED = "limited access here, so it can't reach other machines";
const elsewhere = { machine: "bot-box", command: "machines.status", input: {} };
const level = "auto-accept-edits";
const thread = { modelSelection: scripted, accessMode: level };

/** Runs commands on fsearch as the person at a phone paired there at `access`. */
const phone = (access: string) =>
  Effect.gen(function* () {
    const { code } = yield* invoke<{ code: string }>("machines.pair", {
      kind: "client",
      level: access,
    });
    const key = yield* Identity.load(NodePath.join(fsearch.home, "phones", `${code}.key`));
    const { client } = yield* Remote.connect({
      url: fsearch.url,
      key,
      pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
      open: { _tag: "Redeem", code, name: "phone" },
    });
    const kernel = Context.get(client, KernelClient.KernelClient);
    return <A = unknown>(id: string, input: unknown = {}) =>
      Effect.map(kernel["command.invoke"]({ id, input }), (output) => output as A);
  });

type Mcp = { readonly url: string; readonly authorization: string } | undefined;
const agentOf = (mcp: Mcp) =>
  Effect.promise(() => connect(mcp?.url ?? "", mcp?.authorization ?? ""));

/** The thread of a task the agent of a turn delegates. */
const delegate = (mcp: Mcp) =>
  Effect.gen(function* () {
    const agent = yield* agentOf(mcp);
    const { text } = yield* Effect.promise(() =>
      agent.call("threads_delegate", { task: "Ask bot-box", modelSelection: scripted }),
    );
    return /"childThreadId":\s*"([^"]+)"/.exec(text)?.[1] ?? text;
  });

/** The thread's next turn: what its agent hears when it asks bot-box something, and then ends. */
const asks = (threadId: string, command = "machines_call", input: object = elsewhere) =>
  Effect.tap(turnAsks(threadId, command, input), () =>
    invoke("threads.wait", { threadId, timeoutSeconds: 60 }),
  );
const turnAsks = (threadId: string, command = "machines_call", input: object = elsewhere) =>
  Effect.gen(function* () {
    const { turn, text, mcp } = yield* nextTurn(threadId);
    const agent = yield* agentOf(mcp);
    const answer = yield* Effect.promise(() => agent.call(command, input));
    yield* complete(turn);
    return { text, heard: answer.text };
  });
const REACHED = expect.stringContaining("bot-box refused machines.status");
const says = (text: string) => expect.stringContaining(text);
const HELD = expect.stringContaining(LIMITED);

const seenBy = (options: Effect.Effect<{ options: ReadonlyArray<object> }, unknown>) =>
  Effect.map(options, ({ options: [first] }) => first);

/** What a run of the `asking` workflow heard from bot-box, by itself and through its agent. */
const askingRun = (project: string, by: typeof invoke, signalledBy = by) =>
  Effect.gen(function* () {
    const { runId } = yield* by<{ runId: string }>("workflows.start", {
      workflow: "asking",
      input: { project },
    });
    yield* signalledBy("workflows.signal", { runId, wait: "go", value: "now" });
    type Steps = ReadonlyArray<{
      name: string;
      result?: unknown;
      threadId?: string | null;
    }>;
    for (;;) {
      const { steps } = yield* invoke<{ steps: Steps }>("workflows.get", { runId });
      const threadId = JSON.stringify(steps).match(/thread:[\w-]+/)?.[0];
      if (threadId !== undefined) {
        const { heard: byAgent } = yield* asks(threadId);
        return { step: JSON.stringify(steps.find(({ name }) => name === "ask")), byAgent };
      }
      yield* Effect.sleep("50 millis");
    }
  });

describe("work a paired device below full access asked for", () => {
  it(
    "reaches no other machine from a thread, also after the kernel is killed before the run starts",
    SLOW,
    async () => {
      const { threadId } = await newThread(undefined, { accessMode: level });
      const before = await fsearch.run(
        Effect.gen(function* () {
          const limited = yield* phone(level);
          const full = yield* phone("full-access");
          const send = { threadId, text: "Ask bot-box" };
          const options = { threadId, machine: "bot-box" };
          yield* invoke("threads.send", send);
          const atTheDesk = yield* asks(threadId);
          yield* limited("threads.send", send);
          const asked = yield* asks(threadId);
          yield* limited("threads.send", send);
          const where = yield* asks(threadId, "threads_handoffOptions", options);
          yield* full("threads.send", send);
          const fromFull = yield* asks(threadId);
          return {
            heard: [atTheDesk, asked, where, fromFull].map(({ heard }) => heard),
            limited: yield* seenBy(limited("threads.handoffOptions", options)),
            full: yield* seenBy(full("threads.handoffOptions", options)),
          };
        }),
      );
      expect(before).toEqual({
        heard: [REACHED, HELD, HELD, REACHED],
        limited: expect.objectContaining({ usable: false, reason: HELD }),
        full: expect.not.objectContaining({ reason: HELD }),
      });

      await fsearch.run(
        Effect.gen(function* () {
          yield* invoke("threads.send", { threadId, text: "Take your time" });
          yield* nextTurn(threadId);
          const limited = yield* phone(level);
          yield* limited("threads.send", { threadId, text: "Queued there", mode: "queue" });
        }),
      );
      const { stdout } = await un(fsearch.home, ["status", "--json"]);
      process.kill((JSON.parse(stdout) as { pid: number }).pid, "SIGKILL");
      await serve(fsearch);
      const after = await fsearch.run(
        Effect.gen(function* () {
          const goesOn = yield* turnAsks(threadId);
          yield* invoke("threads.startQueued", { threadId });
          const queued = yield* turnAsks(threadId);
          return [goesOn.heard, queued.text, queued.heard];
        }),
      );
      expect(after).toEqual([REACHED, expect.stringContaining("Queued there"), HELD]);
    },
  );

  it("reaches no other machine once it steers a run or rewrites a message", SLOW, async () => {
    const { threadId } = await newThread(undefined, { accessMode: level });
    const heard = await fsearch.run(
      Effect.gen(function* () {
        const limited = yield* phone(level);
        yield* invoke("threads.send", { threadId, text: "Start" });
        const { turn, mcp } = yield* nextTurn(threadId);
        const agent = yield* agentOf(mcp);
        const ask = Effect.map(
          Effect.promise(() => agent.call("machines_call", elsewhere)),
          ({ text }) => text,
        );
        const before = yield* ask;
        yield* limited("threads.send", { threadId, text: "Ask bot-box", mode: "steer" });
        const steered = yield* ask;
        const queue = (by: typeof invoke, text: string) =>
          by<{ runId: string }>("threads.send", { threadId, text, mode: "queue" });
        const mine = yield* queue(invoke, "Mine");
        const theirs = yield* queue(limited, "Theirs");
        yield* limited("threads.editQueued", { threadId, runId: mine.runId, text: "Now theirs" });
        yield* invoke("threads.editQueued", { threadId, runId: theirs.runId, text: "Now mine" });
        yield* complete(turn);
        const first = yield* turnAsks(threadId);
        const second = yield* turnAsks(threadId);
        return [before, steered, first.text, first.heard, second.text, second.heard];
      }),
    );
    expect(heard).toEqual([REACHED, HELD, says("Now theirs"), HELD, says("Now mine"), REACHED]);
  });

  it("reaches no other machine through a task it spoke to or had delegated", SLOW, async () => {
    const { threadId } = await newThread(undefined, { accessMode: level });
    const heard = await fsearch.run(
      Effect.gen(function* () {
        const limited = yield* phone(level);
        const delegated = (by: typeof invoke) =>
          Effect.gen(function* () {
            yield* by("threads.send", { threadId, text: "Delegate it" });
            const { turn, mcp } = yield* nextTurn(threadId);
            const child = yield* delegate(mcp);
            yield* complete(turn);
            return child;
          });
        const own = yield* delegated(invoke);
        const untouched = [yield* turnAsks(own), yield* asks(threadId)];
        const spokenTo = yield* delegated(invoke);
        yield* limited("threads.send", { threadId: spokenTo, text: "Do this", mode: "queue" });
        const child = [yield* turnAsks(spokenTo), yield* turnAsks(spokenTo)];
        const woken = yield* asks(threadId);
        const theirs = yield* delegated(limited);
        yield* invoke("threads.send", { threadId, text: "Something else" });
        const between = yield* asks(threadId);
        yield* turnAsks(theirs);
        const wokenLater = yield* asks(threadId);
        const mine = yield* delegated(invoke);
        yield* limited("threads.send", { threadId, text: "Something else" });
        const phoneBetween = yield* asks(threadId);
        yield* turnAsks(mine);
        const wokenForDesk = yield* asks(threadId);
        const all = [
          ...untouched,
          ...child,
          woken,
          between,
          wokenLater,
          phoneBetween,
          wokenForDesk,
        ];
        return all.map((each) => each.heard);
      }),
    );
    expect(heard).toEqual([REACHED, REACHED, REACHED, HELD, HELD, REACHED, HELD, HELD, REACHED]);
  });

  it("reaches no other machine through a bot, and a task its thread delegates", SLOW, async () => {
    const heard = await fsearch.run(
      Effect.gen(function* () {
        const limited = yield* phone(level);
        const { bot } = yield* invoke<{ bot: { id: string } }>("bots.create", {
          name: "Ana",
          ...thread,
        });
        const say = { bot: bot.id, text: "Ask bot-box" };
        const { threadId } = yield* limited<{ threadId: string }>("bots.send", say);
        const asked = yield* asks(threadId);
        yield* invoke("bots.send", say);
        const atTheDesk = yield* asks(threadId);

        yield* limited("threads.send", { threadId, text: "Delegate it" });
        const parent = yield* nextTurn(threadId);
        const delegated = yield* asks(yield* delegate(parent.mcp));
        yield* complete(parent.turn);
        const woken = yield* asks(threadId);
        yield* limited("bots.consolidate", { bot: bot.id, force: true });
        const consolidated = yield* asks(threadId);
        return [asked, atTheDesk, delegated, woken, consolidated].map((each) => each.heard);
      }),
    );
    expect(heard).toEqual([HELD, REACHED, HELD, HELD, HELD]);
  });

  it("reaches no other machine through an automation it made, changed or ran", SLOW, async () => {
    const { threadId } = await newThread(undefined, { accessMode: level });
    const heard = await fsearch.run(
      Effect.gen(function* () {
        const limited = yield* phone(level);
        const { projection } = yield* invoke<{ projection: { thread: { projectId: string } } }>(
          "threads.get",
          { threadId },
        );
        const settings = {
          name: "Ask",
          prompt: "Ask bot-box",
          triggers: [{ kind: "manual" }],
          action: { kind: "thread" },
          projectId: projection.thread.projectId,
          ...thread,
        };
        type One = { automation: { id: string; askedFrom?: string } };
        const heardIn = new Map<string, string>();
        type Started = { run: { id: string } };
        type Run = { id: string; threadId: string | null; status: string };
        const ended = (automationId: string, wanted: (run: Run) => boolean) =>
          Effect.gen(function* () {
            let id: string | undefined;
            for (;;) {
              const { runs } = yield* invoke<{ runs: ReadonlyArray<Run> }>("automations.runs", {
                automationId,
              });
              const found = runs.find((run) => (id === undefined ? wanted(run) : run.id === id));
              if (found?.status === "succeeded") return heardIn.get(found.id);
              if (found?.threadId && !heardIn.has(found.id)) {
                id = found.id;
                heardIn.set(found.id, (yield* asks(found.threadId)).heard);
              }
              yield* Effect.sleep("50 millis");
            }
          });
        const ran = (automationId: string, by: typeof invoke = invoke) =>
          Effect.gen(function* () {
            const { run } = yield* by<Started>("automations.run", { automationId });
            return yield* ended(automationId, ({ id }) => id === run.id);
          });
        const made = (yield* limited<One>("automations.create", settings)).automation;
        const own = (yield* invoke<One>("automations.create", settings)).automation;
        const madeThere = yield* ran(made.id);
        const ranThere = yield* ran(own.id, limited);
        const ranHere = yield* ran(own.id);
        yield* limited("automations.update", { automationId: own.id, name: "Asks" });
        const renamedThere = yield* ran(own.id);
        yield* limited("automations.update", { automationId: own.id, prompt: "Ask it more" });
        const changedThere = yield* ran(own.id);
        yield* invoke("automations.update", { automationId: own.id, prompt: "Ask it" });
        const changedHere = yield* ran(own.id);
        const { id: onTopic } = (yield* invoke<One>("automations.create", {
          ...settings,
          triggers: [{ kind: "events.topic", topic: "ask.go" }],
        })).automation;
        const fired = (by: typeof limited) =>
          Effect.gen(function* () {
            yield* by("events.publish", { topic: "ask.go", payload: {} });
            return yield* ended(onTopic, ({ id }) => !heardIn.has(id));
          });
        const firedThere = yield* fired(limited);
        return {
          madeThere,
          ranThere,
          ranHere,
          renamedThere,
          changedThere,
          changedHere,
          firedThere,
        };
      }),
    );
    expect(heard).toEqual({
      madeThere: HELD,
      ranThere: HELD,
      ranHere: REACHED,
      renamedThere: REACHED,
      changedThere: HELD,
      changedHere: REACHED,
      firedThere: HELD,
    });
  });

  it("reaches no other machine through a workflow run it started", SLOW, async () => {
    const folder = NodePath.join(fsearch.home, "spaces", "default", "extensions", "asking");
    NodeFS.mkdirSync(NodePath.join(folder, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(folder, "src", "index.ts"),
      `import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
export default Extension.make({
  activate: Workflow.define("asking", { version: 1, accessMode: "${level}", payload: Schema.Struct({ project: Schema.String }), returns: Schema.String }, ({ project }) => Effect.gen(function* () {
    yield* Workflow.wait("go", { returns: Schema.String });
    const said = yield* Workflow.step("ask", { returns: Schema.String }, Workflow.call("machines.call", ${JSON.stringify(elsewhere)}).pipe(Effect.map((output) => JSON.stringify(output)), Effect.catch((error) => Effect.succeed(error.message))));
    yield* Workflow.agent("agent", { project, model: ${JSON.stringify(scripted)}, brief: "Ask bot-box", workspace: { type: "root" } });
    return said;
  })),
});`,
    );
    NodeFS.writeFileSync(
      NodePath.join(folder, "extension.json"),
      JSON.stringify({ name: "Asking", version: "1.0.0" }),
    );
    const project = NodePath.join(fsearch.home, "repos", "monodrive");
    const heard = await fsearch.run(
      Effect.gen(function* () {
        const limited = yield* phone(level);
        const defined = invoke<{ workflows: ReadonlyArray<{ name: string }> }>("workflows.list");
        while (!(yield* defined).workflows.some(({ name }) => name === "asking")) {
          yield* Effect.sleep("50 millis");
        }
        return {
          there: yield* askingRun(project, limited),
          signalledThere: yield* askingRun(project, invoke, limited),
          here: yield* askingRun(project, invoke),
        };
      }),
    );
    expect(heard).toEqual({
      there: { step: HELD, byAgent: HELD },
      signalledThere: { step: HELD, byAgent: HELD },
      here: { step: REACHED, byAgent: REACHED },
    });
  });
});
