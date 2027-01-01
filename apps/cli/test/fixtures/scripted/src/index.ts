import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ContextParts from "@unblock/extension-threads/context-parts";
import * as ThreadIssues from "@unblock/extension-threads/issues";
import * as Provider from "@unblock/extension-threads/provider";
import { CodexProviderCapabilities } from "@unblock/orchestration/orchestration/Adapters/CodexAdapterSupport";
import * as TextWriter from "@unblock/orchestration/host/text-writer";
import * as ScriptedProvider from "@unblock/orchestration/host/testing/scripted-provider";
import {
  IssueTrackerKind,
  NodeId,
  OrchestrationV2ProviderTurn,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import * as TextGenerationOperations from "@unblock/provider-core/server/textGenerationOperations";
import { Calls, Command, Extension, ExtensionPoint } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Scope from "effect/Scope";

const Turn = Schema.Struct({ turn: Schema.Number });

const Titled = { itemId: Schema.String, title: Schema.optionalKey(Schema.String) };
const ItemSpec = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("assistant"),
    itemId: Schema.String,
    text: Schema.String,
    completed: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("reasoning"),
    ...Titled,
    text: Schema.String,
    completed: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    ...Titled,
    command: Schema.String,
    output: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    ...Titled,
    toolName: Schema.String,
    viewedImagePath: Schema.optionalKey(Schema.String),
    input: Schema.Unknown,
    output: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("subagent"),
    ...Titled,
    prompt: Schema.String,
    result: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    ...Titled,
    fileName: Schema.String,
    additions: Schema.Int,
    deletions: Schema.Int,
    diff: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("compaction"),
    ...Titled,
    afterTokenCount: Schema.Int,
  }),
]);
type ItemSpec = typeof ItemSpec.Type;

const BackgroundTask = Schema.Struct({
  taskId: Schema.String,
  kind: Schema.Literal("command"),
  description: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
  itemId: Schema.optionalKey(TurnItemId),
  awaited: Schema.optionalKey(Schema.Literal(true)),
});

interface TurnOf {
  readonly threadId?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly workflowRunId?: string | undefined;
}
const forThread =
  ({ threadId, parentThreadId, workflowRunId }: TurnOf) =>
  (turn: ScriptedProvider.ScriptedTurn) =>
    (threadId === undefined || turn.input.threadId === threadId) &&
    (parentThreadId === undefined ||
      turn.input.appThread.lineage.parentThreadId === parentThreadId) &&
    (workflowRunId === undefined || turn.input.appThread.workflowRun?.runId === workflowRunId);

