import type { Trace } from "@unblock/extension-automations/trigger";
import * as Provider from "@unblock/extension-source-control/provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const HOST = "github.com";
const TIMEOUT_MS = 15_000;

/** Whether whose events these are depends on the account that reads them. */
export const isPersonal = (watched: Watched) =>
  watched.on === "reviewRequested" || (watched.on === "checkFailed" && watched.where === "mine");

/** What a trigger waits for in one repository. */
export type Watched =
  | { readonly on: "pullRequestOpened" }
  | { readonly on: "pullRequestLabeled"; readonly label: string }
  | { readonly on: "reviewRequested" }
  | { readonly on: "checkFailed"; readonly where: "mine" | "any" | "default-branch" }
  | { readonly on: "issueOpened" }
  | { readonly on: "issueLabeled"; readonly label: string }
  | { readonly on: "pushed"; readonly branch: string }
  | { readonly on: "releasePublished" };

/** One event, or one thing that is so now, such as a pull request whose checks fail. */
export interface Happened {
  /** Tells it from others in what a trigger remembers. */
  readonly id: string;
  /** Names the event in a run's history: never the same for two events. */
  readonly eventKey: string;
  readonly at: number;
  readonly cause: string;
  readonly data: Schema.Json;
  /** Left out when somebody else than the account did it. */
  readonly trace?: Trace;
}

export type Answer =
  | { readonly _tag: "events"; readonly events: ReadonlyArray<Happened> }
  /** `unsettled` are those that may still be so: their checks run again. */
  | {
      readonly _tag: "now";
      readonly now: ReadonlyArray<Happened>;
      readonly unsettled: ReadonlyArray<string>;
    };

export class Unread extends Data.TaggedError("GitHubUnread")<{
  readonly reason: string;
  /** The repository, or what was asked of it, is not there for this account. */
  readonly missing?: boolean;
  readonly limitedUntil?: number;
}> {}

const Actor = Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String })));

const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  isDraft: Schema.Boolean,
  isCrossRepository: Schema.Boolean,
  createdAt: Schema.String,
  headRefName: Schema.String,
  baseRefName: Schema.String,
  headRefOid: Schema.String,
  author: Actor,
});
type PullRequest = typeof PullRequest.Type;

const Nodes = <A>(node: Schema.Codec<A, unknown>) =>
  Schema.NullOr(Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(node))) }));
const nodesOf = <A>(node: Schema.Codec<A, unknown>) => Schema.optional(Nodes(node));

interface Page<A> {
  readonly nodes: ReadonlyArray<A | null> | null;
}

/** What a page lists, without the entries GitHub withholds; undefined when it gave no page. */
export const listed = <A>(page: Page<A> | null | undefined) =>
  page?.nodes?.filter((node) => node !== null);

const Commit = Schema.Struct({
  oid: Schema.String,
  committedDate: Schema.String,
  statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
});

const Checked = Schema.Struct({
  ...PullRequest.fields,
  commits: Nodes(Schema.Struct({ commit: Commit })),
});

const Labels = Nodes(
  Schema.Struct({
    id: Schema.String,
    createdAt: Schema.String,
    actor: Actor,
    label: Schema.Struct({ name: Schema.String }),
  }),
);

const Labeled = Schema.Struct({ ...PullRequest.fields, timelineItems: Labels });

const Requested = Schema.Struct({
  ...PullRequest.fields,
  timelineItems: Nodes(
    Schema.Struct({ id: Schema.String, createdAt: Schema.String, actor: Actor }),
  ),
});

const Issue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  author: Actor,
});
type Issue = typeof Issue.Type;

const LabeledIssue = Schema.Struct({ ...Issue.fields, timelineItems: Labels });

const Release = Schema.Struct({
  id: Schema.String,
  tagName: Schema.String,
  name: Schema.NullOr(Schema.String),
  url: Schema.String,
  isDraft: Schema.Boolean,
  isPrerelease: Schema.Boolean,
  publishedAt: Schema.NullOr(Schema.String),
  tagCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  author: Actor,
});

const Pushed = Schema.Struct({
  oid: Schema.String,
  committedDate: Schema.optional(Schema.String),
});

