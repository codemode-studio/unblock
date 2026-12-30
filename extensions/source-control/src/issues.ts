import type { Caller } from "@unblock/contracts/caller";
import {
  type IssueActor,
  IssueEventKind,
  IssueEventReference,
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  IssueState,
  IssueViewerPermissions,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import type {
  IssueTrackerApi,
  IssueTrackerError,
  TrackerIssueSummary,
} from "@unblock/source-control-core/server/IssueTracker";
import * as ThreadIssues from "@unblock/extension-threads/issues";
import type * as PullRequests from "@unblock/extension-threads/pull-requests";
import type { ToolCall } from "@unblock/extension-threads/tool-calls";
import { Command, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Provider from "./provider.ts";

const Folder = TrimmedNonEmptyString.annotate({
  description: "An absolute path: a project folder, a thread's worktree, or a folder inside one.",
});
const IssueName = TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)).annotate({
  description: "The issue's key, such as 12, or its URL.",
});
const Text = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(65_536));
const agents = ["palette", "cli", "agent"] as const;
const human = ["palette", "cli"] as const;

const Identity = {
  tracker: Schema.String,
  host: Schema.String,
  scope: Schema.String,
  key: Schema.String,
};

const Entry = Schema.Struct({
  ...Identity,
  displayKey: Schema.String,
  title: Schema.String,
  url: Schema.String,
  state: IssueState,
  author: Schema.NullOr(Schema.String),
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  updatedAt: Schema.String,
  commentCount: Schema.Int,
});
type Entry = typeof Entry.Type;

const Avatars = Schema.optional(
  Schema.Record(Schema.String, Schema.String).annotate({
    description: "The avatarUrl of each person who has one, by login.",
  }),
);

const Detail = Schema.Struct({
  ...Entry.fields,
  labelColors: Schema.optional(
    Schema.Record(Schema.String, Schema.String).annotate({
      description: "The color of each label that has one, by name.",
    }),
  ),
  avatars: Avatars,
  states: Schema.Array(IssueState),
  createdAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  body: Schema.String,
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      author: Schema.NullOr(Schema.String),
      body: Schema.String,
      createdAt: Schema.String,
    }),
  ),
  commentsTruncated: Schema.Boolean,
  commentsCursor: Schema.optional(Schema.NullOr(Schema.String)),
  viewerPermissions: Schema.optional(IssueViewerPermissions),
  linkedPullRequests: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      state: Schema.String,
      closesIssue: Schema.Boolean,
    }),
  ),
  activity: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: IssueEventKind,
        actor: Schema.NullOr(Schema.String),
        createdAt: Schema.String,
        detail: Schema.NullOr(Schema.String),
        reference: Schema.optional(IssueEventReference),
      }),
    ),
  ),
});

const Written = Schema.Struct(Identity);

const List = Command.make("source-control.issues", {
  title: "List issues",
  description:
    "The issues of folder's repository, recently updated first; query searches them. Page with cursor.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    state: Schema.optional(IssueListState),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    labels: Schema.optional(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
        Schema.isMaxLength(20),
      ),
    ),
    assignee: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
    involvement: Schema.optional(IssueInvolvement),
    sort: Schema.optional(IssueListSort),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
  }),
  output: Schema.Struct({
    issues: Schema.Array(Entry),
    nextCursor: Schema.NullOr(Schema.String),
    repository: Schema.String,
    host: Schema.String,
    viewer: Schema.String,
  }),
});

const Read = Command.make("source-control.issue", {
  title: "Read an issue",
  description:
    "An issue with its body, recent comments, activity, linked pull requests and the states it can move to.",
  access: "read",
  expose: agents,
  input: Schema.Struct({ folder: Folder, issue: IssueName }),
  output: Detail,
});

const Create = Command.make("source-control.createIssue", {
  title: "Open an issue",
  description: "Opens an issue in folder's repository.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
    assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
  }),
  output: Schema.Struct({ ...Identity, displayKey: Schema.String, url: Schema.String }),
});

