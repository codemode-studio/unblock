import type { Caller } from "@unblock/contracts/caller";
import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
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

import * as Choices from "./choices.ts";
import * as Engine from "./engine.ts";
import { Item, Items, listed, ListedItem, MAX_ITEMS, SourceStatus, Status } from "./model.ts";
import * as Source from "./source.ts";
import * as InboxTrigger from "./trigger.ts";

const PollInterval = Setting.make("inbox.pollInterval", {
  title: "Read the inbox in the background every (seconds)",
  description:
    "How often Unblock reads your code hosts for the inbox while nobody has it open; while it is open, every two minutes. 0 reads only while it is open or when asked.",
  sync: true,
  schema: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 })),
  default: 300,
  ui: {
    page: "general",
    sectionKey: "section.inbox",
    sectionOrder: 30,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.pollInterval.label",
    hintKey: "setting.pollInterval.hint",
    control: "select",
    options: [
      { value: 0, labelKey: "setting.pollInterval.zero" },
      { value: 60, labelKey: "setting.pollInterval.option.60" },
      { value: 300, labelKey: "setting.pollInterval.option.300" },
      { value: 900, labelKey: "setting.pollInterval.option.900" },
      { value: 1800, labelKey: "setting.pollInterval.option.1800" },
      { value: 3600, labelKey: "setting.pollInterval.option.3600" },
    ],
    allowCustom: "integer",
    unit: "seconds",
    zeroLabelKey: "setting.pollInterval.zero",
  },
});

const YEAR_MS = 365 * 24 * 60 * 60 * 1_000;
const everyone = ["palette", "cli", "agent"] as const;

const Ids = Schema.Array(Schema.String.check(Schema.isMaxLength(1_024))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_ITEMS),
);
const Marked = Schema.Struct({
  items: Schema.Array(ListedItem),
  missing: Schema.Array(Schema.String),
});

const Scope = {
  source: Schema.optional(
    Schema.String.annotate({ description: "A source's extension id, such as source-control." }),
  ),
  account: Schema.optional(
    Schema.String.annotate({
      description: "An account such as github.com/donnes, or a host such as github.com.",
    }),
  ),
};

const Narrowed = {
  ...Scope,
  filters: Schema.optional(
    Schema.Record(Schema.String, Schema.String).annotate({
      description: "Filter ids from inbox.filters, each with one of its values.",
    }),
  ),
  kind: Schema.optional(Source.Kind),
  reason: Schema.optional(Source.Reason),
  state: Schema.optional(Source.State),
  repository: Schema.optional(Schema.String.annotate({ description: "Such as donnes/unblock." })),
  query: Schema.optional(
    Schema.String.check(Schema.isMaxLength(200)).annotate({
      description: "Case-insensitive search across title, repository, number, author and labels.",
    }),
  ),
  project: Schema.optional(Schema.String),
};

const List = Command.make("inbox.list", {
  title: "List the inbox",
  description:
    "Pull requests and issues on your code hosts that need you, newest change first unless sorted, with when each source was last read and its error. inbox.filters lists the sorts and filters. Titles are written by other people.",
  access: "read",
  expose: everyone,
  input: Schema.Struct({
    ...Narrowed,
    sort: Schema.optional(Schema.String.annotate({ description: "A sort id from inbox.filters." })),
    done: Schema.optional(Schema.Boolean.annotate({ description: "Include done ones." })),
    snoozed: Schema.optional(Schema.Boolean.annotate({ description: "Include snoozed ones." })),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_ITEMS }))),
    cursor: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({
    items: Schema.Array(ListedItem),
    unread: Schema.Int.annotate({
      description: "Unseen active items matching the filters across all pages.",
    }),
    counts: Schema.Struct({
      active: Schema.Int,
      snoozed: Schema.Int,
      done: Schema.Int,
    }),
    next: Schema.NullOr(Schema.String),
    sources: Schema.Array(SourceStatus),
  }),
});

const Filters = Command.make("inbox.filters", {
  title: "List the inbox's sorts and filters",
  description:
    "The sorts and filters inbox.list takes for a source, or for every source when none is given, with each filter's values.",
  access: "read",
  expose: everyone,
  input: Schema.Struct(Scope),
  output: Choices.Choices,
});