const command = <I, O>(
  name: string,
  input: Schema.Codec<I, unknown>,
  output: Schema.Codec<O, unknown>,
  acceptsAutomations = false,
) =>
  Command.make(`scripted.${name}`, {
    title: name,
    access: "read",
    expose: ["cli"],
    input,
    output,
    acceptsAutomations,
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    const id = ProviderInstanceId.make("scripted");
    const driver = ProviderDriverKind.make("scripted");
    let modeSwitchInSession = true;
    const capabilities = {
      ...CodexProviderCapabilities,
      get sessions() {
        return {
          ...CodexProviderCapabilities.sessions,
          supportsRuntimeModeSwitchInSession: modeSwitchInSession,
        };
      },
    };
    const sharedTurns = yield* Queue.unbounded<ScriptedProvider.ScriptedTurn>();
    const provider = yield* ScriptedProvider.make({
      instanceId: id,
      driver,
      capabilities,
      turns: sharedTurns,
    });
    const otherId = ProviderInstanceId.make("scripted-other");
    const other = yield* ScriptedProvider.make({
      instanceId: otherId,
      driver,
      capabilities,
      turns: sharedTurns,
    });
    const outer = yield* Effect.scope;
    let held = false;
    let parts: ReadonlyArray<ContextParts.Part> | undefined;
    const titles = yield* Queue.unbounded<{
      readonly prompt: string;
      readonly answer: Deferred.Deferred<string, TextGenerationError>;
    }>();
    const waiting = yield* SubscriptionRef.make(0);
    const writer = TextGenerationOperations.fromRunner("scripted", (request) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<string, TextGenerationError>();
        if (held) {
          yield* Queue.offer(titles, { prompt: request.prompt, answer });
          yield* SubscriptionRef.update(waiting, (count) => count + 1);
        } else yield* Deferred.succeed(answer, "Scripted title");
        const title = yield* Deferred.await(answer);
        return yield* Schema.decodeUnknownEffect(request.outputSchema)({
          title,
          subject: "Scripted commit",
          body: "Written by the scripted agent.",
          branch: "scripted/branch",
        }).pipe(Effect.orDie);
      }),
    );
    const usage = Provider.reportedUsageLimits();
    let offered: Scope.Closeable | undefined;
    const offer = (
      unavailable?: string,
      textGeneration = true,
      switchesModeInSession = true,
      unattended?: Provider.Unattended,
    ) =>
      Effect.gen(function* () {
        modeSwitchInSession = switchesModeInSession;
        if (offered !== undefined) yield* Scope.close(offered, Exit.void);
        offered = yield* Scope.fork(outer);
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor: {
            id,
            name: "Scripted agent",
            driver,
            capabilities,
            available: unavailable === undefined,
            ...(unavailable === undefined ? {} : { reason: unavailable }),
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            textGeneration,
            textFromCode: textGeneration,
            ...(unattended === undefined ? {} : { unattended }),
            auth: {
              status: "authenticated",
              label: "Scripted account",
              email: "scripted@example.invalid",
            },
          },
          implementation: {
            adapter: provider.adapter,
            usageLimits: usage.usageLimits,
            usageChanges: usage.usageChanges,
            context: ({ usedTokens }) =>
              parts === undefined
                ? Effect.undefined
                : usedTokens > 900_000
                  ? Effect.fail("The transcript is broken.")
                  : Effect.succeed(parts),
            textGeneration: Effect.succeed(
              TextWriter.withDefaultModel(writer, { instanceId: id, model: "scripted-model" }),
            ),
          },
        }).pipe(Scope.provide(offered));
      }).pipe(Effect.orDie);
    yield* offer();
    let otherOffered: Scope.Closeable | undefined;
    yield* Command.handle(
      command(
        "offer-other",
        Schema.Struct({ unavailable: Schema.optional(Schema.String) }),
        Schema.Struct({}),
      ),
      ({ unavailable }) =>
        Effect.gen(function* () {
          if (otherOffered !== undefined) yield* Scope.close(otherOffered, Exit.void);
          otherOffered = yield* Scope.fork(outer);
          yield* ExtensionPoint.contribute(Provider.point, {
            descriptor: {
              id: otherId,
              name: "Other scripted agent",
              driver,
              capabilities,
              available: unavailable === undefined,
              ...(unavailable === undefined ? {} : { reason: unavailable }),
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
              textGeneration: false,
              auth: { status: "authenticated", label: "Other scripted account" },
            },
            implementation: { adapter: other.adapter },
          }).pipe(Scope.provide(otherOffered));
          return {};
        }).pipe(Effect.orDie),
    );
    yield* Command.handle(
      command(
        "offer-again",
        Schema.Struct({
          unavailable: Schema.optional(Schema.String),
          textGeneration: Schema.optional(Schema.Boolean),
          switchesModeInSession: Schema.optional(Schema.Boolean),
          unattended: Schema.optional(Provider.Unattended),
        }),
        Schema.Struct({}),
      ),
      ({ unavailable, textGeneration, switchesModeInSession, unattended }) =>
        offer(unavailable, textGeneration, switchesModeInSession, unattended).pipe(Effect.as({})),
    );
    yield* ExtensionPoint.contribute(ThreadIssues.point, {
      descriptor: { title: "Scripted issues" },
      implementation: {
        name: ({ issue }) => {
          const key = /^SCR-(\d+)$/.exec(issue)?.[0];
          if (key === undefined) return Effect.succeed(null);
          if (key === "SCR-0") {
            return Effect.fail(new ThreadIssues.Unavailable({ reason: "SCR-0 was deleted." }));
          }
          return Effect.succeed({
            tracker: IssueTrackerKind.make("scripted"),
            host: "issues.scripted.invalid",
            scope: "unblock",
            key,
            url: `https://issues.scripted.invalid/unblock/${key}`,
            displayKey: key,
            title: `${key}: keep the sidebar row small when a thread is tied to many issues`,
          });
        },
      },
    });
    yield* Command.handle(
      command(
        "report-usage",
        Schema.Struct({ usedPercent: Schema.Number, complete: Schema.optional(Schema.Boolean) }),
        Schema.Struct({}),
      ),
      ({ usedPercent, complete }) =>
        usage
          .onUsageLimits({
            checkedAt: new Date(0).toISOString(),
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent }],
            ...(complete === undefined ? {} : { complete }),
          })
          .pipe(Effect.as({})),
    );
    yield* Command.handle(command("echo", Schema.Unknown, Schema.Unknown, true), Effect.succeed);
    const calls = yield* Calls.Calls;
    yield* Command.handle(
      command(
        "call",
        Schema.Struct({
          command: Schema.String,
          input: Schema.Unknown,
          who: Schema.Literals(["automation", "bot"]),
          level: Schema.Literals([
            "read-only",
            "approval-required",
            "auto-accept-edits",
            "auto",
            "full-access",
          ]),
        }),
        Schema.Unknown,
      ),
      ({ command: target, input, who, level }) =>
        calls
          .run(target, input, { who, level })
          .pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message }))),
    );
    yield* Command.handle(
      command("hold-titles", Schema.Struct({ held: Schema.Boolean }), Schema.Struct({})),
      (input) =>
        Effect.gen(function* () {
          held = input.held;
          if (!held) {
            for (const pending of yield* Queue.clear(titles)) {
              yield* Deferred.succeed(pending.answer, "Scripted title");
            }
            yield* SubscriptionRef.set(waiting, 0);
          }
          return {};
        }),
    );
    yield* Command.handle(
      command("held-writes", Schema.Struct({ count: Schema.Number }), Schema.Struct({})),
      ({ count }) =>
        SubscriptionRef.changes(waiting).pipe(
          Stream.filter((now) => now >= count),
          Stream.runHead,
          Effect.as({}),
        ),
    );
    yield* Command.handle(
      command(
        "answer-title",
        Schema.Struct({
          title: Schema.optional(Schema.String),
          failure: Schema.optional(Schema.String),
        }),
        Schema.Struct({ prompt: Schema.String }),
      ),
      ({ title, failure }) =>
        Effect.gen(function* () {
          const pending = yield* Queue.take(titles);
          yield* SubscriptionRef.update(waiting, (count) => count - 1);
          yield* failure === undefined
            ? Deferred.succeed(pending.answer, title ?? "Scripted title")
            : Deferred.fail(
                pending.answer,
                new TextGenerationError({ operation: "generateThreadTitle", detail: failure }),
              );
          return { prompt: pending.prompt };
        }),
    );

    const turns = new Map<number, ScriptedProvider.ScriptedTurn>();
    const turnOf = ({ turn }: { readonly turn: number }) => {
      const found = turns.get(turn);
      return found === undefined
        ? Effect.fail(new Command.Failure({ reason: `No turn ${turn}.` }))
        : Effect.succeed(found);
    };

    const waitingTurns: Array<ScriptedProvider.ScriptedTurn> = [];
    const taking = yield* Semaphore.make(1);
    const takeTurn = (which: TurnOf) =>
      taking.withPermit(
        Effect.gen(function* () {
          const ours = forThread(which);
          const kept = waitingTurns.findIndex(ours);
          if (kept >= 0) return waitingTurns.splice(kept, 1)[0]!;
          while (true) {
            const turn = yield* Queue.take(provider.turns);
            if (ours(turn)) return turn;
            waitingTurns.push(turn);
          }
        }),
      );

    yield* Command.handle(
      command(
        "next-turn",
        Schema.Struct({
          threadId: Schema.optional(Schema.String),
          parentThreadId: Schema.optional(Schema.String),
          workflowRunId: Schema.optional(Schema.String),
        }),
        Schema.Struct({
          turn: Schema.Number,
          threadId: Schema.String,
          runId: Schema.String,
          text: Schema.String,
          accessMode: Schema.String,
          instanceId: Schema.String,
          model: Schema.String,
          forkedFrom: Schema.NullOr(Schema.String),
          cwd: Schema.NullOr(Schema.String),
          extraRoots: Schema.Array(Schema.String),
          instructions: Schema.String,
          mcp: Schema.optional(
            Schema.Struct({
              url: Schema.String,
              authorization: Schema.String,
              readOnlyTools: Schema.Array(Schema.String),
            }),
          ),
          environment: Schema.Record(Schema.String, Schema.String),
          attachments: Schema.Array(
            Schema.Struct({
              type: Schema.String,
              name: Schema.String,
              mimeType: Schema.String,
              sizeBytes: Schema.Number,
              sha256: Schema.NullOr(Schema.String),
            }),
          ),
        }),
      ),
      (which) =>
        Effect.map(takeTurn(which), (turn) => {
          turns.set(turns.size + 1, turn);
          return {
            turn: turns.size,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            text: turn.input.message.text,
            accessMode: turn.input.runtimePolicy.runtimeMode,
            instanceId: turn.input.modelSelection.instanceId,
            model: turn.input.modelSelection.model,
            forkedFrom: turn.input.providerThread.forkedFrom?.providerThreadId ?? null,
            cwd: turn.cwd,
            extraRoots: turn.input.runtimePolicy.workspace?.extraRoots ?? [],
            instructions: turn.instructions,
            ...(turn.mcp === undefined
              ? {}
              : {
                  mcp: {
                    url: turn.mcp.endpoint,
                    authorization: turn.mcp.authorizationHeader,
                    readOnlyTools: turn.mcp.readOnlyTools ?? [],
                  },
                }),
            environment: { ...turn.mcp?.agentDeviceEnvironment },
            attachments: turn.input.message.attachments.map((attachment, index) => {
              const path = turn.attachmentPaths[index] ?? null;
              return {
                type: attachment.type,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                sha256:
                  path === null || !NodeFS.existsSync(path)
                    ? null
                    : NodeCrypto.createHash("sha256")
                        .update(NodeFS.readFileSync(path))
                        .digest("hex"),
              };
            }),
          };
        }),
    );
    yield* Command.handle(
      command(
        "text",
        Schema.Struct({
          ...Turn.fields,
          itemId: Schema.String,
          text: Schema.String,
          completed: Schema.Boolean,
        }),
        Schema.Struct({}),
      ),
      (input) =>
        Effect.flatMap(turnOf(input), (turn) => turn.assistantText(input)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "text-deltas",
        Schema.Struct({
          ...Turn.fields,
          itemId: Schema.String,
          count: Schema.Int,
          intervalMs: Schema.optionalKey(Schema.Int),
          paragraphChars: Schema.optionalKey(Schema.Int),
        }),
        Schema.Struct({}),
      ),
      ({ itemId, count, intervalMs, paragraphChars, ...input }) =>
        Effect.flatMap(turnOf(input), (turn) =>
          Effect.gen(function* () {
            let text = "";
            for (let paragraph = 1; paragraph <= count; paragraph++) {
              if (paragraph > 1 && intervalMs !== undefined) yield* Effect.sleep(intervalMs);
              const heading = `Paragraph ${paragraph}.`;
              text += `${heading.padEnd(paragraphChars ?? 0, " Text streams in.")}\n\n`;
              yield* turn.assistantText({ itemId, text, completed: false });
            }
            yield* turn.assistantText({ itemId, text, completed: true });
            return {};
          }),
        ),
    );
    const playItem = (turn: ScriptedProvider.ScriptedTurn, spec: ItemSpec) => {
      if (spec.kind === "assistant") return turn.assistantText(spec);
      const title = spec.title ?? null;
      const completed = spec.kind !== "reasoning" || spec.completed;
      const body = (): ScriptedProvider.ItemBody => {
        switch (spec.kind) {
          case "reasoning":
            return { type: "reasoning", text: spec.text, streaming: !spec.completed };
          case "command":
            return {
              type: "command_execution",
              input: spec.command,
              output: spec.output,
              exitCode: 0,
            };
          case "tool":
            return {
              type: "dynamic_tool",
              toolName: spec.toolName,
              ...(spec.viewedImagePath === undefined
                ? {}
                : { viewedImagePath: spec.viewedImagePath }),
              input: spec.input,
              output: spec.output,
            };
          case "subagent":
            return {
              type: "subagent",
              subagentId: NodeId.make(`subagent:${spec.itemId}`),
              origin: "app_owned",
              driver,
              providerInstanceId: id,
              childThreadId: null,
              prompt: spec.prompt,
              result: spec.result,
            };
          case "compaction":
            return { type: "compaction", driver, afterTokenCount: spec.afterTokenCount };
          case "file":
            return {
              type: "file_change",
              fileName: spec.fileName,
              additions: spec.additions,
              deletions: spec.deletions,
              diffStr: spec.diff,
            };
        }
      };
      return turn.item({ itemId: spec.itemId, title, completed, body: body() });
    };
    yield* Command.handle(
      command(
        "items",
        Schema.Struct({ ...Turn.fields, items: Schema.Array(ItemSpec) }),
        Schema.Struct({}),
      ),
      ({ items, ...input }) =>
        Effect.flatMap(turnOf(input), (turn) =>
          Effect.forEach(items, (spec) => playItem(turn, spec), { discard: true }),
        ).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "background",
        Schema.Struct({
          ...Turn.fields,
          tasks: Schema.Array(BackgroundTask),
        }),
        Schema.Struct({}),
      ),
      ({ tasks, ...input }) =>
        Effect.flatMap(turnOf(input), (turn) => turn.background(tasks)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "tool",
        Schema.Struct({
          ...Turn.fields,
          itemId: Schema.String,
          command: Schema.String,
          output: Schema.optionalKey(Schema.String),
          completed: Schema.Boolean,
        }),
        Schema.Struct({}),
      ),
      (input) => Effect.flatMap(turnOf(input), (turn) => turn.command(input)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "approval",
        Schema.Struct({
          ...Turn.fields,
          nativeId: Schema.String,
          question: Schema.optionalKey(Schema.String),
          prompt: Schema.optionalKey(Schema.String),
        }),
        Schema.Struct({ requestId: Schema.String }),
      ),
      (input) =>
        Effect.flatMap(turnOf(input), (turn) => turn.requestApproval(input.nativeId, input)).pipe(
          Effect.map((requestId) => ({ requestId })),
        ),
    );
    yield* Command.handle(
      command(
        "write",
        Schema.Struct({
          ...Turn.fields,
          path: Schema.String,
          content: Schema.NullOr(Schema.String),
        }),
        Schema.Struct({}),
      ),
      (input) =>
        Effect.flatMap(turnOf(input), (turn) => {
          const cwd = turn.cwd;
          const file = cwd === null ? undefined : NodePath.resolve(cwd, input.path);
          if (cwd === null || file === undefined || !file.startsWith(`${cwd}${NodePath.sep}`)) {
            return Effect.fail(
              new Command.Failure({ reason: `${input.path} is not inside the turn's folder.` }),
            );
          }
          return Effect.sync(() => {
            if (input.content === null) {
              NodeFS.rmSync(file, { force: true });
            } else {
              NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
              NodeFS.writeFileSync(file, input.content);
            }
            return {};
          });
        }),
    );
    yield* Command.handle(
      command(
        "tokens",
        Schema.Struct({
          ...Turn.fields,
          ...OrchestrationV2ProviderTurn.mapFields(Struct.pick(["tokenUsage", "turnTokenUsage"]))
            .fields,
        }),
        Schema.Struct({}),
      ),
      ({ turn, ...tokens }) =>
        Effect.flatMap(turnOf({ turn }), (found) => found.reportTokens(tokens)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "context",
        Schema.Struct({ parts: Schema.optional(Schema.Array(ContextParts.Part)) }),
        Schema.Struct({}),
      ),
      (input) =>
        Effect.sync(() => {
          parts = input.parts;
          return {};
        }),
    );
    yield* Command.handle(command("complete", Turn, Schema.Struct({})), (input) =>
      Effect.flatMap(turnOf(input), (turn) => turn.complete).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "next-steer",
        Schema.Struct({}),
        Schema.Struct({ runId: Schema.String, text: Schema.String }),
      ),
      () =>
        Effect.map(Queue.take(provider.steers), (steer) => ({
          runId: steer.runId,
          text: steer.message.text,
        })),
    );
    yield* Command.handle(
      command(
        "next-response",
        Schema.Struct({}),
        Schema.Struct({
          requestId: Schema.String,
          decision: Schema.optional(Schema.String),
          answers: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
      () =>
        Effect.map(Queue.take(provider.responses), (response) => ({
          requestId: response.requestId,
          ...(response.decision === undefined ? {} : { decision: response.decision }),
          ...(response.answers === undefined ? {} : { answers: response.answers }),
        })),
    );
  }),
});