const Comment = Command.make("source-control.commentIssue", {
  title: "Comment on an issue",
  description: "Comments on an issue.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({ folder: Folder, issue: IssueName, body: Text }),
  output: Written,
});

const SetState = Command.make("source-control.setIssueState", {
  title: "Close or reopen an issue",
  description: "Moves an issue to one of source-control.issue's states, by name.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({ folder: Folder, issue: IssueName, state: TrimmedNonEmptyString }),
  output: Written,
});

const Update = Command.make("source-control.updateIssue", {
  title: "Edit an issue",
  description: "Updates an issue's title, body, labels or assignees.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    issue: IssueName,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
    assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
  }),
  output: Written,
});

const Candidates = Command.make("source-control.issueCandidates", {
  title: "List issue label and assignee candidates",
  description: "Labels and assignees that can be applied to issues in folder's repository.",
  access: "read",
  expose: [...human, "link"],
  input: Schema.Struct({
    folder: Folder,
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  output: Schema.Struct({
    labels: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        color: Schema.NullOr(Schema.String),
      }),
    ),
    assignees: Schema.Array(
      Schema.Struct({
        login: Schema.String,
        name: Schema.NullOr(Schema.String),
        avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    truncated: Schema.Boolean,
  }),
});

const Comments = Command.make("source-control.issueComments", {
  title: "Read earlier issue comments",
  description: "Loads an earlier page of comments on an issue using commentsCursor.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    issue: IssueName,
    cursor: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  }),
  output: Schema.Struct({
    comments: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        author: Schema.NullOr(Schema.String),
        body: Schema.String,
        createdAt: Schema.String,
      }),
    ),
    nextCursor: Schema.NullOr(Schema.String),
    avatars: Avatars,
  }),
});

/** A repository as the source-control commands resolve it for a folder. */
export interface Repository {
  readonly root: string;
  readonly host: string;
  readonly repository: string;
  readonly account: { readonly login: string };
  readonly provider: {
    readonly implementation: Pick<Provider.Implementation, "issueUrl" | "isIssueKey">;
  };
  readonly issues: IssueTrackerApi | undefined;
  /** What the host calls it now, when it was renamed or moved since the checkout was made. */
  readonly currentName: Effect.Effect<string>;
  /** Whether `name` is this repository, under this name or one it had or has now. */
  readonly isNamed: (name: string) => Effect.Effect<boolean>;
}

const explain = (error: IssueTrackerError) =>
  new Command.Failure({ reason: error.detail.trim() || error.message });

const actorName = (actor: { readonly login: string } | null) => actor?.login ?? null;

const avatarsOf = (people: ReadonlyArray<IssueActor | null>) =>
  Object.fromEntries(
    people.flatMap((person) =>
      person === null || person.avatarUrl === null ? [] : [[person.login, person.avatarUrl]],
    ),
  );

const trackerOf = (repository: Repository) =>
  repository.issues === undefined
    ? Effect.fail(
        new Command.Failure({
          reason: `Unblock reaches no issue tracker on ${repository.host}.`,
        }),
      )
    : Effect.succeed(repository.issues);