const Repository = Schema.Struct({
  nameWithOwner: Schema.String,
  opened: nodesOf(PullRequest),
  labeled: nodesOf(Labeled),
  open: nodesOf(Checked),
  issues: nodesOf(Issue),
  labeledIssues: nodesOf(LabeledIssue),
  releases: nodesOf(Release),
  defaultBranchRef: Schema.optional(
    Schema.NullOr(Schema.Struct({ name: Schema.String, target: Schema.NullOr(Commit) })),
  ),
});

const Reply = Schema.Struct({
  repository: Schema.NullOr(Repository),
  mine: nodesOf(Checked),
  requested: nodesOf(Requested),
});

const decodeReply = Schema.decodeUnknownEffect(Reply);
const decodePushed = Schema.decodeUnknownOption(Schema.Struct({ target: Pushed }));

const PULL_REQUEST = `fragment Pull on PullRequest {
  number title url isDraft isCrossRepository createdAt headRefName baseRefName headRefOid author { login }
}`;
const CHECKS =
  "commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state } } } }";
const ISSUE = "number title url createdAt author { login }";
const LABELS =
  "timelineItems(last: 20, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { id createdAt actor { login } label { name } } } }";
const NEWEST = "orderBy: { field: CREATED_AT, direction: DESC }";
const LATEST = "orderBy: { field: UPDATED_AT, direction: DESC }";

/** One request for everything `watched` waits for in a repository, and nothing else. */
const queryFor = (watched: ReadonlyArray<Watched>, branches: ReadonlyArray<string>) => {
  const any = (test: (each: Watched) => boolean) => watched.some(test);
  const checks = (where: string) =>
    any((each) => each.on === "checkFailed" && each.where === where);
  const inRepository = [
    "nameWithOwner",
    any(({ on }) => on === "pullRequestOpened") &&
      `opened: pullRequests(first: 50, ${NEWEST}) { nodes { ...Pull } }`,
    any(({ on }) => on === "pullRequestLabeled") &&
      `labeled: pullRequests(first: 50, ${LATEST}) { nodes { ...Pull ${LABELS} } }`,
    checks("any") &&
      `open: pullRequests(first: 50, states: [OPEN], ${LATEST}) { nodes { ...Pull ${CHECKS} } }`,
    any(({ on }) => on === "issueOpened") && `issues(first: 50, ${NEWEST}) { nodes { ${ISSUE} } }`,
    any(({ on }) => on === "issueLabeled") &&
      `labeledIssues: issues(first: 50, ${LATEST}) { nodes { ${ISSUE} ${LABELS} } }`,
    any(({ on }) => on === "releasePublished") &&
      `releases(first: 20, ${NEWEST}) { nodes { id tagName name url isDraft isPrerelease publishedAt tagCommit { oid } author { login } } }`,
    checks("default-branch") &&
      "defaultBranchRef { name target { ... on Commit { oid committedDate statusCheckRollup { state } } } }",
    ...branches.map(
      (_, index) =>
        `branch${index}: ref(qualifiedName: $branch${index}) { target { oid ... on Commit { committedDate } } }`,
    ),
  ].filter((part) => part !== false);
  const searched = [
    checks("mine") &&
      `mine: search(query: $mine, type: ISSUE, first: 50) { nodes { ...Pull ... on PullRequest { ${CHECKS} } } }`,
    any(({ on }) => on === "reviewRequested") &&
      "requested: search(query: $requested, type: ISSUE, first: 50) { nodes { ...Pull ... on PullRequest { timelineItems(last: 1, itemTypes: [REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent { id createdAt actor { login } } } } } } }",
  ].filter((part) => part !== false);
  const variables = [
    "$owner: String!",
    "$name: String!",
    ...(checks("mine") ? ["$mine: String!"] : []),
    ...(any(({ on }) => on === "reviewRequested") ? ["$requested: String!"] : []),
    ...branches.map((_, index) => `$branch${index}: String!`),
  ];
  const body = `query RepositoryEvents(${variables.join(", ")}) {
  repository(owner: $owner, name: $name) { ${inRepository.join("\n")} }
  ${searched.join("\n")}
}`;
  return body.includes("...Pull") ? `${body}\n${PULL_REQUEST}` : body;
};

const GraphQl = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.optional(Schema.String), message: Schema.String })),
  ),
});

const limitedUntil = (headers: Headers, now: number) => {
  const after = Number(headers.get("retry-after") ?? Number.NaN);
  if (Number.isFinite(after)) return now + after * 1_000;
  const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN);
  return headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset)
    ? reset * 1_000
    : now + 60_000;
};

