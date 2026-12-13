import type { Caller } from "@unblock/contracts/caller";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import {
  Calls,
  Collection,
  Command,
  Extension,
  ExtensionPoint,
  Extensions,
  Setting,
  Store,
  Stream,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import * as Engine from "./engine.ts";
import { Item, Items, ListedItem, SourceStatus } from "./model.ts";
import * as Source from "./source.ts";

const PollInterval = Setting.make("inbox.pollInterval", {
  title: "Read the inbox in the background every (seconds)",
  description:
    "How often Unblock reads your code hosts for the inbox while nobody has it open; while it is open, every two minutes. 0 reads only while it is open or when asked.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 })),
  default: 300,
});

const MAX_IDS = 100;
const YEAR_MS = 365 * 24 * 60 * 60 * 1_000;
const human = ["palette", "cli"] as const;

const Ids = Schema.Array(Schema.String.check(Schema.isMaxLength(1_024))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_IDS),
);
const Marked = Schema.Struct({
  items: Schema.Array(ListedItem),
  missing: Schema.Array(Schema.String),
});

const List = Command.make("inbox.list", {
  title: "List the inbox",
  description:
    "Pull requests and issues on your code hosts that need you, newest change first, with when each source was last read and its error. Titles are written by other people.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    kind: Schema.optional(Source.Kind),
    reason: Schema.optional(Source.Reason),
    state: Schema.optional(Source.State),
    repository: Schema.optional(Schema.String.annotate({ description: "Such as donnes/unblock." })),
    project: Schema.optional(Schema.String),
    done: Schema.optional(Schema.Boolean.annotate({ description: "Include done ones." })),
    snoozed: Schema.optional(Schema.Boolean.annotate({ description: "Include snoozed ones." })),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({
    items: Schema.Array(ListedItem),
    next: Schema.NullOr(Schema.String),
    sources: Schema.Array(SourceStatus),
  }),
});

const Refresh = Command.make("inbox.refresh", {
  title: "Read the inbox now",
  description:
    "Reads every source now, unless a read began in the last ten seconds, and says where each stands.",
  access: "read",
  expose: human,
  acceptsAutomations: true,
  input: Schema.Struct({}),
  output: Schema.Struct({ read: Schema.Boolean, sources: Schema.Array(SourceStatus) }),
});

