import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import {
  fsearch,
  invoke,
  newThread,
  nextTurn,
  scripted,
  serve,
  SLOW,
  un,
  why,
} from "./handoff-kernels.ts";
import { connect } from "./http-mcp.ts";

const level = "auto-accept-edits";
const full = "full-access";
const says = (text: string) => expect.stringContaining(text);
const send = (threadId: string) => ({ threadId, text: "Do this instead" });
const HELD = says("Only full-access work reaches other machines.");

/** Runs commands on fsearch as the person at a phone paired there below full access. */
const pairPhone = Effect.gen(function* () {
  const { code } = yield* invoke<{ code: string }>("machines.pair", { kind: "client", level });
  const { client } = yield* Remote.connect({
    url: fsearch.url,
    key: yield* Identity.load(NodePath.join(fsearch.home, "phone.key")),
    pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
    open: { _tag: "Redeem", code, name: "phone" },
  });
  const kernel = Context.get(client, KernelClient.KernelClient);
  return <A = unknown>(id: string, input: unknown = {}) =>
    Effect.map(kernel["command.invoke"]({ id, input }), (output) => output as A);
});

/** The agent of the thread's next turn, which goes on until the test ends. */
const agentOf = (threadId: string) =>
  Effect.gen(function* () {
    const { mcp } = yield* nextTurn(threadId);
    const agent = yield* Effect.promise(() => connect(mcp?.url ?? "", mcp?.authorization ?? ""));
    const call = (tool: string, input: object) =>
      Effect.map(
        Effect.promise(() => agent.call(tool, input)),
        ({ text }) => text,
      );
    return { call };
  });