const isUrl = (issue: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(issue);

const issueUrl = (repository: Repository, issue: string) =>
  repository.provider.implementation.issueUrl?.(issue) ?? Effect.succeed(null);

/**
 * Where `issue` lives in the folder's repository: a key there, or a URL into it. An issue
 * elsewhere is refused, so a command reads exactly the repositories Git commands could.
 */
const locate = Effect.fnUntraced(function* (repository: Repository, issue: string) {
  const where = { cwd: repository.root, host: repository.host, scope: repository.repository };
  if (!isUrl(issue)) return { ...where, key: issue.replace(/^#/, "") };
  const parsed = yield* issueUrl(repository, issue);
  return parsed !== null &&
    parsed.host === repository.host &&
    (yield* repository.isNamed(parsed.scope))
    ? { ...where, key: parsed.key }
    : yield* new Command.Failure({
        reason: `${issue} is not an issue of ${repository.repository}, the repository at ${repository.root}. Name it from a checkout of its own repository.`,
      });
});

export const linksPullRequest = Effect.fnUntraced(function* (
  repository: Repository,
  issue: string,
  url: string,
) {
  const target = yield* locate(repository, issue);
  const tracker = yield* trackerOf(repository);
  const detail = yield* tracker.getIssue(target).pipe(Effect.mapError(explain));
  return detail.linkedPullRequests.some((pull) => pull.url === url);
});

const unable = (tracker: IssueTrackerApi, what: string) =>
  new Command.Failure({ reason: `The ${tracker.kind} tracker cannot ${what}.` });

const entryOf = (
  tracker: IssueTrackerApi,
  where: { readonly host: string; readonly scope: string },
  issue: TrackerIssueSummary,
): Entry => ({
  tracker: tracker.kind,
  host: where.host,
  scope: where.scope,
  key: issue.key,
  displayKey: issue.displayKey,
  title: issue.title,
  url: issue.url,
  state: issue.state,
  author: actorName(issue.author),
  assignees: issue.assignees.map((each) => each.login),
  labels: issue.labels.map((each) => each.name),
  updatedAt: issue.updatedAt,
  commentCount: issue.commentCount,
});

/** How far the clock here and a code host's may differ. */
const CLOCK_SLACK_MS = 60_000;

/** Whether an item is new since `call` started, so an older one whose address the call printed is told apart. */
export const openedDuring = (call: ToolCall, createdAt: string) =>
  Date.parse(createdAt) >= call.startedAt - CLOCK_SLACK_MS;

export type LinkCreated = (
  caller: Caller,
  item: { readonly pullRequest: PullRequests.Named } | { readonly issue: ThreadIssues.Issue },
) => Effect.Effect<void>;

export const register = Effect.fnUntraced(function* (resolve: {
  /** The folder's repository, when `caller` may read it. */
  readonly at: (folder: string, caller: Caller) => Effect.Effect<Repository, Command.Failure>;
  /**
   * The repository a thread works in, without a caller: the thread already reaches it. Null
   * when the folder has no remote on a code host.
   */
  readonly forThread: (folder: string) => Effect.Effect<Repository | null, Command.Failure>;
  /** The issues a finished tool call says it opened on a code host. */
  readonly createdBy: (call: ToolCall) => Effect.Effect<ReadonlyArray<Provider.CreatedItem>>;
  readonly linkCreated: LinkCreated;
}) {
  const open = Effect.fnUntraced(function* (folder: string, caller: Caller) {
    const repository = yield* resolve.at(folder, caller);
    return { repository, tracker: yield* trackerOf(repository) };
  });

  yield* Command.handle(
    List,
    ({ folder, state, query, labels, assignee, involvement, sort, limit, cursor }, caller) =>
      Effect.gen(function* () {
        const { repository, tracker } = yield* open(folder, caller);
        const where = {
          cwd: repository.root,
          host: repository.host,
          scope: yield* repository.currentName,
        };
        const filter =
          involvement === undefined || involvement === "all"
            ? { involvement: "all" as const }
            : {
                involvement,
                viewer: yield* tracker
                  .getViewer({ cwd: repository.root, host: repository.host })
                  .pipe(Effect.mapError(explain)),
              };
        const page = yield* tracker
          .listIssues({
            ...where,
            ...filter,
            state: state ?? "open",
            limit: limit ?? 30,
            sort: sort ?? "updated",
            ...(query === undefined ? {} : { query }),
            ...(labels === undefined ? {} : { labels }),
            ...(assignee === undefined ? {} : { assignee }),
            ...(cursor === undefined ? {} : { cursor }),
          })
          .pipe(Effect.mapError(explain));
        return {
          issues: page.items.map((issue) => entryOf(tracker, where, issue)),
          nextCursor: page.nextCursor,
          repository: where.scope,
          host: repository.host,
          viewer: "viewer" in filter ? filter.viewer : repository.account.login,
        };
      }),
  );

  yield* Command.handle(Read, ({ folder, issue }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const target = yield* locate(repository, issue);
      const detail = yield* tracker.getIssue(target).pipe(Effect.mapError(explain));
      return {
        ...entryOf(tracker, target, detail),
        labelColors: Object.fromEntries(
          detail.labels.flatMap(({ name, color }) => (color === null ? [] : [[name, color]])),
        ),
        avatars: avatarsOf([
          detail.author,
          ...detail.assignees,
          ...detail.comments.map((comment) => comment.author),
          ...detail.events.map((event) => event.actor),
        ]),
        states: detail.states,
        createdAt: detail.createdAt,
        closedAt: detail.closedAt,
        body: detail.body,
        comments: detail.comments.map((comment) => ({
          id: comment.id,
          author: actorName(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
        })),
        commentsTruncated: detail.commentsCursor !== null || detail.commentsUnavailable === true,
        commentsCursor: detail.commentsCursor,
        viewerPermissions: detail.viewerPermissions,
        linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
          url: pullRequest.url,
          title: pullRequest.title,
          state: pullRequest.state,
          closesIssue: pullRequest.closesIssue,
        })),
        activity: detail.events.map((event) => ({
          id: event.id,
          kind: event.kind,
          actor: actorName(event.actor),
          createdAt: event.createdAt,
          detail: event.detail,
          reference: event.reference,
        })),
      };
    }),
  );

  yield* Command.handle(Create, ({ folder, title, body, labels, assignees }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const create = tracker.capabilities.create ? tracker.create : undefined;
      if (create === undefined) return yield* unable(tracker, "open issues");
      const scope = repository.repository;
      const created = yield* create({
        cwd: repository.root,
        host: repository.host,
        scope,
        title,
        body: body ?? "",
        labels: labels ?? [],
        assignees: assignees ?? [],
      }).pipe(Effect.mapError(explain));
      const opened = {
        tracker: tracker.kind,
        host: repository.host,
        scope,
        key: created.key,
        displayKey: created.displayKey,
        url: created.url,
      };
      yield* resolve.linkCreated(caller, { issue: { ...opened, title } });
      return opened;
    }),
  );

  yield* Command.handle(Comment, ({ folder, issue, body }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const comment = tracker.capabilities.comment ? tracker.comment : undefined;
      if (comment === undefined) return yield* unable(tracker, "take comments");
      const target = yield* locate(repository, issue);
      yield* comment({ ...target, body }).pipe(Effect.mapError(explain));
      return { tracker: tracker.kind, host: target.host, scope: target.scope, key: target.key };
    }),
  );

  yield* Command.handle(SetState, ({ folder, issue, state }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const setState = tracker.setState;
      if (setState === undefined) return yield* unable(tracker, "change an issue's state");
      const target = yield* locate(repository, issue);
      yield* setState({ ...target, state }).pipe(Effect.mapError(explain));
      return { tracker: tracker.kind, host: target.host, scope: target.scope, key: target.key };
    }),
  );

  yield* Command.handle(Update, ({ folder, issue, title, body, labels, assignees }, caller) =>
    Effect.gen(function* () {
      if (
        title === undefined &&
        body === undefined &&
        labels === undefined &&
        assignees === undefined
      ) {
        return yield* new Command.Failure({
          reason: "Provide at least one of title, body, labels or assignees to update.",
        });
      }
      const { repository, tracker } = yield* open(folder, caller);
      const update = tracker.update;
      if (update === undefined) return yield* unable(tracker, "edit issues");
      if ((title !== undefined || body !== undefined) && !tracker.capabilities.edit) {
        return yield* unable(tracker, "edit an issue's title or body");
      }
      if (labels !== undefined && !tracker.capabilities.labels) {
        return yield* unable(tracker, "edit an issue's labels");
      }
      if (assignees !== undefined && !tracker.capabilities.assignees) {
        return yield* unable(tracker, "edit an issue's assignees");
      }
      const target = yield* locate(repository, issue);
      yield* update({
        ...target,
        ...(title === undefined ? {} : { title }),
        ...(body === undefined ? {} : { body }),
        ...(labels === undefined ? {} : { labels }),
        ...(assignees === undefined ? {} : { assignees }),
      }).pipe(Effect.mapError(explain));
      return { tracker: tracker.kind, host: target.host, scope: target.scope, key: target.key };
    }),
  );

  yield* Command.handle(Candidates, ({ folder, query }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const listCandidates =
        tracker.capabilities.labels || tracker.capabilities.assignees
          ? tracker.listCandidates
          : undefined;
      if (listCandidates === undefined) {
        return { labels: [], assignees: [], truncated: false };
      }
      const found = yield* listCandidates({
        cwd: repository.root,
        host: repository.host,
        scope: repository.repository,
        ...(query === undefined ? {} : { query }),
      }).pipe(Effect.mapError(explain));
      return {
        labels: found.labels.map((item) => ({ name: item.name, color: item.color ?? null })),
        assignees: found.assignees.map((item) => ({
          login: item.login,
          name: item.name ?? null,
          avatarUrl: item.avatarUrl,
        })),
        truncated: found.truncated,
      };
    }),
  );

  yield* Command.handle(Comments, ({ folder, issue, cursor }, caller) =>
    Effect.gen(function* () {
      const { repository, tracker } = yield* open(folder, caller);
      const target = yield* locate(repository, issue);
      const page = yield* tracker.getComments({ ...target, cursor }).pipe(Effect.mapError(explain));
      return {
        comments: page.comments.map((comment) => ({
          id: comment.id,
          author: actorName(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
        })),
        nextCursor: page.nextCursor,
        avatars: avatarsOf(page.comments.map((comment) => comment.author)),
      };
    }),
  );

  yield* ExtensionPoint.contribute(ThreadIssues.point, {
    descriptor: { title: "Code host issues" },
    implementation: {
      name: ({ folder, issue }) =>
        Effect.gen(function* () {
          const repository = yield* resolve.forThread(folder);
          if (repository === null) return null;
          if (isUrl(issue)) {
            const parsed = yield* issueUrl(repository, issue);
            if (parsed === null || parsed.host !== repository.host) return null;
          } else if (
            repository.provider.implementation.isIssueKey?.(issue.replace(/^#/, "")) === false
          ) {
            return null;
          }
          const tracker = yield* trackerOf(repository);
          const target = yield* locate(repository, issue);
          const named = yield* (
            tracker.getIssueLink === undefined
              ? tracker.getIssue(target)
              : tracker.getIssueLink(target)
          ).pipe(Effect.mapError(explain));
          return {
            tracker: tracker.kind,
            host: target.host,
            scope: target.scope,
            key: target.key,
            url: named.url,
            displayKey: named.displayKey,
            title: named.title,
          };
        }).pipe(
          Effect.mapError((refused) => new ThreadIssues.Unavailable({ reason: refused.reason })),
        ),
      created: ({ folder, call }) =>
        Effect.gen(function* () {
          const items = yield* resolve.createdBy(call);
          if (items.length === 0) return [];
          const repository = yield* resolve.forThread(folder);
          if (repository === null) return [];
          const tracker = yield* trackerOf(repository);
          const opened: Array<ThreadIssues.Issue> = [];
          for (const { url } of items) {
            const { host, scope, key, cwd } = yield* locate(repository, url);
            const read = yield* tracker
              .getIssue({ cwd, host, scope, key })
              .pipe(Effect.mapError(explain));
            if (!openedDuring(call, read.createdAt)) continue;
            opened.push({
              tracker: tracker.kind,
              host,
              scope,
              key,
              url: read.url,
              displayKey: read.displayKey,
              title: read.title,
            });
          }
          return opened;
        }).pipe(
          Effect.mapError((refused) => new ThreadIssues.Unavailable({ reason: refused.reason })),
        ),
    },
  });
});