const MarkSeen = Command.make("inbox.markSeen", {
  title: "Mark inbox items seen",
  description: "Until they change upstream.",
  access: "write",
  expose: human,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const Snooze = Command.make("inbox.snooze", {
  title: "Snooze inbox items",
  description: "Hides them until a time within a year; they come back unseen.",
  access: "write",
  expose: human,
  acceptsAutomations: true,
  input: Schema.Struct({
    ids: Ids,
    until: Schema.String.annotate({ description: "An ISO time." }),
  }),
  output: Marked,
});

const MarkDone = Command.make("inbox.markDone", {
  title: "Mark inbox items done",
  description: "Hides them until they change upstream.",
  access: "write",
  expose: human,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const Reopen = Command.make("inbox.reopen", {
  title: "Bring inbox items back",
  description: "Undoes done and snoozed.",
  access: "write",
  expose: human,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const All = Stream.make("inbox.all", {
  title: "Inbox",
  description:
    "Every inbox item, done and snoozed ones too: a snapshot, then each change. Following it reads the sources every two minutes.",
  input: Schema.Struct({}),
  item: Collection.Change(Item),
  access: "read",
});

const refuse = (reason: string) => new Command.Failure({ reason });

const storeFailure = (error: Store.StoreError) => refuse(error.message);

const FOR_PEOPLE =
  "Following the inbox is for people and automations, not a thread's agent: read it with inbox_list.";

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(PollInterval);
    const settings = yield* Setting.Settings;
    const calls = yield* Calls.Calls;
    const { started } = yield* Extensions.Extensions;
    const context = yield* Effect.context<Extension.Services>();

    const projectsToRead = calls
      .run("projects.list", {}, { who: "automation", level: "read-only" })
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              projects: Schema.Array(
                Schema.Struct({ id: Schema.String, workspaceRoot: Schema.String }),
              ),
            }),
          ),
        ),
        Effect.map(({ projects }) =>
          projects.map((project) => ({ projectId: project.id, folder: project.workspaceRoot })),
        ),
        Effect.mapError((error) => error.message),
      );

    const engine = yield* Engine.make({
      sources: ExtensionPoint.contributions(Source.point).pipe(Effect.provideContext(context)),
      projects: projectsToRead,
      background: Setting.get(PollInterval).pipe(
        Effect.orElseSucceed(() => PollInterval.default),
        Effect.provideService(Setting.Settings, settings),
      ),
      backgroundChanges: EffectStream.unwrap(Setting.changes()).pipe(
        EffectStream.filter(
          ({ item }) => item._tag === "Changed" && item.setting.id === PollInterval.id,
        ),
        EffectStream.provideService(Setting.Settings, settings),
        EffectStream.orDie,
      ),
      started,
    });
    yield* engine.start;

    const workspaces = Effect.map(
      ExtensionPoint.contributions(Workspaces.point),
      ([offer]) => offer?.implementation,
    ).pipe(Effect.provideContext(context));

    /** The project a thread's agent may read the inbox of; undefined for everyone else. */
    const projectOf = (caller: Caller) =>
      Effect.gen(function* () {
        if (caller.thread === undefined) return undefined;
        const offer = yield* workspaces;
        const found = offer === undefined ? undefined : yield* offer.thread(caller.thread);
        if (found === undefined) {
          return yield* refuse(`There is no thread ${caller.thread} to read the inbox for.`);
        }
        return found.projectId;
      });

    yield* Command.handle(List, (input, caller) =>
      Effect.gen(function* () {
        const project = yield* projectOf(caller);
        if (project !== undefined && input.project !== undefined && input.project !== project) {
          return yield* refuse("A thread's agent reads only its own project's inbox.");
        }
        return yield* engine
          .list({ ...input, project: project ?? input.project, limit: input.limit ?? 50 })
          .pipe(Effect.mapError(storeFailure));
      }),
    );

    yield* Command.handle(Refresh, (_input, caller) =>
      engine
        .refresh((caller.who ?? "person") === "person")
        .pipe(Effect.mapError((error) => refuse(error.message))),
    );

    const marking = (ids: ReadonlyArray<string>, mark: Engine.Mark) =>
      engine.mark(ids, mark).pipe(Effect.mapError(storeFailure));

    yield* Command.handle(MarkSeen, ({ ids }) => marking(ids, { _tag: "seen" }));
    yield* Command.handle(MarkDone, ({ ids }) => marking(ids, { _tag: "done" }));
    yield* Command.handle(Reopen, ({ ids }) => marking(ids, { _tag: "reopen" }));
    yield* Command.handle(Snooze, ({ ids, until }) =>
      Effect.gen(function* () {
        const time = Date.parse(until);
        const now = yield* Clock.currentTimeMillis;
        if (!Number.isFinite(time) || time <= now || time > now + YEAR_MS) {
          return yield* refuse(
            "until must be an ISO time in the next year, such as 2026-12-14T09:00:00Z.",
          );
        }
        return yield* marking(ids, { _tag: "snooze", until: new Date(time).toISOString() });
      }),
    );

    yield* Stream.handle(All, (_input, { after, caller }) =>
      caller.thread !== undefined
        ? EffectStream.fail(refuse(FOR_PEOPLE))
        : engine.followed(
            EffectStream.unwrap(
              Effect.map(Store.collection(Items), (stored) =>
                stored.watch(after === undefined ? {} : { after }),
              ),
            ).pipe(EffectStream.mapError(storeFailure)),
          ),
    );
  }),
});
