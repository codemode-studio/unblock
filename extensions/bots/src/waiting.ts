import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, localPerson } from "@unblock/contracts/caller";
import { CallFailed } from "@unblock/contracts/link";
import { MachineId } from "@unblock/contracts/machine";
import { uploadFile } from "@unblock/orchestration/host/attachment-uploads";
import {
  type Calls,
  Collection,
  Command,
  type Machine,
  Store,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Commands from "./commands.ts";
import { BotId } from "./model.ts";
import { notLinked, Whereabouts } from "./move-commands.ts";

const PERSON: Caller = { who: "person", level: "full-access" };
const UNSURE_FOR_MS = 14 * 24 * 60 * 60 * 1000;
const RETRY_MS = 1_000;
const RETRY_MOST_MS = 30_000;

const File = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Int,
});
const { attachments: Attachments, ...content } = Commands.Message;
const Message = Schema.Struct({
  id: Schema.String,
  /** The machine the bot lives on. */
  machine: MachineId,
  bot: BotId,
  messageId: Schema.String,
  ...content,
  at: Schema.Number,
  /** Why it waits for a person instead of its machine, and the bot's later messages with it. */
  held: Schema.optional(Schema.String),
});
/** One of `Message`'s files, and where it is kept here until the bot has it. */
const Waiting = Schema.Struct({
  ...Message.fields,
  files: Schema.Array(Schema.Struct({ ...File.fields, path: Schema.String })),
});
const Row = Schema.Struct({
  ...Message.fields,
  files: Schema.Array(Schema.Struct({ ...File.fields, sha256: Schema.String })),
  /** When it was first sent without an answer, so the bot may have it. */
  unsureSince: Schema.optional(Schema.Number),
});
type Row = typeof Row.Type;
const Rows = Collection.make("waiting", { schema: Row, key: "id" });

/** What bots.send answers; a machine on an older version leaves the optional ones out. */
const Sent = Schema.Struct({
  ...Commands.Sent.fields,
  messageId: Schema.optional(Schema.String),
  delivery: Schema.optional(Schema.String),
});
const Answer = Schema.Union([
  Schema.Struct({ state: Schema.Literal("sent"), ...Sent.fields }),
  Schema.Struct({ state: Schema.Literal("waiting") }),
]);
type Answer = typeof Answer.Type;
const WAITING: Answer = { state: "waiting" };

/** What came of sending a message once. */
type Outcome =
  | "away"
  | "unsure"
  | { readonly sent: typeof Sent.Type }
  | { readonly held: string }
  | { readonly moved: Pick<Row, "machine" | "bot"> };

const Enqueue = Command.make("bots.enqueue", {
  title: "Message a bot on a linked machine",
  description:
    "Keeps the message here until that machine takes it, in order and once. Repeat a messageId to send a held one again.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({
    machine: Schema.String.annotate({ description: "A linked machine's id or link name." }),
    ...content,
    attachments: Attachments,
    bot: BotId,
    messageId: Commands.MessageId,
  }),
  output: Answer,
});

const Cancel = Command.make("bots.cancelWaiting", {
  title: "Remove a waiting message to a bot",
  description: "Removes a message bots.enqueue keeps here. One on its way may still arrive.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ machine: MachineId, bot: BotId, messageId: Commands.MessageId }),
  output: Schema.Struct({ removed: Schema.Boolean }),
});

const Changes = SdkStream.make("bots.waiting", {
  title: "Messages waiting for bots on linked machines",
  description: "What bots.enqueue keeps here: a snapshot, then each change.",
  access: "admin",
  input: Schema.Struct({}),
  item: Collection.Change(Waiting),
});

const Finished = Schema.Struct({ attachment: File, path: Schema.String });
const decodeFinished = Schema.decodeUnknownEffect(Finished);
const decodeBegun = Schema.decodeUnknownEffect(
  Schema.Struct({ attachmentId: Schema.String, missing: Schema.Array(Schema.Int) }),
);
const decodeUploaded = Schema.decodeUnknownEffect(
  Schema.Struct({ attachment: Schema.Struct({ id: Schema.String }) }),
);
const decodeSent = Schema.decodeUnknownEffect(Sent);
const decodeWhereabouts = Schema.decodeUnknownEffect(Whereabouts.output);

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const person = (caller: Caller) =>
  localPerson(caller) && caller.thread === undefined
    ? Effect.void
    : refuse("Only a person at this machine leaves messages here for bots on other machines.");

const isAway = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "CallNotSent" &&
  (error.reason === "unreachable" || error.reason === "stopping" || error.reason === "busy");