/** Asks GitHub's GraphQL API as `account`. */
export const ask = (
  account: Provider.Account,
  apiUrl: string,
  query: string,
  variables: Readonly<Record<string, string>>,
  timeoutMs = TIMEOUT_MS,
) =>
  Effect.gen(function* () {
    const token = yield* account.token.pipe(
      Effect.mapError(({ reason }) => new Unread({ reason })),
    );
    const { status, headers, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${apiUrl.replace(/\/+$/, "")}/graphql`, {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: "Bearer " + Redacted.value(token),
            "Content-Type": "application/json",
            "User-Agent": "unblock",
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        const text = await response.text();
        return {
          status: response.status,
          headers: response.headers,
          body: text.startsWith("{") ? (JSON.parse(text) as unknown) : {},
        };
      },
      catch: () => new Unread({ reason: "GitHub could not be reached." }),
    });
    const limited =
      status === 429 ||
      (status === 403 &&
        (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0"));
    const reply = yield* Schema.decodeUnknownEffect(GraphQl)(body).pipe(
      Effect.mapError(() => new Unread({ reason: `GitHub answered HTTP ${status} oddly.` })),
    );
    if (limited || reply.errors?.some(({ type }) => type === "RATE_LIMITED")) {
      return yield* new Unread({
        reason: `${account.login} is rate limited by GitHub.`,
        limitedUntil: limitedUntil(headers, Date.now()),
      });
    }
    if (status !== 200 || !reply.data) {
      return yield* new Unread({
        reason:
          status === 401
            ? `GitHub rejected ${account.login}'s token.`
            : (reply.errors?.[0]?.message ?? `GitHub answered HTTP ${status}.`),
      });
    }
    return reply.data;
  });

const cannotSee = (account: Provider.Account, repository: string) =>
  new Unread({ missing: true, reason: `${account.login} can't see ${repository} on GitHub.` });

const pullRequestData = (event: string, repository: string, pull: PullRequest) => ({
  event,
  repository,
  number: pull.number,
  title: pull.title,
  url: pull.url,
  author: pull.author?.login ?? null,
  draft: pull.isDraft,
  fromFork: pull.isCrossRepository,
  branch: pull.headRefName,
  base: pull.baseRefName,
  headSha: pull.headRefOid,
});

const issueData = (event: string, repository: string, issue: Issue) => ({
  event,
  repository,
  number: issue.number,
  title: issue.title,
  url: issue.url,
  author: issue.author?.login ?? null,
});

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the account did to a pull request, or nothing when `by` is somebody else. */
const actOn = (
  repository: string,
  pull: PullRequest,
  by: string | undefined,
  login: string,
  at: number,
): { readonly trace?: Trace } =>
  by !== undefined && sameName(by, login)
    ? {
        trace: {
          act: true,
          at,
          url: pull.url,
          commit: pull.headRefOid,
          pullRequest: { host: HOST, repository, number: pull.number },
        },
      }
    : {};

/** What the account did to an issue, or nothing when `by` is somebody else. */
const actOnIssue = (
  issue: Issue,
  by: string | undefined,
  login: string,
  at: number,
): { readonly trace?: Trace } =>
  by !== undefined && sameName(by, login) ? { trace: { act: true, at, url: issue.url } } : {};

/** Each time the label was put on what `labels` belongs to. */
const labelings = (labels: typeof Labels.Type, wanted: string) =>
  (listed(labels) ?? []).filter(({ label }) => sameName(label.name, wanted));

const FAILED = new Set(["FAILURE", "ERROR"]);

const checksOf = (repository: string, pulls: ReadonlyArray<typeof Checked.Type>): Answer => {
  const read = pulls.flatMap((pull) => {
    const commit = listed(pull.commits)?.[0]?.commit;
    return commit === undefined ? [] : [{ pull, commit }];
  });
  const state = ({ commit }: (typeof read)[number]) => commit.statusCheckRollup?.state;
  return {
    _tag: "now",
    now: read
      .filter((each) => FAILED.has(state(each) ?? ""))
      .map(({ pull, commit }) => ({
        id: String(pull.number),
        eventKey: `checks:${repository}#${pull.number}@${commit.oid}`,
        at: Date.parse(commit.committedDate),
        cause: `#${pull.number} checks failed`,
        data: pullRequestData("check_failed", repository, pull),
        trace: { act: false, at: Date.parse(commit.committedDate), commit: commit.oid },
      })),
    unsettled: read
      .filter((each) => !FAILED.has(state(each) ?? "") && state(each) !== "SUCCESS")
      .map(({ pull }) => String(pull.number)),
  };
};

