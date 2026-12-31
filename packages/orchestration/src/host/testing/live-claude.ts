// Live smoke test: one real Claude Code turn, then one that needs an approval, through the orchestration runtime.
// Run with `node packages/orchestration/src/host/testing/live-claude.ts`; it is not part of `vp run check`.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  ClaudeSettings,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ClaudeAdapter from "../../orchestration/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../../orchestration/Orchestrator.ts";
import * as OrchestrationRuntime from "../OrchestrationRuntime.ts";
import { unservedMcp } from "./unserved-mcp.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../../.scratch/tmp/", import.meta.url));
const runDir = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "live-claude-"));
const stateDir = NodePath.join(runDir, "state");
const workDir = NodePath.join(runDir, "work");
NodeFS.mkdirSync(workDir, { recursive: true });

const environment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CLAUDE"))),
  GIT_CEILING_DIRECTORIES: runDir,
};

const threadId = ThreadId.make("thread:live-claude");
const modelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-haiku-5-5",
};

type Event = OrchestrationV2DomainEvent;

const brief = (event: Event) => {
  switch (event.type) {
    case "turn-item.updated":
      return event.payload.type === "assistant_message"
        ? `${event.type} assistant_message ${event.payload.status}: ${JSON.stringify(event.payload.text)}`
        : `${event.type} ${event.payload.type} ${event.payload.status}`;
    case "run.updated":
    case "run.created":
      return `${event.type} ${event.payload.id} ${event.payload.status}`;
    case "provider-turn.updated":
      return `${event.type} ${event.payload.status}${
        event.payload.tokenUsage === undefined ? "" : ` ${JSON.stringify(event.payload.tokenUsage)}`
      }`;
    case "runtime-request.updated":
      return `${event.type} ${JSON.stringify(event.payload)}`;
    default:
      return event.type;
  }
};

const TERMINAL_RUN = new Set(["completed", "failed", "interrupted", "cancelled"]);

const adapters = ClaudeAdapter.createClaudeAdapter(
  {
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    displayName: undefined,
    environment: [],
    enabled: true,
    config: Schema.decodeSync(ClaudeSettings)({
      launchArgs: "--setting-sources= --strict-mcp-config",
    }),
  },
  {},
).pipe(
  Effect.map((adapter) => [adapter]),
  Effect.provide(ClaudeAdapter.layerQueryRunner),
);

const environmentId = EnvironmentId.make("environment:live-claude");
const runtime = OrchestrationRuntime.layer({
  baseDir: stateDir,
  kernelHome: stateDir,
  cwd: workDir,
  environmentId,
  adapters,
  settings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
  mcp: unservedMcp(environmentId),
});

const program = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* Queue.unbounded<Event>();
  yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
    Stream.runForEach(({ event }) =>
      Effect.sync(() => console.log(`  ${brief(event)}`)).pipe(
        Effect.andThen(Queue.offer(events, event)),
      ),
    ),
    Effect.forkScoped,
  );
  const until = (predicate: (event: Event) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        if (predicate(event)) return event;
      }
    });
  const runEnded = until(
    (event) => event.type === "run.updated" && TERMINAL_RUN.has(event.payload.status),
  );
  const send = (id: string, text: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

  console.log(`state ${stateDir}\nwork  ${workDir}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("command:create"),
    threadId,
    projectId: ProjectId.make("project:live-claude"),
    title: "Live Claude",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: workDir,
    createdBy: "user",
    creationSource: "web",
  });

  console.log("\nstep 1: pong");
  yield* send("pong", "Reply with the single word: pong.");
  const first = yield* runEnded;

  console.log("\nstep 2: approval");
  yield* send(
    "hello",
    `Create a file named hello.txt containing exactly "hi" (no newline) in ${workDir}. Use the Write tool.`,
  );
  const request = yield* until(
    (event) => event.type === "runtime-request.updated" && event.payload.status === "pending",
  );
  if (request.type !== "runtime-request.updated") return yield* Effect.die("unreachable");
  console.log(`\napproving ${request.payload.id}`);
  yield* orchestrator.dispatch({
    type: "runtime-request.respond",
    commandId: CommandId.make("command:approve"),
    threadId,
    requestId: request.payload.id,
    decision: "accept",
  });
  const second = yield* runEnded;

  const hello = NodePath.join(workDir, "hello.txt");
  const contents = NodeFS.existsSync(hello) ? NodeFS.readFileSync(hello, "utf8") : undefined;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  console.log("\nresult");
  console.log(`  step 1 run ${first.type === "run.updated" ? first.payload.status : "?"}`);
  console.log(`  step 2 run ${second.type === "run.updated" ? second.payload.status : "?"}`);
  console.log(`  hello.txt ${contents === undefined ? "missing" : JSON.stringify(contents)}`);
  for (const turn of projection.providerTurns) {
    console.log(`  turn ${turn.ordinal} usage ${JSON.stringify(turn.tokenUsage)}`);
  }
  const passed =
    first.type === "run.updated" &&
    first.payload.status === "completed" &&
    second.type === "run.updated" &&
    second.payload.status === "completed" &&
    contents?.trim() === "hi";
  console.log(passed ? "PASS" : "FAIL");
  if (!passed) return yield* Effect.fail("The live run did not complete as expected.");
}).pipe(
  Effect.timeout("4 minutes"),
  Effect.scoped,
  Effect.provide(runtime),
  Effect.provide(NodeServices.layer),
  Effect.provideService(HostProcess.Environment, environment),
);

NodeRuntime.runMain(program);