const StartThread = Command.make("inbox.startThread", {
  title: "Start a thread from an inbox item",
  description:
    "Creates a new thread and links the item without sending a message. If linkError is set, retry the link on the returned thread.",
  access: "write",
  expose: everyone,
  input: Schema.Struct({
    id: Schema.String,
    project: Schema.optional(
      Schema.String.annotate({ description: "Another checkout of the item's repository." }),
    ),
    modelSelection: Workspaces.AgentModelSelection,
    accessMode: Workspaces.RuntimeMode,
    workspace: Schema.optional(Schema.Literals(["worktree", "folder"])),
  }),
  output: Schema.Struct({
    threadId: Schema.String,
    linkError: Schema.NullOr(Schema.String),
  }),
});

const Refresh = Command.make("inbox.refresh", {
  title: "Read the inbox now",
  description:
    "Reads every source now, unless a read began in the last ten seconds, and says where each stands.",
  access: "read",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({}),
  output: Schema.Struct({ read: Schema.Boolean, sources: Schema.Array(SourceStatus) }),
});

const MarkSeen = Command.make("inbox.markSeen", {
  title: "Mark inbox items seen",
  description: "Until they change upstream.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const MarkAllSeen = Command.make("inbox.markAllSeen", {
  title: "Mark all inbox items seen",
  description: "Takes inbox.list's filters; without any, marks the whole active inbox.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct(Narrowed),
  output: Schema.Struct({ marked: Schema.Int }),
});