const eventsOf = (all: ReadonlyArray<Happened> | undefined): Answer | undefined =>
  all === undefined ? undefined : { _tag: "events", events: all };

const answerOf = (
  watched: Watched,
  login: string,
  reply: typeof Reply.Type,
  found: typeof Repository.Type,
  tipOf: (branch: string) => typeof Pushed.Type | undefined,
): Answer | undefined => {
  const repository = found.nameWithOwner;
  switch (watched.on) {
    case "pullRequestOpened":
      return eventsOf(
        listed(found.opened)?.map((pull) => ({
          id: String(pull.number),
          eventKey: `opened:${repository}#${pull.number}`,
          at: Date.parse(pull.createdAt),
          cause: `#${pull.number} opened`,
          data: pullRequestData("opened", repository, pull),
          ...actOn(repository, pull, pull.author?.login, login, Date.parse(pull.createdAt)),
        })),
      );
    case "issueOpened":
      return eventsOf(
        listed(found.issues)?.map((issue) => ({
          id: String(issue.number),
          eventKey: `issue:${repository}#${issue.number}`,
          at: Date.parse(issue.createdAt),
          cause: `#${issue.number} opened`,
          data: issueData("issue_opened", repository, issue),
          ...actOnIssue(issue, issue.author?.login, login, Date.parse(issue.createdAt)),
        })),
      );
    case "issueLabeled":
      return eventsOf(
        listed(found.labeledIssues)?.flatMap((issue) =>
          labelings(issue.timelineItems, watched.label).map(({ id, createdAt, actor, label }) => ({
            id,
            eventKey: id,
            at: Date.parse(createdAt),
            cause: `#${issue.number} labeled ${label.name}`,
            data: {
              ...issueData("issue_labeled", repository, issue),
              label: label.name,
              by: actor?.login ?? null,
            },
            ...actOnIssue(issue, actor?.login, login, Date.parse(createdAt)),
          })),
        ),
      );
    case "pullRequestLabeled":
      return eventsOf(
        listed(found.labeled)?.flatMap((pull) =>
          labelings(pull.timelineItems, watched.label).map(({ id, createdAt, actor, label }) => ({
            id,
            eventKey: id,
            at: Date.parse(createdAt),
            cause: `#${pull.number} labeled ${label.name}`,
            data: {
              ...pullRequestData("labeled", repository, pull),
              label: label.name,
              by: actor?.login ?? null,
            },
            ...actOn(repository, pull, actor?.login, login, Date.parse(createdAt)),
          })),
        ),
      );
    case "reviewRequested": {
      const asked = listed(reply.requested);
      if (asked === undefined) return undefined;
      return {
        _tag: "now",
        now: asked.flatMap((pull) => {
          const [latest] = listed(pull.timelineItems) ?? [];
          return latest === undefined
            ? []
            : [
                {
                  id: String(pull.number),
                  eventKey: latest.id,
                  at: Date.parse(latest.createdAt),
                  cause: `#${pull.number} needs your review`,
                  data: {
                    ...pullRequestData("review_requested", repository, pull),
                    by: latest.actor?.login ?? null,
                  },
                  ...actOn(
                    repository,
                    pull,
                    latest.actor?.login,
                    login,
                    Date.parse(latest.createdAt),
                  ),
                },
              ];
        }),
        unsettled: [],
      };
    }
    case "releasePublished":
      return eventsOf(
        listed(found.releases)?.flatMap((release) =>
          release.isDraft || release.publishedAt === null
            ? []
            : [
                {
                  id: release.id,
                  eventKey: `release:${release.id}`,
                  at: Date.parse(release.publishedAt),
                  cause: `${release.tagName} published`,
                  data: {
                    event: "release_published",
                    repository,
                    tag: release.tagName,
                    name: release.name,
                    url: release.url,
                    prerelease: release.isPrerelease,
                    author: release.author?.login ?? null,
                  },
                  ...(release.author && sameName(release.author.login, login)
                    ? {
                        trace: {
                          act: true,
                          at: Date.parse(release.publishedAt),
                          url: release.url,
                          ...(release.tagCommit === null ? {} : { commit: release.tagCommit.oid }),
                        },
                      }
                    : {}),
                },
              ],
        ),
      );
    case "pushed": {
      const tip = tipOf(watched.branch);
      if (tip === undefined) return undefined;
      return {
        _tag: "now",
        now: [
          {
            id: tip.oid,
            eventKey: `push:${repository}:${watched.branch}@${tip.oid}`,
            at: Date.parse(tip.committedDate ?? "") || Date.now(),
            cause: `${tip.oid.slice(0, 7)} pushed to ${watched.branch}`,
            data: { event: "push", repository, branch: watched.branch, sha: tip.oid },
            trace: {
              act: false,
              at: Date.parse(tip.committedDate ?? "") || Date.now(),
              commit: tip.oid,
            },
          },
        ],
        unsettled: [],
      };
    }
    case "checkFailed": {
      if (watched.where !== "default-branch") {
        const pulls = listed(watched.where === "mine" ? reply.mine : found.open);
        return pulls === undefined ? undefined : checksOf(repository, pulls);
      }
      const branch = found.defaultBranchRef;
      if (!branch?.target) return undefined;
      const { oid, committedDate, statusCheckRollup } = branch.target;
      const state = statusCheckRollup?.state;
      return {
        _tag: "now",
        now: FAILED.has(state ?? "")
          ? [
              {
                id: branch.name,
                eventKey: `checks:${repository}:${branch.name}@${oid}`,
                at: Date.parse(committedDate),
                cause: `Checks failed on ${branch.name}`,
                data: { event: "check_failed", repository, branch: branch.name, headSha: oid },
                trace: { act: false, at: Date.parse(committedDate), commit: oid },
              },
            ]
          : [],
        unsettled: state === "SUCCESS" ? [] : [branch.name],
      };
    }
  }
};

