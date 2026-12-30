import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { CommandId, ThreadId, TurnItemId } from "@unblock/orchestration-contracts";
import {
  SECRET_REQUEST_UNSAVED_NOTE,
  secretRequestPageUrl,
} from "@unblock/orchestration-contracts/secretRequest";
import { canRedact } from "@unblock/orchestration/host/secret-values";
import * as ThreadManagement from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type Drive, linkedPerson, newId, refuse, threadOf } from "./commands.ts";

const WAIT_SECONDS = 300;
/** An agent that still needs a secret after this asks again. */
const KEPT_MS = 24 * 60 * 60 * 1000;

const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).annotate({
  description: "What to call it, like an environment variable: STRIPE_SECRET_KEY.",
});
const Value = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384));
const Status = Schema.Literals(["saved", "declined", "cancelled", "pending"]);

const RequestSecret = Command.make("threads.requestSecret", {
  title: "Ask the person for a secret",
  description: `Asks the person for one key, token or password in a private field; never ask for one in chat. Once they save it, file is where it is: use it only inside a command, as in "$(cat <file>)", and never print it. After ${WAIT_SECONDS} seconds without an answer status is pending: call again with requestId to keep waiting.`,
  access: "read",
  expose: ["agent"],
  listedToAgents: true,
  input: Schema.Struct({
    name: Name,
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({
      description: "What it is for, in a few words the person reads: To place a test order.",
    }),
    url: Schema.optional(
      Schema.String.check(Schema.isMaxLength(2_048)).annotate({
        description: "The page the person copies it from.",
      }),
    ),
    requestId: Schema.optional(TurnItemId),
  }),
  output: Schema.Struct({
    status: Status,
    requestId: TurnItemId,
    file: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
});

const AnswerSecret = Command.make("threads.answerSecret", {
  title: "Give an agent the secret it asked for",
  description:
    "Saves value for the thread that asked with threads.requestSecret, in a file only this user can read, or declines without one. Only a person can answer.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({
    threadId: ThreadId,
    requestId: TurnItemId,
    value: Schema.optional(Value),
  }),
  output: Schema.Struct({ status: Status }),
});

const KeepSecret = Command.make("threads.keepSecret", {
  title: "Keep a secret out of a message",
  description:
    "Puts value in a file only this user can read, for a message to name in its place. It is deleted a day later.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({ name: Name, value: Value }),
  output: Schema.Struct({ file: Schema.String }),
});

const TOO_SHORT =
  "This is too short to keep out of what the agent says. Use 8 characters or more, or at least 4 with a digit or symbol.";

const fileError = (error: unknown) =>
  new Command.Failure({
    reason: `The secret could not be saved: ${error instanceof Error ? error.message : String(error)}`,
  });

/** The secrets given to threads, each in a file of its own that only this user can read. */
const makeStore = (folder: string, hide: (value: string) => void) => {
  const root = NodePath.join(folder, "thread-secrets");
  const save = (id: string, name: string, value: string) =>
    Effect.andThen(
      canRedact(value) ? Effect.void : refuse(TOO_SHORT),
      Effect.tryPromise({
        try: async () => {
          const own = NodePath.join(root, NodeCrypto.createHash("sha256").update(id).digest("hex"));
          const file = NodePath.join(own, name);
          await NodeFS.mkdir(own, { recursive: true, mode: 0o700 });
          await NodeFS.chmod(root, 0o700);
          const partial = `${file}.partial`;
          await NodeFS.rm(partial, { force: true });
          await NodeFS.writeFile(partial, value, { mode: 0o600, flag: "wx" });
          await NodeFS.rename(partial, file);
          hide(value);
          return file;
        },
        catch: fileError,
      }),
    );
  const fileOf = (id: string, name: string) =>
    NodePath.join(root, NodeCrypto.createHash("sha256").update(id).digest("hex"), name);
  /** Deletes what is older than a day, and keeps the rest out of what agents say. */
  const sweep = Effect.tryPromise(async () => {
    const kept = await NodeFS.readdir(root).catch(() => []);
    for (const id of kept) {
      const own = NodePath.join(root, id);
      if (Date.now() - (await NodeFS.stat(own)).mtimeMs > KEPT_MS) {
        await NodeFS.rm(own, { recursive: true, force: true });
        continue;
      }
      for (const name of await NodeFS.readdir(own)) {
        const value = await NodeFS.readFile(NodePath.join(own, name), "utf8");
        if (canRedact(value)) hide(value);
      }
    }
  }).pipe(
    Effect.catch((error) => Effect.logWarning("Could not go through the secrets kept", error)),
  );
  return { save, fileOf, sweep };
};