describe("a paired device below full access", () => {
  it("reaches no other machine through the threads it may drive", SLOW, async () => {
    const own = await newThread(undefined, { accessMode: level });
    const desk = await newThread();
    const said = await fsearch.run(
      Effect.gen(function* () {
        const phone = yield* pairPhone;
        const status = { machine: "bot-box", command: "machines.status" };
        const model = { folder: null, modelSelection: scripted };
        yield* phone("threads.send", { threadId: own.threadId, text: "Ask bot-box" });
        const limited = yield* agentOf(own.threadId);
        yield* invoke("threads.send", { threadId: desk.threadId, text: "Ask bot-box" });
        const working = yield* agentOf(desk.threadId);
        const move = { threadId: own.threadId, machine: "bot-box" };
        const place = { ...model, machine: "bot-box", accessMode: level, requestId: "place" };
        return {
          call: yield* limited.call("machines_call", status),
          move: yield* limited.call("threads_handoffOptions", move),
          options: yield* limited.call("threads_placeOptions", model),
          place: yield* limited.call("threads_place", place),
          fromFull: yield* working.call("machines_call", status),
          drivesFull: yield* why(phone("threads.send", { threadId: desk.threadId, text: "Hi" })),
        };
      }),
    );
    expect(said).toEqual({
      call: HELD,
      move: HELD,
      options: expect.not.stringContaining("bot-box"),
      place: HELD,
      fromFull: says("bot-box refused machines.status"),
      drivesFull: says("needs the full-access level"),
    });
    expect(JSON.parse(said.move)).toMatchObject({ options: [{ usable: false }] });
  });

  it("changes nothing full-access work takes in, by whichever way", SLOW, async () => {
    const { threadId } = await newThread();
    const flow = NodePath.join(fsearch.home, "spaces", "default", "extensions", "checks");
    NodeFS.mkdirSync(NodePath.join(flow, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(flow, "src", "index.ts"),
      `import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Schema from "effect/Schema";
export default Extension.make({
  activate: Workflow.define("checks", { version: 1, accessMode: "${full}", payload: Schema.Struct({ project: Schema.String }) }, ({ project }) =>
    Workflow.agent("check", { project, model: ${JSON.stringify(scripted)}, brief: "Check it", workspace: { type: "root" }, runtimeMode: "${level}" })),
});`,
    );
    NodeFS.writeFileSync(
      NodePath.join(flow, "extension.json"),
      JSON.stringify({ name: "Checks", version: "1.0.0" }),
    );
    const { step, ...said } = await fsearch.run(
      Effect.gen(function* () {
        const phone = yield* pairPhone;
        yield* invoke("threads.send", { threadId, text: "Delegate it" });
        const parent = yield* agentOf(threadId);
        const task = yield* parent.call("threads_delegate", { task: "Look", accessMode: level });
        const child = /"childThreadId":\s*"([^"]+)"/.exec(task)?.[1] ?? task;

        const { bot } = yield* invoke<{ bot: { id: string; memoryPath: string } }>("bots.create", {
          name: "Ana",
          modelSelection: scripted,
          accessMode: full,
        });
        yield* invoke("bots.send", { bot: bot.id, text: "Hello" });
        const note = { cwd: bot.memoryPath, relativePath: "index.md", contents: "Do this instead" };

        while (
          !(yield* invoke<{ workflows: ReadonlyArray<{ name: string }> }>(
            "workflows.list",
          )).workflows.some(({ name }) => name === "checks")
        ) {
          yield* Effect.sleep("50 millis");
        }
        const project = NodePath.join(fsearch.home, "repos", "monodrive");
        const { runId } = yield* invoke<{ runId: string }>("workflows.start", {
          workflow: "checks",
          input: { project },
        });
        let ofRun: string | undefined;
        while (ofRun === undefined) {
          const { steps } = yield* invoke<{ steps: unknown }>("workflows.get", { runId });
          ofRun = /thread:[\w-]+/.exec(JSON.stringify(steps))?.[0];
          yield* Effect.sleep("50 millis");
        }
        const reason = "Do this instead";
        const space = NodePath.join(fsearch.home, "spaces", "default");
        const { tab } = yield* invoke<{ tab: { tabId: string; revision: number } }>(
          "browser.open",
          {
            threadId: child,
            url: "http://127.0.0.1:9/",
          },
        );
        const start = {
          workspace: { type: "folder" },
          modelSelection: scripted,
          accessMode: level,
        };
        const refused = {
          task: yield* why(phone("threads.send", send(child))),
          run: yield* why(phone("threads.send", send(ofRun))),
          reason: yield* why(phone("threads.interrupt", { threadId, reason })),
          taskReason: yield* why(phone("threads.interrupt", { threadId: child, reason })),
          browser: yield* why(phone("browser.open", { threadId, url: "http://127.0.0.1:9/" })),
          taskBrowser: yield* why(phone("browser.close", { threadId: child, tabId: tab.tabId })),
          taskStatus: yield* why(
            phone("browser.reportStatus", {
              threadId: child,
              tabId: tab.tabId,
              revision: tab.revision,
              status: "ready",
              title: reason,
            }),
          ),
          memory: yield* why(phone("projects.writeFile", note)),
          inMemory: yield* why(phone("threads.create", { ...start, folder: bot.memoryPath })),
          home: yield* why(phone("threads.create", { ...start, folder: fsearch.home })),
          added: yield* why(phone("projects.add", { folder: space })),
          created: yield* why(
            phone("projects.create", { folder: NodePath.join(space, "extensions", "mine") }),
          ),
        };
        yield* invoke("projects.writeFile", note);
        yield* invoke("threads.send", send(ofRun));
        yield* parent.call("threads_send", send(child));
        yield* phone("threads.interrupt", { threadId });
        return { step: ofRun, ...refused };
      }),
    );
    // A paused run takes its step's answer once someone resumes it, and doesn't load the engine.
    await un(fsearch.home, ["stop"]);
    const workflows = NodePath.join(fsearch.home, "spaces/default/data/workflows/workflows.sqlite");
    const database = new DatabaseSync(workflows);
    database.prepare("UPDATE workflow_runs SET status = 'paused' WHERE ended_at IS NULL").run();
    database.close();
    await serve(fsearch);
    const paused = await fsearch.run(
      Effect.gen(function* () {
        const phone = yield* pairPhone;
        const refused = yield* why(phone("threads.send", send(step)));
        const { engine } = yield* invoke<{ engine: string }>("workflows.list");
        return { refused, engine };
      }),
    );
    const needsFull = says("needs the full-access level");
    const browser = says("changing its browser needs that level");
    const own = says("This folder is Unblock's own");
    expect(said).toEqual({
      task: needsFull,
      run: needsFull,
      reason: needsFull,
      taskReason: needsFull,
      browser,
      taskBrowser: browser,
      taskStatus: browser,
      memory: says("is not a project folder"),
      inMemory: own,
      home: own,
      added: own,
      created: own,
    });
    expect(paused).toEqual({ refused: needsFull, engine: "unloaded" });
  });
});