/** Reads what each of `watched` waits for in `repository`, in one request. */
export const read = Effect.fnUntraced(function* (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  watched: ReadonlyArray<Watched>,
) {
  const [owner = "", name = ""] = repository.split("/");
  const branches = [
    ...new Set(watched.flatMap((each) => (each.on === "pushed" ? [each.branch] : []))),
  ];
  const open = `repo:${repository} is:pr is:open sort:updated-desc`;
  const query = queryFor(watched, branches);
  const data = yield* ask(account, apiUrl, query, {
    owner,
    name,
    ...(query.includes("$mine") ? { mine: `${open} author:${account.login}` } : {}),
    ...(query.includes("$requested")
      ? { requested: `${open} review-requested:${account.login}` }
      : {}),
    ...Object.fromEntries(
      branches.map((branch, index) => [`branch${index}`, `refs/heads/${branch}`]),
    ),
  });
  if (data.repository === null) return yield* cannotSee(account, repository);
  const reply = yield* decodeReply(data).pipe(
    Effect.mapError(
      (error) => new Unread({ reason: `GitHub described ${repository} oddly: ${error.message}` }),
    ),
  );
  const found = reply.repository;
  if (found === null) return yield* cannotSee(account, repository);
  const refs = Object(data.repository) as Readonly<Record<string, unknown>>;
  const tipOf = (branch: string) => {
    const tip = decodePushed(refs[`branch${branches.indexOf(branch)}`]);
    return tip._tag === "Some" ? tip.value.target : undefined;
  };
  return (each: Watched) => answerOf(each, account.login, reply, found, tipOf);
});

const Named = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      nameWithOwner: Schema.String,
      ref: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
      labels: nodesOf(
        Schema.Struct({ name: Schema.String, description: Schema.NullOr(Schema.String) }),
      ),
      refs: nodesOf(Schema.Struct({ name: Schema.String })),
      defaultBranchRef: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
    }),
  ),
});

/** What GitHub calls `repository`, with the fields `more` asks for. */
export const describe = Effect.fnUntraced(function* (
  account: Provider.Account,
  apiUrl: string,
  repository: string,
  more: string,
  timeoutMs?: number,
) {
  const [owner = "", name = ""] = repository.split("/");
  const data = yield* ask(
    account,
    apiUrl,
    `query RepositoryNames($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner ${more} } }`,
    { owner, name },
    timeoutMs,
  );
  const { repository: found } = yield* Schema.decodeUnknownEffect(Named)(data).pipe(
    Effect.mapError(() => new Unread({ reason: `GitHub described ${repository} oddly.` })),
  );
  return found ?? (yield* cannotSee(account, repository));
});