const isPerson = (caller: Caller) =>
  linkedPerson(caller) || (caller.thread === undefined && (caller.who ?? "person") === "person");

const onlyPeople = (caller: Caller, doing: string) =>
  isPerson(caller) ? Effect.void : refuse(`Only the person using Unblock can ${doing}.`);

export const register = Effect.fnUntraced(function* (
  drive: Drive,
  options: { readonly folder: string; readonly hide: (value: string) => void },
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const store = makeStore(options.folder, options.hide);
  yield* store.sweep;
  yield* store.sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  const records = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError(drive.failure));
  const requestIn = (threadId: ThreadId, requestId: TurnItemId) =>
    Effect.flatMap(records(threadId), ({ runs, turnItems }) => {
      const item = turnItems.find(({ id }) => id === requestId);
      return item?.type === "secret_request" && item.runId !== null && item.nodeId !== null
        ? Effect.succeed({ item, run: runs.find(({ id }) => id === item.runId) })
        : refuse("This request for a secret no longer exists.");
    });

  yield* Command.handle(RequestSecret, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, undefined);
      const { url } = input;
      if (url !== undefined && secretRequestPageUrl(url) === null) {
        return yield* refuse("url must be a web page: https://…");
      }
      const start = yield* threads
        .getThreadEventSequence(threadId)
        .pipe(Effect.mapError(drive.failure));
      let { requestId } = input;
      if (requestId === undefined) {
        const run = ThreadManagement.latestActiveRun(yield* records(threadId));
        if (run === undefined || run.rootNodeId === null) {
          return yield* refuse("Ask for a secret while you work on something, not between turns.");
        }
        requestId = TurnItemId.make(newId("turn-item:secret"));
        yield* drive.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(newId("command")),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          turnItemId: requestId,
          label: input.name,
          reason: input.reason,
          ...(url === undefined ? {} : { url }),
          delivery: "file",
          secretStatus: "pending",
        });
      }
      const asked = requestId;
      const now = Effect.map(requestIn(threadId, asked), ({ item }) => item);
      const first = yield* now;
      const item =
        first.secretStatus === "pending"
          ? yield* threads
              .streamStoredEventsFrom({
                threadId,
                afterSequence: start,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.mapError(drive.failure),
                Stream.mapEffect(() => now),
                Stream.filter(({ secretStatus }) => secretStatus !== "pending"),
                Stream.runHead,
                Effect.timeoutOption(`${WAIT_SECONDS} seconds`),
                Effect.map((ended) => Option.getOrElse(Option.flatten(ended), () => first)),
              )
          : first;
      const status = item.secretStatus;
      if (status === "saved") {
        return { status, requestId: asked, file: store.fileOf(asked, item.label) };
      }
      return {
        status,
        requestId: asked,
        next:
          status === "pending"
            ? "The person has not answered. Call threads.requestSecret again with this requestId to keep waiting."
            : SECRET_REQUEST_UNSAVED_NOTE[status].replace("a new clientRequestId", "no requestId"),
      };
    }),
  );

  yield* Command.handle(AnswerSecret, ({ threadId, requestId, value }, caller) =>
    Effect.gen(function* () {
      yield* onlyPeople(caller, "answer a request for a secret");
      yield* drive.mayDrive(caller, threadId, "answering its requests");
      const { item, run } = yield* requestIn(threadId, requestId);
      if (item.secretStatus !== "pending") return { status: item.secretStatus };
      if (run === undefined || ThreadManagement.isTerminalRunStatus(run.status)) {
        return yield* refuse("The agent that asked has stopped, so it can’t use this secret.");
      }
      if (item.runId === null || item.nodeId === null) return { status: item.secretStatus };
      if (value !== undefined) yield* store.save(item.id, item.label, value);
      const secretStatus = value === undefined ? "declined" : "saved";
      yield* drive.dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(newId("command")),
        threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
        label: item.label,
        reason: item.reason,
        ...(item.url === undefined ? {} : { url: item.url }),
        delivery: "file",
        secretStatus,
      });
      return { status: (yield* requestIn(threadId, requestId)).item.secretStatus };
    }),
  );

  yield* Command.handle(KeepSecret, ({ name, value }, caller) =>
    Effect.gen(function* () {
      yield* onlyPeople(caller, "keep a secret");
      return { file: yield* store.save(newId("pasted"), name, value) };
    }),
  );
});