const sha256Of = async (path: string) => {
  const hash = NodeCrypto.createHash("sha256");
  for await (const part of NodeFS.createReadStream(path)) hash.update(part);
  return hash.digest("hex");
};

const queueOf = ({ machine, bot }: Pick<Row, "machine" | "bot">) => `${machine}/${bot}`;

interface Options {
  readonly links: Pick<Machine.Links["Service"], "list" | "call">;
  readonly calls: Pick<Calls.Calls["Service"], "run">;
  readonly folder: string;
  readonly machine: string;
}

export const make = Effect.fnUntraced(function* (options: Options) {
  const { links, calls } = options;
  const rows = yield* Store.collection(Rows);
  const scope = yield* Effect.scope;
  const alone = (yield* Semaphore.make(1)).withPermit;
  const working = new Map<string, { isAway: boolean }>();
  const asking = new Map<string, Deferred.Deferred<Answer>>();

  const idOf = (message: Pick<Row, "machine" | "bot" | "messageId">) =>
    `${queueOf(message)}/${message.messageId}`;
  const folderOf = (id: string) =>
    NodePath.join(options.folder, NodeCrypto.createHash("sha256").update(id).digest("hex"));
  const inOrder = (queue: string) =>
    Effect.map(Effect.orDie(rows.query()), (all) =>
      all.filter((row) => queueOf(row) === queue).toSorted((a, b) => a.at - b.at),
    );
  /** The message a person means, which keeps its id here when its bot moves. */
  const rowOf = (message: Pick<Row, "machine" | "bot" | "messageId">) =>
    Effect.map(
      Effect.orDie(rows.query()),
      (all) =>
        all.find(
          (row) => queueOf(row) === queueOf(message) && row.messageId === message.messageId,
        ) ?? all.find((row) => row.id === idOf(message)),
    );
  const dropFiles = (id: string) =>
    Effect.promise(() => NodeFS.promises.rm(folderOf(id), { recursive: true, force: true }));
  const remove = (id: string) => Effect.andThen(Effect.orDie(rows.delete(id)), dropFiles(id));

  const answer = (id: string, said: Answer) =>
    Effect.suspend(() => {
      const ask = asking.get(id);
      asking.delete(id);
      return ask === undefined ? Effect.void : Deferred.succeed(ask, said);
    });

  /** Runs a command where the bot lives, which is here once it has moved here. */
  const callAt = (machine: string, command: string, input: unknown) =>
    machine === options.machine
      ? calls
          .run(command, input, { who: "bot", level: "full-access" })
          .pipe(
            Effect.mapError(({ message }) => new CallFailed({ machine, command, detail: message })),
          )
      : links.call(machine, { command, input, caller: PERSON });

  /** The message's files on the bot's machine, uploaded as the person attaches them there. */
  const upload = (row: Row) =>
    Effect.forEach(row.files, ({ sha256, ...attachment }, index) => {
      const ask = (command: string, input: unknown) => callAt(row.machine, command, input);
      return uploadFile(
        { attachment, sha256, path: NodePath.join(folderOf(row.id), String(index)) },
        {
          begin: (input) => Effect.flatMap(ask("threads.attachmentBegin", input), decodeBegun),
          chunk: (input) => ask("threads.attachmentChunk", input),
          finish: (input) => Effect.flatMap(ask("threads.attachmentFinish", input), decodeUploaded),
        },
      ).pipe(Effect.map((uploaded) => uploaded.attachment.id));
    }).pipe(
      // Nothing of the message went yet, so a lost answer leaves nothing open.
      Effect.catchTag("CallOutcomeUnknown", () => Effect.succeed("away" as const)),
    );

  /** What a refusal means: the bot is on the move, lives elsewhere by now, or doesn't take it. */
  const refused = (row: Row, why: string) =>
    callAt(row.machine, Whereabouts.id, { bot: row.bot }).pipe(
      Effect.flatMap(decodeWhereabouts),
      Effect.map((where): Outcome =>
        where.state === "moved"
          ? { moved: where }
          : where.state === "moving"
            ? "away"
            : { held: why },
      ),
      Effect.orElseSucceed(() => ({ held: why })),
    );

  /** Sends one message: what the bot answered, or why it stays here. */
  const attempt = Effect.fnUntraced(
    function* (row: Row) {
      const now = yield* Clock.currentTimeMillis;
      if (row.unsureSince !== undefined && now - row.unsureSince > UNSURE_FOR_MS) {
        return {
          held: "It may have arrived before the connection was lost. Send it again or remove it.",
        };
      }
      const attachments = yield* upload(row);
      if (attachments === "away") return attachments;
      const { text, mode, mentions, bot, messageId, machine } = row;
      const sent = yield* callAt(machine, "bots.send", {
        bot,
        text,
        messageId,
        ...(mode && { mode }),
        ...(mentions && { mentions }),
        ...(attachments.length > 0 && { attachments }),
      }).pipe(Effect.flatMap(decodeSent));
      return attachments.length > 0 && sent.messageId === undefined
        ? {
            held: "The text arrived without its files, because that machine runs an older Unblock. Update it, then send the files in a new message.",
          }
        : { sent };
    },
    (effect, row) =>
      effect.pipe(
        Effect.catch((error): Effect.Effect<Outcome> =>
          isAway(error)
            ? Effect.succeed("away")
            : error._tag === "CallOutcomeUnknown"
              ? Effect.succeed("unsure")
              : error._tag === "CallFailed" || error._tag === "CallRefused"
                ? refused(row, error.detail)
                : Effect.succeed({
                    held:
                      error._tag === "LinkNotFound"
                        ? "Its machine isn't linked here. Link it, then send this again."
                        : error.message,
                  }),
        ),
      ),
  );

  /** The next message to send, or nothing once this queue is empty or waits for a person. */
  const next = (queue: string) =>
    alone(
      Effect.gen(function* () {
        const all = yield* inOrder(queue);
        const [first] = all;
        if (first !== undefined && first.held === undefined) return first;
        working.delete(queue);
        for (const { id } of all) yield* answer(id, WAITING);
        return undefined;
      }),
    );
  const change = (id: string, to: (row: Row) => Row) =>
    alone(
      Effect.gen(function* () {
        const row = yield* Effect.orDie(rows.get(id));
        if (row._tag === "Some") yield* Effect.orDie(rows.put(to(row.value)));
      }),
    );

  const work = Effect.fnUntraced(function* (queue: string, state: { isAway: boolean }) {
    let pause = RETRY_MS;
    for (;;) {
      const row = yield* next(queue);
      if (row === undefined) return;
      const outcome = yield* attempt(row);
      if (typeof outcome === "object") {
        state.isAway = false;
        pause = RETRY_MS;
        if ("moved" in outcome) {
          const { machine, bot } = outcome.moved;
          yield* alone(
            Effect.gen(function* () {
              for (const each of yield* inOrder(queue)) {
                yield* Effect.orDie(rows.put({ ...each, machine, bot }));
              }
              yield* wake(queueOf({ machine, bot }));
            }),
          );
        } else if ("held" in outcome) {
          yield* change(row.id, (now) => ({ ...now, held: outcome.held }));
        } else {
          yield* remove(row.id);
          yield* answer(row.id, { state: "sent", ...outcome.sent });
        }
        continue;
      }
      if (outcome === "unsure" && row.unsureSince === undefined) {
        const unsureSince = yield* Clock.currentTimeMillis;
        yield* change(row.id, (now) => ({ ...now, unsureSince }));
      }
      yield* alone(
        Effect.gen(function* () {
          state.isAway = true;
          for (const { id } of yield* inOrder(queue)) yield* answer(id, WAITING);
        }),
      );
      yield* Effect.sleep(pause);
      pause = Math.min(pause * 2, RETRY_MOST_MS);
    }
  });
  /** Only within `alone`, which `next` also stops the work in, so no message is left behind. */
  const wake = (queue: string): Effect.Effect<{ isAway: boolean }> =>
    Effect.suspend(() => {
      const state = working.get(queue) ?? { isAway: false };
      if (working.has(queue)) return Effect.succeed(state);
      working.set(queue, state);
      return Effect.as(Effect.forkIn(work(queue, state), scope), state);
    });

  /** Copies finished uploads to the message's own folder: they are kept in memory and swept. */
  const keepFiles = Effect.fnUntraced(function* (
    id: string,
    attachmentIds: ReadonlyArray<string>,
    caller: Caller,
  ) {
    const as = { who: "bot", level: "full-access", for: caller } as const;
    if (attachmentIds.length === 0) return [];
    const folder = folderOf(id);
    yield* dropFiles(id);
    yield* Effect.promise(() => NodeFS.promises.mkdir(folder, { recursive: true, mode: 0o700 }));
    return yield* Effect.forEach(attachmentIds, (attachmentId, index) =>
      Effect.gen(function* () {
        const { attachment, path } = yield* calls
          .run("threads.attachmentFinish", { attachmentId }, as)
          .pipe(Effect.flatMap(decodeFinished));
        const kept = NodePath.join(folder, String(index));
        return yield* Effect.tryPromise({
          try: async () => {
            await NodeFS.promises.copyFile(path, kept);
            return { ...attachment, sha256: await sha256Of(kept) };
          },
          catch: () =>
            new Command.Failure({
              reason: `${attachment.name} could not be kept here. Attach it again.`,
            }),
        });
      }),
    ).pipe(
      Effect.mapError(explain),
      Effect.tapError(() => dropFiles(id)),
    );
  });

  const enqueue = (
    { machine: named, attachments = [], ...message }: typeof Enqueue.input.Type,
    caller: Caller,
  ) =>
    Effect.gen(function* () {
      const machine =
        named === options.machine
          ? MachineId.make(named)
          : (yield* links.list).find((each) => each.machine === named || each.name === named)
              ?.machine;
      if (machine === undefined) return yield* refuse(notLinked(named));
      const known = yield* rowOf({ machine, ...message });
      const queue = queueOf(known ?? { machine, bot: message.bot });
      const id = known?.id ?? idOf({ machine, ...message });
      if (known === undefined && message.text === "" && attachments.length === 0) {
        return yield* refuse("Write a message or attach a file.");
      }
      const files = known !== undefined ? [] : yield* keepFiles(id, attachments, caller);
      const { queued, answered } = yield* alone(
        Effect.gen(function* () {
          const all = yield* inOrder(queue);
          const before = all.find((row) => row.id === id);
          const {
            held: _held,
            unsureSince: _unsure,
            ...again
          } = before ?? {
            ...message,
            id,
            machine,
            files,
            at: Math.max(yield* Clock.currentTimeMillis, (all.at(-1)?.at ?? 0) + 1),
          };
          yield* Effect.orDie(rows.put(again));
          const ask = asking.get(id) ?? Deferred.makeUnsafe<Answer>();
          asking.set(id, ask);
          return { queued: yield* wake(queue), answered: ask };
        }),
      );
      if (attachments.length > 0) {
        yield* calls
          .run(
            "threads.attachmentDrop",
            { attachmentIds: attachments },
            { who: "bot", level: "full-access", for: caller },
          )
          .pipe(Effect.ignore);
      }
      return queued.isAway ? WAITING : yield* Deferred.await(answered);
    }).pipe(Effect.mapError(explain));

  const cancel = (message: typeof Cancel.input.Type) =>
    alone(
      Effect.gen(function* () {
        const row = yield* rowOf(message);
        if (row === undefined) return { removed: false };
        yield* remove(row.id);
        yield* answer(row.id, WAITING);
        yield* wake(queueOf(row));
        return { removed: true };
      }),
    );

  const shown = ({ files, unsureSince: _unsure, ...row }: Row): typeof Waiting.Type => ({
    ...row,
    files: files.map(({ sha256: _sha256, ...file }, index) => ({
      ...file,
      path: NodePath.join(folderOf(row.id), String(index)),
    })),
  });
  const waiting = yield* Effect.orDie(rows.query());
  const kept = new Set(waiting.map(({ id }) => NodePath.basename(folderOf(id))));
  yield* Effect.promise(async () => {
    const found = await NodeFS.promises.readdir(options.folder).catch(() => []);
    for (const name of found) {
      if (kept.has(name)) continue;
      await NodeFS.promises.rm(NodePath.join(options.folder, name), {
        recursive: true,
        force: true,
      });
    }
  });
  yield* alone(Effect.forEach(new Set(waiting.map(queueOf)), wake, { discard: true }));

  return {
    enqueue,
    cancel,
    changes: (after: number | undefined) =>
      rows.watch(after === undefined ? {} : { after }).pipe(
        Stream.map(({ sequence, item }) => ({
          sequence,
          item:
            item._tag === "Snapshot"
              ? { ...item, documents: item.documents.map(shown) }
              : item._tag === "Put"
                ? { ...item, document: shown(item.document) }
                : item,
        })),
      ),
  };
});

export const register = Effect.fnUntraced(function* (options: Options) {
  const waiting = yield* make(options);
  yield* Command.handle(Enqueue, (message, caller) =>
    Effect.andThen(person(caller), waiting.enqueue(message, caller)),
  );
  yield* Command.handle(Cancel, (message, caller) =>
    Effect.andThen(person(caller), waiting.cancel(message)),
  );
  yield* SdkStream.handle(Changes, (_input, { after, caller }) =>
    Stream.concat(Stream.fromEffectDrain(person(caller)), waiting.changes(after)),
  );
});