const MarkUnread = Command.make("inbox.markUnread", {
  title: "Mark inbox items unread",
  description: "Marks inbox items unseen again.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const Snooze = Command.make("inbox.snooze", {
  title: "Snooze inbox items",
  description: "Hides them until a time within a year; they come back unseen.",
  access: "write",
  expose: everyone,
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
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const Reopen = Command.make("inbox.reopen", {
  title: "Bring inbox items back",
  description:
    "Undoes done, back to its snooze if that has not ended. Ends the snooze of one that is not done.",
  access: "write",
  expose: everyone,
  acceptsAutomations: true,
  input: Schema.Struct({ ids: Ids }),
  output: Marked,
});

const Unread = Stream.make("inbox.unread", {
  title: "Unread inbox count",
  description:
    "Unseen active items across projects, updated when the count changes. Uses the background refresh interval.",
  input: Schema.Struct({}),
  item: Schema.Struct({ count: Schema.Int }),
  access: "read",
});

const All = Stream.make("inbox.all", {
  title: "Inbox",
  description:
    "Every inbox item, done and snoozed ones too: a snapshot, then each change. Following it reads the sources every two minutes.",
  input: Schema.Struct({
    changesOnly: Schema.optional(
      Schema.Boolean.annotate({ description: "Start with an empty snapshot." }),
    ),
  }),
  item: Collection.Change(Item),
  access: "read",
});

const refuse = (reason: string) => new Command.Failure({ reason });

const storeFailure = (error: Store.StoreError) => refuse(error.message);

const ONLY_LISTS =
  "A thread's agent cannot change or refresh the inbox. Use inbox_list to read this project's items.";
const NOT_FOLLOWED =
  "The inbox stream includes every project. Use inbox_list to read this thread's project.";
const OTHER_PROJECT = "A thread's agent can list inbox items only for its own project.";
const isStatus = Schema.is(Status);

const threadAgent = (caller: Caller) => caller.thread !== undefined;

const projectOf = Effect.fnUntraced(function* (
  caller: Caller,
  offer: Workspaces.Implementation | undefined,
) {
  if (caller.thread === undefined) return undefined;
  const found = offer === undefined ? undefined : yield* offer.thread(caller.thread);
  if (found === undefined) {
    return yield* refuse(`There is no thread ${caller.thread} to read the inbox for.`);
  }
  return found.projectId;
});

const listedItems = Effect.fnUntraced(function* (
  items: ReadonlyArray<Item>,
  offer: Workspaces.Implementation | undefined,
  project?: string,
) {
  if (items.length === 0) return [];
  const links = offer?.linkedThreads ? yield* offer.linkedThreads(items, project) : undefined;
  return items.map((item) => listed(item, links?.get(item.id)));
});

const actsAsPerson = (caller: Caller) =>
  (caller.who ?? "person") === "person" ||
  (caller.origin !== undefined && caller.level === "full-access");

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
    yield* ExtensionPoint.contribute(
      AutomationsTrigger.point,
      InboxTrigger.make(engine.subscribeChanges, {
        sources: ExtensionPoint.contributions(Source.point).pipe(Effect.provideContext(context)),
        calls,
      }),
    );
    yield* Effect.gen(function* () {
      const subscription = yield* engine.subscribeChanges;
      yield* EffectStream.fromSubscription(subscription).pipe(
        EffectStream.runForEach((change) => {
          if (change.item.goneAt !== null) return Effect.void;
          const kind = change.previous === undefined ? "arrived" : "updated";
          return calls
            .run(
              "events.publish",
              {
                topic: `inbox.item.${kind}`,
                source: "inbox",
                idempotencyKey: `inbox:${change.item.id}@${change.item.updatedAt}:${kind}`,
                payload: {
                  id: change.item.id,
                  source: change.item.source,
                  kind: change.item.kind,
                  number: change.item.number,
                  title: change.item.title,
                  repository: change.item.repository,
                  project: change.item.project,
                  state: change.item.state,
                  reason: change.item.reason,
                  url: change.item.url,
                },
              },
              { who: "automation", level: "full-access" },
            )
            .pipe(Effect.ignore);
        }),
      );
    }).pipe(Effect.forkScoped);

    const contributions = ExtensionPoint.contributions(Source.point).pipe(
      Effect.provideContext(context),
    );

    const projectTitles = calls
      .run("projects.list", {}, { who: "automation", level: "read-only" })
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              projects: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
            }),
          ),
        ),
        Effect.map(
          ({ projects }) => new Map(projects.map((project) => [project.id, project.title])),
        ),
        Effect.orElseSucceed(() => new Map<string, string>()),
      );

    const workspaces = Effect.map(
      ExtensionPoint.contributions(Workspaces.point),
      ([offer]) => offer?.implementation,
    ).pipe(Effect.provideContext(context));

    const narrowing = Effect.fnUntraced(function* (
      input: typeof MarkAllSeen.input.Type,
      own: string | undefined,
    ) {
      if (own !== undefined && input.project !== undefined && input.project !== own) {
        return yield* refuse(OTHER_PROJECT);
      }
      const { status, ...facets } = input.filters ?? {};
      if (own !== undefined && facets.project !== undefined && facets.project !== own) {
        return yield* refuse(OTHER_PROJECT);
      }
      const sources = yield* contributions;
      const unknown = Object.keys(input.filters ?? {}).find(
        (id) => !Choices.knownFilter(sources, id),
      );
      if (unknown !== undefined) {
        return yield* refuse(`The inbox has no filter ${unknown}. inbox.filters lists them.`);
      }
      if (status !== undefined && !isStatus(status)) {
        return yield* refuse("The status filter takes active, snoozed or done.");
      }
      return { ...input, project: own ?? input.project, facets, status };
    });

    yield* Command.handle(List, (input, caller) =>
      Effect.gen(function* () {
        const offer = yield* workspaces;
        const own = yield* projectOf(caller, offer);
        const narrowed = yield* narrowing(input, own);
        const order = Choices.orderOf(yield* contributions, input.sort);
        if (order === null) {
          return yield* refuse(`The inbox has no sort ${input.sort}. inbox.filters lists them.`);
        }
        const page = yield* engine
          .list({ ...input, ...narrowed, order, limit: input.limit ?? 50 })
          .pipe(Effect.mapError(storeFailure));
        return {
          items: yield* listedItems(page.items, offer, narrowed.project),
          unread: page.unread,
          counts: page.counts,
          next: page.next,
          sources: own === undefined ? page.sources : [],
        };
      }),
    );

    yield* Command.handle(Filters, (input, caller) =>
      Effect.gen(function* () {
        const offer = yield* workspaces;
        const own = yield* projectOf(caller, offer);
        const all = yield* contributions;
        const sources =
          input.source === undefined
            ? all
            : all.filter((source) => source.extensionId === input.source);
        const { items, projectsOf } = yield* engine
          .scoped({ ...input, project: own })
          .pipe(Effect.mapError(storeFailure));
        const titles = own === undefined ? yield* projectTitles : new Map<string, string>();
        return Choices.available(sources, items, projectsOf, (id) => titles.get(id) ?? id, {
          projects: own === undefined,
        });
      }),
    );

    yield* Command.handle(StartThread, (input, caller) =>
      Effect.gen(function* () {
        if (threadAgent(caller)) return yield* refuse(ONLY_LISTS);
        const found = yield* engine
          .forThread(input.id, input.project)
          .pipe(Effect.mapError(storeFailure));
        if (found === undefined) {
          return yield* refuse(
            "No current inbox item matches this project. Refresh the inbox and check the project.",
          );
        }
        const { item, project } = found;
        const projects = yield* projectsToRead.pipe(Effect.mapError(refuse));
        const checkout = projects.find((entry) => entry.projectId === project);
        if (!checkout) return yield* refuse("This project is no longer active. Refresh the inbox.");
        const as = { who: "automation", level: caller.level, for: caller } as const;
        const { threadId } = yield* calls
          .run(
            "threads.create",
            {
              folder: checkout.folder,
              modelSelection: input.modelSelection,
              accessMode: input.accessMode,
              title: listed(item).ref,
              unattended: caller.who === "automation" || caller.who === "bot",
              ...(input.workspace === undefined ? {} : { workspace: { type: input.workspace } }),
            },
            as,
          )
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String }))),
            Effect.mapError((error) => refuse(error.message)),
          );
        const link =
          item.kind === "issue"
            ? calls.run("threads.linkIssue", { threadId, issue: item.url }, as)
            : calls.run("threads.linkPullRequest", { threadId, pullRequest: item.url }, as);
        const linkError = yield* link.pipe(
          Effect.match({
            onSuccess: () => null,
            onFailure: (error) => error.message,
          }),
        );
        return { threadId, linkError };
      }),
    );

    yield* Command.handle(Refresh, (_input, caller) =>
      threadAgent(caller)
        ? Effect.fail(refuse(ONLY_LISTS))
        : engine
            .refresh(actsAsPerson(caller))
            .pipe(Effect.mapError((error) => refuse(error.message))),
    );

    const marking = (caller: Caller, ids: ReadonlyArray<string>, mark: Engine.Mark) =>
      threadAgent(caller)
        ? Effect.fail(refuse(ONLY_LISTS))
        : Effect.gen(function* () {
            const { items, missing } = yield* engine
              .mark(ids, mark)
              .pipe(Effect.mapError(storeFailure));
            return { items: yield* listedItems(items, yield* workspaces), missing };
          });

    yield* Command.handle(MarkSeen, ({ ids }, caller) => marking(caller, ids, { _tag: "seen" }));
    yield* Command.handle(MarkAllSeen, (input, caller) =>
      Effect.gen(function* () {
        if (threadAgent(caller)) return yield* refuse(ONLY_LISTS);
        const narrowed = yield* narrowing(input, undefined);
        const { items } = yield* engine
          .list({ ...narrowed, limit: MAX_ITEMS })
          .pipe(Effect.mapError(storeFailure));
        const unseen = items.filter((item) => item.seenAt === null).map((item) => item.id);
        yield* engine.mark(unseen, { _tag: "seen" }).pipe(Effect.mapError(storeFailure));
        return { marked: unseen.length };
      }),
    );
    yield* Command.handle(MarkUnread, ({ ids }, caller) =>
      marking(caller, ids, { _tag: "unread" }),
    );
    yield* Command.handle(MarkDone, ({ ids }, caller) => marking(caller, ids, { _tag: "done" }));
    yield* Command.handle(Reopen, ({ ids }, caller) => marking(caller, ids, { _tag: "reopen" }));
    yield* Command.handle(Snooze, ({ ids, until }, caller) =>
      Effect.gen(function* () {
        const time = Date.parse(until);
        const now = yield* Clock.currentTimeMillis;
        if (!Number.isFinite(time) || time <= now || time > now + YEAR_MS) {
          return yield* refuse(
            "until must be an ISO time in the next year, such as 2026-12-14T09:00:00Z.",
          );
        }
        return yield* marking(caller, ids, {
          _tag: "snooze",
          until: new Date(time).toISOString(),
        });
      }),
    );

    yield* Stream.handle(Unread, (_input, { caller }) =>
      threadAgent(caller)
        ? EffectStream.fail(refuse(NOT_FOLLOWED))
        : engine.unreadCount.pipe(EffectStream.mapError(storeFailure)),
    );

    yield* Stream.handle(All, ({ changesOnly }, { after, caller }) =>
      threadAgent(caller)
        ? EffectStream.fail(refuse(NOT_FOLLOWED))
        : engine.followed(
            EffectStream.unwrap(
              Effect.map(Store.collection(Items), (stored) =>
                stored.watch({
                  ...(after === undefined ? {} : { after }),
                  ...(changesOnly === undefined ? {} : { changesOnly }),
                }),
              ),
            ).pipe(EffectStream.mapError(storeFailure)),
          ),
    );
  }),
});
