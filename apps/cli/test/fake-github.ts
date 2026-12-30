import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";

/**
 * A stand-in for GitHub's API on 127.0.0.1: the REST endpoints and the
 * GraphQL fields Unblock's pull request and issue commands read, answered from the
 * repositories a test puts in it. GraphQL is evaluated over that data, so a
 * query batched under aliases or spread over fragments gets the answer GitHub
 * would give; a field the data lacks reads as null.
 */

export interface FakeCheck {
  readonly name: string;
  status: "QUEUED" | "IN_PROGRESS" | "COMPLETED";
  conclusion: "SUCCESS" | "FAILURE" | "CANCELLED" | null;
  readonly job: number;
  readonly log?: string;
}

/** An archive a workflow run kept, with the run it belongs to. */
export interface FakeArtifact {
  readonly id: number;
  readonly run: { readonly id: number; readonly name: string; readonly headSha: string };
  readonly name: string;
  readonly content: string;
  readonly expired?: boolean;
}

export interface FakeReview {
  readonly id: string;
  readonly author: string;
  readonly state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  readonly body: string;
  /** When it was submitted; the pull request's last update when left out. */
  readonly submittedAt?: string;
}

export interface FakeThread {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  resolved: boolean;
  comments: ReadonlyArray<{
    readonly id: string;
    readonly author: string;
    readonly body: string;
    readonly createdAt?: string;
  }>;
}

/** A changed file as GitHub's files API lists it. */
export interface FakeFile {
  readonly filename: string;
  readonly status: "added" | "modified" | "removed" | "renamed";
  /** Absent for a binary file, a pure rename and a patch too large to show. */
  readonly patch?: string;
  readonly previous_filename?: string;
}

/** A review as GitHub received it, with each line comment's placement. */
export interface FakeReviewSubmission {
  readonly number: number;
  readonly by: string;
  readonly event: string;
  readonly body: string;
  readonly commitId: string | null;
  readonly comments: ReadonlyArray<{
    readonly path: string;
    readonly line: number;
    readonly side: string;
    readonly start_line?: number;
    readonly start_side?: string;
    readonly body: string;
  }>;
}

export interface FakePull {
  number: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  head: string;
  base: string;
  /** Whose fork its branch is in, when it is in one. */
  fork?: string;
  headSha: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  checks: Array<FakeCheck>;
  reviews: Array<FakeReview>;
  threads: Array<FakeThread>;
  files: Array<FakeFile>;
  /** Comments on the conversation, outside reviews. */
  comments: Array<FakeIssueComment>;
  /** Who merged it, once merged. */
  mergedBy?: string;
  /** The logins asked to review it. */
  reviewRequests?: Array<string>;
  labels?: Array<string>;
  /** Labels and review requests on its timeline, oldest first. */
  events?: Array<FakeEvent>;
}

export type FakeEvent = {
  readonly id: string;
  readonly by: string;
  readonly createdAt: string;
} & (
  | { readonly type: "LABELED_EVENT"; readonly label: string }
  | {
      readonly type: "REVIEW_REQUESTED_EVENT";
      readonly reviewer: { readonly login: string } | { readonly slug: string };
    }
);

export interface FakeRelease {
  readonly id: string;
  readonly tagName: string;
  readonly author: string;
  readonly isDraft?: boolean;
  readonly publishedAt: string | null;
  readonly notes?: string;
}

/** The commit a branch points at, with the state of its checks. */
export interface FakeTip {
  readonly oid: string;
  readonly committedDate: string;
  readonly checks?: "SUCCESS" | "FAILURE" | "PENDING";
}

export interface FakeIssueComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface FakeIssue {
  readonly number: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  stateReason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | "REOPENED" | null;
  readonly author: string;
  labels: Array<string>;
  assignees: Array<string>;
  comments: Array<FakeIssueComment>;
  readonly createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Timeline nodes as GitHub's GraphQL returns them. */
  timeline?: Array<Record<string, unknown>>;
  /** Labels put on it, oldest first. */
  events?: Array<FakeEvent>;
}

export interface FakeRepository {
  owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly pulls: Array<FakePull>;
  readonly issues: Array<FakeIssue>;
  readonly artifacts: Array<FakeArtifact>;
  /** The merge methods its settings allow. */
  readonly mergeMethods: ReadonlyArray<"merge" | "squash" | "rebase">;
  /** The labels issues may take, beside those they carry. */
  readonly labels: Array<string>;
  readonly releases: Array<FakeRelease>;
  /** Where each branch points, by name. */
  readonly tips: Map<string, FakeTip>;
  /** The checks of commits, by the commit. */
  readonly commitChecks: Map<string, Array<FakeCheck>>;
  /** The bare repository Git pushes to for it, which then has the tags and branches it knows. */
  bare?: string;
  /** The only logins that can see a private repository; everyone else gets it as missing. */
  readonly members?: ReadonlyArray<string>;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  /** The bearer token the request carried. */
  readonly token: string | null;
  readonly operations: ReadonlyArray<string>;
  /** A GraphQL request's variables. */
  readonly variables?: Readonly<Record<string, unknown>>;
}

type Value =
  | { readonly kind: "variable"; readonly name: string }
  | { readonly kind: "literal"; readonly value: unknown };

interface Directive {
  readonly name: string;
  readonly args: Record<string, Value>;
}

type Selection =
  | {
      readonly kind: "field";
      readonly name: string;
      readonly alias: string;
      readonly args: Record<string, Value>;
      readonly directives: ReadonlyArray<Directive>;
      readonly selections: ReadonlyArray<Selection> | null;
    }
  | {
      readonly kind: "spread";
      readonly name: string;
      readonly directives: ReadonlyArray<Directive>;
    }
  | {
      readonly kind: "inline";
      readonly on: string | null;
      readonly directives: ReadonlyArray<Directive>;
      readonly selections: ReadonlyArray<Selection>;
    };

interface Document {
  readonly operations: ReadonlyArray<{
    readonly name: string;
    readonly selections: ReadonlyArray<Selection>;
  }>;
  readonly fragments: ReadonlyMap<
    string,
    { readonly on: string; readonly selections: ReadonlyArray<Selection> }
  >;
}

const tokenize = (source: string) => {
  const tokens: Array<string> = [];
  const pattern =
    /\s+|,|#[^\n]*|(\.\.\.)|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?)|([_A-Za-z][_0-9A-Za-z]*)|([{}()[\]:!$@=])/gy;
  let match: RegExpExecArray | null;
  while (pattern.lastIndex < source.length && (match = pattern.exec(source)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (token !== undefined) tokens.push(token);
  }
  return tokens;
};

const literal = (each: Value) => (each.kind === "literal" ? each.value : { $: each.name });

const parse = (source: string): Document => {
  const tokens = tokenize(source);
  let at = 0;
  const peek = () => tokens[at];
  const next = () => tokens[at++] ?? "";
  const expect = (token: string) => {
    const got = next();
    if (got !== token) throw new Error(`fake GitHub: expected ${token}, got ${got}`);
  };
  const value = (): Value => {
    const token = next();
    if (token === "$") return { kind: "variable", name: next() };
    if (token === "[") {
      const items: Array<unknown> = [];
      while (peek() !== "]") items.push(literal(value()));
      next();
      return { kind: "literal", value: items };
    }
    if (token === "{") {
      const fields: Record<string, unknown> = {};
      while (peek() !== "}") {
        const name = next();
        expect(":");
        fields[name] = literal(value());
      }
      next();
      return { kind: "literal", value: fields };
    }
    if (token.startsWith('"')) return { kind: "literal", value: JSON.parse(token) };
    if (/^-?\d/.test(token)) return { kind: "literal", value: Number(token) };
    if (token === "true" || token === "false") return { kind: "literal", value: token === "true" };
    if (token === "null") return { kind: "literal", value: null };
    return { kind: "literal", value: token };
  };
  const args = () => {
    const result: Record<string, Value> = {};
    if (peek() !== "(") return result;
    next();
    while (peek() !== ")") {
      const name = next();
      expect(":");
      result[name] = value();
    }
    next();
    return result;
  };
  const directives = () => {
    const result: Array<Directive> = [];
    while (peek() === "@") {
      next();
      result.push({ name: next(), args: args() });
    }
    return result;
  };
  const type = () => {
    if (peek() === "[") {
      next();
      type();
      expect("]");
    } else next();
    if (peek() === "!") next();
  };
  const selections = (): Array<Selection> => {
    expect("{");
    const result: Array<Selection> = [];
    while (peek() !== "}") {
      if (peek() === "...") {
        next();
        if (peek() === "on") {
          next();
          const on = next();
          result.push({ kind: "inline", on, directives: directives(), selections: selections() });
        } else if (peek() === "@" || peek() === "{") {
          result.push({
            kind: "inline",
            on: null,
            directives: directives(),
            selections: selections(),
          });
        } else {
          result.push({ kind: "spread", name: next(), directives: directives() });
        }
        continue;
      }
      let name = next();
      let alias = name;
      if (peek() === ":") {
        next();
        name = next();
      }
      const fieldArgs = args();
      const fieldDirectives = directives();
      result.push({
        kind: "field",
        name,
        alias,
        args: fieldArgs,
        directives: fieldDirectives,
        selections: peek() === "{" ? selections() : null,
      });
    }
    next();
    return result;
  };
  const operations: Array<{ name: string; selections: ReadonlyArray<Selection> }> = [];
  const fragments = new Map<string, { on: string; selections: ReadonlyArray<Selection> }>();
  while (at < tokens.length) {
    if (peek() === "{") {
      operations.push({ name: "", selections: selections() });
      continue;
    }
    const keyword = next();
    if (keyword === "fragment") {
      const name = next();
      expect("on");
      const on = next();
      directives();
      fragments.set(name, { on, selections: selections() });
      continue;
    }
    const name = peek() === "(" || peek() === "{" || peek() === "@" ? "" : next();
    if (peek() === "(") {
      next();
      while (peek() !== ")") {
        expect("$");
        next();
        expect(":");
        type();
        if (peek() === "=") {
          next();
          value();
        }
        directives();
      }
      next();
    }
    directives();
    operations.push({ name, selections: selections() });
  }
  return { operations, fragments };
};

const CONCRETE = new Set([
  "User",
  "Bot",
  "Team",
  "Organization",
  "Mannequin",
  "StatusContext",
  "CheckRun",
  "PullRequest",
  "Issue",
  "ReviewDismissedEvent",
  "RemovedFromMergeQueueEvent",
]);

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const merge = (into: Node, from: Node) => {
  for (const [key, value] of Object.entries(from)) {
    const existing = into[key];
    if (isNode(existing) && isNode(value)) merge(existing, value);
    else if (Array.isArray(existing) && Array.isArray(value)) {
      into[key] = existing.map((item, index) =>
        isNode(item) && isNode(value[index]) ? merge(item, value[index]) : item,
      );
    } else into[key] = value;
  }
  return into;
};

const TYPENAME = "__typename";

const inputOf = (args: Node) => (isNode(args.input) ? args.input : {});

const matches = (node: Node, on: string | null) =>
  on === null || !CONCRETE.has(on) || node[TYPENAME] === on;

const execute = (document: Document, variables: Record<string, unknown>) => {
  const resolveValue = (each: Value): unknown => {
    if (each.kind === "variable") return variables[each.name] ?? null;
    const unwrap = (raw: unknown): unknown =>
      Array.isArray(raw)
        ? raw.map(unwrap)
        : isNode(raw)
          ? "$" in raw && typeof raw.$ === "string"
            ? (variables[raw.$] ?? null)
            : Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, unwrap(item)]))
          : raw;
    return unwrap(each.value);
  };
  const included = (directives: ReadonlyArray<Directive>) =>
    directives.every((directive) => {
      const condition = directive.args.if === undefined ? true : resolveValue(directive.args.if);
      if (directive.name === "include") return condition === true;
      if (directive.name === "skip") return condition !== true;
      return true;
    });
  const select = (node: Node, selections: ReadonlyArray<Selection>): Node => {
    const result: Node = {};
    for (const selection of selections) {
      if (!included(selection.directives)) continue;
      if (selection.kind === "field") {
        if (selection.name === TYPENAME) {
          result[selection.alias] = node[TYPENAME] ?? null;
          continue;
        }
        const args = Object.fromEntries(
          Object.entries(selection.args).map(([name, each]) => [name, resolveValue(each)]),
        );
        const raw = node[selection.name];
        const found = typeof raw === "function" ? (raw as (args: Node) => unknown)(args) : raw;
        const complete = (value: unknown): unknown =>
          value === undefined || value === null
            ? null
            : Array.isArray(value)
              ? value.map(complete)
              : selection.selections !== null && isNode(value)
                ? select(value, selection.selections)
                : value;
        const completed = complete(found);
        const existing = result[selection.alias];
        result[selection.alias] =
          isNode(existing) && isNode(completed) ? merge(existing, completed) : completed;
        continue;
      }
      const fragment =
        selection.kind === "spread"
          ? document.fragments.get(selection.name)
          : { on: selection.on, selections: selection.selections };
      if (fragment !== undefined && matches(node, fragment.on)) {
        merge(result, select(node, fragment.selections));
      }
    }
    return result;
  };
  return select;
};

const connection = <A>(nodes: ReadonlyArray<A>) => ({
  nodes,
  totalCount: nodes.length,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const countsBy = (states: ReadonlyArray<string>) =>
  [...new Set(states)].map((state) => ({
    state,
    count: states.filter((each) => each === state).length,
  }));

/** A workflow run holds many jobs, so its id is never one of theirs. */
const runOf = (check: FakeCheck) => 50_000_000 + check.job;

/** One page of `nodes` as GitHub pages a connection: `first` after a cursor, or `last` before one. */
const page = <A>(nodes: ReadonlyArray<A>, args: Record<string, unknown>) => {
  const backward = typeof args.last === "number";
  const end = backward
    ? typeof args.before === "string"
      ? Number(args.before)
      : nodes.length
    : Math.min(
        nodes.length,
        (typeof args.after === "string" ? Number(args.after) : 0) +
          (typeof args.first === "number" ? args.first : 100),
      );
  const start = backward
    ? Math.max(0, end - Number(args.last))
    : typeof args.after === "string"
      ? Number(args.after)
      : 0;
  return {
    nodes: nodes.slice(start, end),
    totalCount: nodes.length,
    pageInfo: {
      hasNextPage: end < nodes.length,
      endCursor: end < nodes.length ? String(end) : null,
      hasPreviousPage: start > 0,
      startCursor: start > 0 ? String(start) : null,
    },
  };
};

/** Whether an issue's body or a comment on it mentions `login`. */
const mentions = (issue: FakeIssue, login: string) =>
  [issue.body, ...issue.comments.map((comment) => comment.body)].some((text) =>
    new RegExp(`@${login}\\b`, "i").test(text),
  );

/** A search term's value, without the quotes GitHub's search syntax may put around it. */
const unquote = (value: string) => (value.startsWith('"') ? String(JSON.parse(value)) : value);

const user = (login: string) => ({
  __typename: "User",
  login,
  name: null,
  avatarUrl: `https://avatars.example.invalid/${login}`,
  id: `U_${login}`,
  databaseId: login.length,
});

const noReactions: ReadonlyArray<never> = [];

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "4999",
    "x-ratelimit-used": "1",
    "x-ratelimit-reset": "4102444800",
    "x-ratelimit-resource": "core",
  });
  response.end(JSON.stringify(body));
};

const tipNode = (tip: FakeTip | undefined) =>
  tip === undefined
    ? null
    : {
        __typename: "Commit",
        oid: tip.oid,
        committedDate: tip.committedDate,
        statusCheckRollup: tip.checks === undefined ? null : { state: tip.checks },
      };

const timelineOf = (
  all: ReadonlyArray<FakeEvent> = [],
  { itemTypes, last }: Record<string, unknown>,
) => {
  const wanted = Array.isArray(itemTypes) ? itemTypes : [];
  const events = all.filter(({ type }) => wanted.includes(type));
  return {
    ...connection(
      events.slice(typeof last === "number" ? -last : 0).map((event) => ({
        id: event.id,
        createdAt: event.createdAt,
        actor: user(event.by),
        ...(event.type === "LABELED_EVENT"
          ? { label: { name: event.label } }
          : {
              requestedReviewer:
                "slug" in event.reviewer
                  ? { __typename: "Team", slug: event.reviewer.slug }
                  : user(event.reviewer.login),
            }),
      })),
    ),
    filteredCount: events.length,
  };
};

export const makeFakeGitHub = async () => {
  const repositories = new Map<string, FakeRepository>();
  const moved = new Map<string, FakeRepository>();
  const requests: Array<FakeRequest> = [];
  const viewers = new Map<string, string>();
  const limited = new Set<string>();
  const pictures = new Map<string, Buffer>();
  const merges: Array<{ number: number; method: string; by: string }> = [];
  const reviewSubmissions: Array<FakeReviewSubmission> = [];
  const reruns: Array<{ job: number; by: string }> = [];
  let nextNumber = 1;

  const repositoryOf = (owner: unknown, name: unknown, viewer: string) => {
    const key = `${String(owner)}/${String(name)}`.toLowerCase();
    const found = repositories.get(key) ?? moved.get(key);
    return found?.members === undefined || found.members.includes(viewer) ? found : undefined;
  };

  const checkNode = (pull: FakePull, check: FakeCheck, repository: FakeRepository) => ({
    __typename: "CheckRun",
    id: `CR_${check.job}`,
    name: check.name,
    status: check.status,
    conclusion: check.conclusion,
    startedAt: pull.createdAt,
    completedAt: check.status === "COMPLETED" ? pull.updatedAt : null,
    detailsUrl: `https://github.com/${repository.owner}/${repository.name}/actions/runs/${runOf(check)}/job/${check.job}`,
    isRequired: false,
    checkSuite: {
      workflowRun: {
        event: "pull_request",
        runNumber: check.job,
        workflow: { id: "W_1", name: "CI" },
      },
    },
  });

  const threadComments =
    (repository: FakeRepository, pull: FakePull, thread: FakeThread) => (args: Node) =>
      page(
        thread.comments.map((comment) => ({
          id: comment.id,
          author: user(comment.author),
          body: comment.body,
          createdAt: comment.createdAt ?? pull.updatedAt,
          lastEditedAt: null,
          url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}#${comment.id}`,
          isMinimized: false,
          pullRequestReview: null,
          reactionGroups: noReactions,
        })),
        args,
      );

  const pullNode = (repository: FakeRepository, pull: FakePull, viewer: string) => ({
    __typename: "PullRequest",
    id: `PR_${repository.name}_${pull.number}`,
    number: pull.number,
    title: pull.title,
    url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}`,
    body: pull.body,
    state: pull.state,
    isDraft: pull.isDraft,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    mergeQueueEntry: null,
    reviewDecision: pull.reviews.some((review) => review.state === "CHANGES_REQUESTED")
      ? "CHANGES_REQUESTED"
      : pull.reviews.some((review) => review.state === "APPROVED")
        ? "APPROVED"
        : "REVIEW_REQUIRED",
    additions: 3,
    deletions: 1,
    changedFiles: 1,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    mergedAt: pull.state === "MERGED" ? pull.updatedAt : null,
    closedAt: pull.state === "OPEN" ? null : pull.updatedAt,
    mergeCommit: null,
    mergedBy: pull.mergedBy === undefined ? null : user(pull.mergedBy),
    headRefName: pull.head,
    baseRefName: pull.base,
    headRefOid: pull.headSha,
    isCrossRepository: pull.fork !== undefined,
    maintainerCanModify: true,
    headRepositoryOwner: { __typename: "User", login: repository.owner },
    headRepository: {
      name: repository.name,
      nameWithOwner: `${pull.fork ?? repository.owner}/${repository.name}`,
      viewerPermission: "WRITE",
    },
    headRef: { id: `REF_${pull.head}` },
    repository: { nameWithOwner: `${repository.owner}/${repository.name}` },
    baseRef: { compare: { behindBy: 0 } },
    author: user(pull.author),
    autoMergeRequest: null,
    timelineItems: (args: Node) => timelineOf(pull.events, args),
    viewerCanUpdate: true,
    viewerDidAuthor: pull.author === viewer,
    viewerCanUpdateBranch: false,
    reviewRequests: connection(
      (pull.reviewRequests ?? []).map((login) => ({ requestedReviewer: user(login) })),
    ),
    labels: connection(
      (pull.labels ?? []).map((name) => ({ __typename: "Label", name, color: "ededed" })),
    ),
    reactionGroups: noReactions,
    commits: connection([
      {
        commit: {
          id: `C_${pull.headSha}`,
          oid: pull.headSha,
          messageHeadline: pull.title,
          committedDate: pull.updatedAt,
          parents: { totalCount: 1 },
          authors: connection([
            {
              name: pull.author,
              email: null,
              avatarUrl: `https://avatars.example.invalid/${pull.author}`,
              user: { login: pull.author },
            },
          ]),
          statusCheckRollup: {
            state: pull.checks.some((check) => check.conclusion === "FAILURE")
              ? "FAILURE"
              : pull.checks.some((check) => check.status !== "COMPLETED")
                ? "PENDING"
                : "SUCCESS",
            contexts: {
              ...connection(pull.checks.map((check) => checkNode(pull, check, repository))),
              checkRunCountsByState: countsBy(
                pull.checks.map((check) => check.conclusion ?? check.status),
              ),
              statusContextCountsByState: [],
            },
          },
        },
      },
    ]),
    comments: connection(
      pull.comments.map((comment) => ({
        id: comment.id,
        body: comment.body,
        createdAt: comment.createdAt,
        lastEditedAt: null,
        url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}#issuecomment-${comment.id}`,
        isMinimized: false,
        author: user(comment.author),
        reactionGroups: noReactions,
      })),
    ),
    reviews: connection(
      pull.reviews.map((review) => ({
        id: review.id,
        body: review.body,
        state: review.state,
        submittedAt: review.submittedAt ?? pull.updatedAt,
        lastEditedAt: null,
        url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}#${review.id}`,
        isMinimized: false,
        author: user(review.author),
        reactionGroups: noReactions,
      })),
    ),
    latestReviews: connection(
      pull.reviews.map((review) => ({
        state: review.state,
        isMinimized: false,
        author: user(review.author),
      })),
    ),
    reviewThreads: connection(
      pull.threads.map((thread) => ({
        id: thread.id,
        isResolved: thread.resolved,
        isOutdated: false,
        path: thread.path,
        line: thread.line,
        diffSide: "RIGHT",
        comments: threadComments(repository, pull, thread),
      })),
    ),
  });

  const issueUrl = (repository: FakeRepository, issue: FakeIssue) =>
    `https://github.com/${repository.owner}/${repository.name}/issues/${issue.number}`;

  const issueNode = (repository: FakeRepository, issue: FakeIssue) => ({
    __typename: "Issue",
    id: `I_${repository.name}_${issue.number}`,
    number: issue.number,
    title: issue.title,
    url: issueUrl(repository, issue),
    state: issue.state,
    stateReason: issue.stateReason,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
    author: user(issue.author),
    body: issue.body,
    viewerCanUpdate: true,
    viewerCanClose: true,
    viewerCanReopen: true,
    viewerCanSetStatus: false,
    status: null,
    reactionGroups: noReactions,
    assignees: (args: Node) => page(issue.assignees.map(user), args),
    labels: (args: Node) =>
      page(
        issue.labels.map((name) => ({ __typename: "Label", name, color: "ededed" })),
        args,
      ),
    comments: (args: Node) =>
      page(
        issue.comments.map((comment) => ({
          __typename: "IssueComment",
          isMinimized: false,
          id: comment.id,
          author: user(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
          url: `${issueUrl(repository, issue)}#issuecomment-${comment.id}`,
          reactionGroups: noReactions,
        })),
        args,
      ),
    closedByPullRequestsReferences: connection([]),
    timelineItems: (args: Node) =>
      issue.timeline === undefined ? timelineOf(issue.events, args) : connection(issue.timeline),
  });

  /**
   * The repositories a search names, refused whole when the viewer cannot see one, as GitHub refuses it.
   * A moved one's old name finds nothing, though every other request follows it.
   */
  const searchedBy = (viewer: string, terms: ReadonlyArray<string>) => {
    const named = terms.filter((term) => term.startsWith("repo:"));
    return (named.length === 0 ? ["repo:"] : named).flatMap((term) => {
      if (moved.has(term.slice(5).toLowerCase())) return [];
      const [owner, name] = term.slice(5).split("/");
      const repository = repositoryOf(owner, name, viewer);
      if (repository === undefined) {
        throw new Error(
          "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.",
        );
      }
      return repository;
    });
  };

  /** GitHub's issue search over the repositories it names: states, involvement, labels and quoted words. */
  const searchIssues = (viewer: string, terms: ReadonlyArray<string>, args: Node) => {
    const searched = searchedBy(viewer, terms);
    const qualifier = (prefix: string) =>
      terms
        .filter((term) => term.startsWith(prefix))
        .map((term) => unquote(term.slice(prefix.length)));
    const words = terms.filter((term) => term.startsWith('"')).map(unquote);
    const issues = searched
      .flatMap((repository) => repository.issues.map((issue) => ({ repository, issue })))
      .filter(({ issue }) =>
        terms.includes("is:open")
          ? issue.state === "OPEN"
          : terms.includes("is:closed")
            ? issue.state === "CLOSED"
            : true,
      )
      .filter(({ issue }) => qualifier("label:").every((label) => issue.labels.includes(label)))
      .filter(({ issue }) =>
        qualifier("assignee:").every((login) => issue.assignees.includes(login)),
      )
      .filter(({ issue }) => qualifier("author:").every((login) => issue.author === login))
      .filter(({ issue }) => qualifier("mentions:").every((login) => mentions(issue, login)))
      .filter(({ issue }) =>
        words.every((word) =>
          `${issue.title}\n${issue.body}`.toLowerCase().includes(word.toLowerCase()),
        ),
      )
      .toSorted(
        (a, b) =>
          b.issue.updatedAt.localeCompare(a.issue.updatedAt) || b.issue.number - a.issue.number,
      );
    return page(
      issues.map(({ repository, issue }) => issueNode(repository, issue)),
      args,
    );
  };

  /** The pull request a GraphQL node id names, among those `viewer` can see. */
  const pullById = (id: unknown, viewer: string) => {
    for (const repository of repositories.values()) {
      if (repositoryOf(repository.owner, repository.name, viewer) === undefined) continue;
      for (const pull of repository.pulls) {
        if (`PR_${repository.name}_${pull.number}` === id) return { repository, pull };
      }
    }
    return undefined;
  };
  const threadById = (id: unknown, viewer: string) => {
    for (const repository of repositories.values()) {
      if (repositoryOf(repository.owner, repository.name, viewer) === undefined) continue;
      for (const pull of repository.pulls) {
        const thread = pull.threads.find((each) => each.id === id);
        if (thread !== undefined) return { pull, thread };
      }
    }
    return undefined;
  };
  const mutations = (viewer: string) => ({
    mergePullRequest: (args: Node) => {
      const input = inputOf(args);
      const found = pullById(input.pullRequestId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequest.");
      if (found.pull.state !== "OPEN") throw new Error("Pull request is not open.");
      if (
        typeof input.expectedHeadOid === "string" &&
        input.expectedHeadOid !== found.pull.headSha
      ) {
        throw new Error("Head branch was modified. Review and try the merge again.");
      }
      found.pull.state = "MERGED";
      found.pull.mergedBy = viewer;
      found.pull.updatedAt = new Date().toISOString();
      merges.push({ number: found.pull.number, method: String(input.mergeMethod), by: viewer });
      return { pullRequest: pullNode(found.repository, found.pull, viewer) };
    },
    addPullRequestReviewThreadReply: (args: Node) => {
      const input = inputOf(args);
      const found = threadById(input.pullRequestReviewThreadId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequestReviewThread.");
      const comment = { id: `C_reply_${nextNumber++}`, author: viewer, body: String(input.body) };
      found.thread.comments = [...found.thread.comments, comment];
      found.pull.updatedAt = new Date().toISOString();
      return { comment: { id: comment.id } };
    },
    addComment: (args: Node) => {
      const input = inputOf(args);
      const found = pullById(input.subjectId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a node with that id.");
      const now = new Date().toISOString();
      found.pull.comments.push({
        id: `IC_${nextNumber++}`,
        author: viewer,
        body: String(input.body),
        createdAt: now,
      });
      found.pull.updatedAt = now;
      return { clientMutationId: null };
    },
    markPullRequestReadyForReview: (args: Node) => {
      const found = pullById(inputOf(args).pullRequestId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequest.");
      found.pull.isDraft = false;
      found.pull.updatedAt = new Date().toISOString();
      return { pullRequest: pullNode(found.repository, found.pull, viewer) };
    },
    convertPullRequestToDraft: (args: Node) => {
      const found = pullById(inputOf(args).pullRequestId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequest.");
      found.pull.isDraft = true;
      found.pull.updatedAt = new Date().toISOString();
      return { pullRequest: pullNode(found.repository, found.pull, viewer) };
    },
    resolveReviewThread: (args: Node) => {
      const found = threadById(inputOf(args).threadId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequestReviewThread.");
      found.thread.resolved = true;
      return { thread: { isResolved: true } };
    },
    unresolveReviewThread: (args: Node) => {
      const found = threadById(inputOf(args).threadId, viewer);
      if (found === undefined) throw new Error("Could not resolve to a PullRequestReviewThread.");
      found.thread.resolved = false;
      return { thread: { isResolved: false } };
    },
  });

  const search = (viewer: string, args: Node) => {
    const { first } = args;
    const terms: ReadonlyArray<string> =
      String(args.query ?? args.q ?? "").match(/(?:[^\s"]+|"(?:\\.|[^"\\])*")+/g) ?? [];
    if (terms.includes("is:issue")) return searchIssues(viewer, terms, args);
    const searched = searchedBy(viewer, terms);
    const author = terms.find((term) => term.startsWith("author:"))?.slice(7);
    const reviewer = terms.find((term) => term.startsWith("review-requested:"))?.slice(17);
    const states = terms.flatMap((term) =>
      term === "is:open"
        ? ["OPEN"]
        : term === "is:closed"
          ? ["CLOSED", "MERGED"]
          : term === "is:merged"
            ? ["MERGED"]
            : [],
    );
    const pulls = searched
      .flatMap((repository) => repository.pulls.map((pull) => ({ repository, pull })))
      .filter(({ pull }) => states.length === 0 || states.includes(pull.state))
      .filter(({ pull }) => author === undefined || pull.author === author)
      .filter(
        ({ pull }) => reviewer === undefined || (pull.reviewRequests ?? []).includes(reviewer),
      )
      .toSorted(
        (a, b) => b.pull.updatedAt.localeCompare(a.pull.updatedAt) || b.pull.number - a.pull.number,
      )
      .slice(0, typeof first === "number" ? first : 100);
    return connection(pulls.map(({ repository, pull }) => pullNode(repository, pull, viewer)));
  };

  const root = (viewer: string) => ({
    ...mutations(viewer),
    viewer: user(viewer),
    nodes: ({ ids }: Node) =>
      (ids as ReadonlyArray<string>).map((id) => {
        const pull = [...repositories.values()]
          .filter((each) => repositoryOf(each.owner, each.name, viewer) !== undefined)
          .flatMap((each) => each.pulls)
          .find((each) => `C_${each.headSha}` === id);
        return pull === undefined
          ? null
          : {
              __typename: "Commit",
              oid: pull.headSha,
              additions: 3,
              deletions: 1,
              changedFilesIfAvailable: 1,
            };
      }),
    node: ({ id }: Node) => {
      const pull = pullById(id, viewer);
      if (pull !== undefined) return pullNode(pull.repository, pull.pull, viewer);
      const thread = threadById(id, viewer);
      if (thread === undefined) return null;
      const repository = [...repositories.values()].find((each) =>
        each.pulls.includes(thread.pull),
      );
      if (repository === undefined) return null;
      return {
        __typename: "PullRequestReviewThread",
        id: thread.thread.id,
        pullRequest: { id: `PR_${repository.name}_${thread.pull.number}` },
        comments: threadComments(repository, thread.pull, thread.thread),
      };
    },
    search: (args: Node) => search(viewer, args),
    rateLimit: { remaining: 4_999, limit: 5_000, resetAt: "2099-01-01T00:00:00Z", cost: 1 },
    repository: ({ owner, name }: Node) => {
      const repository = repositoryOf(owner, name, viewer);
      if (repository === undefined) return null;
      const states = (args: Node) =>
        Array.isArray(args.states) && args.states.length > 0
          ? (args.states as ReadonlyArray<string>)
          : ["OPEN", "CLOSED", "MERGED"];
      return {
        __typename: "Repository",
        id: `R_${repository.name}`,
        name: repository.name,
        nameWithOwner: `${repository.owner}/${repository.name}`,
        mergeCommitAllowed: repository.mergeMethods.includes("merge"),
        squashMergeAllowed: repository.mergeMethods.includes("squash"),
        rebaseMergeAllowed: repository.mergeMethods.includes("rebase"),
        autoMergeAllowed: false,
        viewerPermission: "WRITE",
        defaultBranchRef: {
          name: repository.defaultBranch,
          target: tipNode(repository.tips.get(repository.defaultBranch)),
        },
        ref: ({ qualifiedName }: Node) => {
          const branch = String(qualifiedName).replace("refs/heads/", "");
          const tip = repository.tips.get(branch);
          return tip === undefined ? null : { name: branch, target: tipNode(tip) };
        },
        refs: (args: Node) =>
          page(
            [...repository.tips.keys()].map((branch) => ({ name: branch })),
            args,
          ),
        releases: (args: Node) =>
          page(
            repository.releases.toReversed().map((release) => ({
              ...release,
              name: release.tagName,
              url: `https://github.com/${repository.owner}/${repository.name}/releases/tag/${release.tagName}`,
              isDraft: release.isDraft ?? false,
              isPrerelease: false,
              author: user(release.author),
            })),
            args,
          ),
        issues: (args: Node) =>
          page(
            repository.issues
              .toSorted((a, b) => b.number - a.number)
              .map((issue) => issueNode(repository, issue)),
            args,
          ),
        planningStatuses: connection([]),
        labels: (args: Node) =>
          page(
            [
              ...new Set([
                ...repository.labels,
                ...repository.issues.flatMap((issue) => issue.labels),
              ]),
            ].map((title) => ({
              __typename: "Label",
              name: title,
              color: "ededed",
              description: null,
            })),
            args,
          ),
        assignableUsers: (args: Node) =>
          page((repository.members ?? [...new Set(viewers.values())]).map(user), args),
        issue: ({ number }: Node) => {
          const issue = repository.issues.find((each) => each.number === number);
          return issue === undefined ? null : issueNode(repository, issue);
        },
        pullRequest: ({ number }: Node) => {
          const pull = repository.pulls.find((each) => each.number === number);
          return pull === undefined ? null : pullNode(repository, pull, viewer);
        },
        pullRequests: (args: Node) => {
          const wanted = states(args);
          const pulls = repository.pulls
            .filter((pull) => wanted.includes(pull.state))
            .filter((pull) => args.headRefName == null || pull.head === args.headRefName)
            .toSorted((a, b) => b.number - a.number)
            .slice(0, typeof args.first === "number" ? args.first : 100)
            .map((pull) => pullNode(repository, pull, viewer));
          return connection(pulls);
        },
      };
    },
  });

  const refIn = ({ bare }: FakeRepository, ref: string) => {
    if (bare === undefined) return undefined;
    const found = NodeChildProcess.spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/${ref}^{commit}`],
      { cwd: bare, encoding: "utf8" },
    );
    return found.status === 0 ? found.stdout.trim() : undefined;
  };
  const releaseNode = (repository: FakeRepository, { tagName, notes }: FakeRelease) => ({
    tag_name: tagName,
    body: notes ?? "",
    html_url: `https://github.com/${repository.owner}/${repository.name}/releases/tag/${tagName}`,
  });

  const rest = (
    method: string,
    path: string,
    body: Node,
    viewer: string,
    response: NodeHttp.ServerResponse,
    query: URLSearchParams,
    accept: string | undefined,
  ) => {
    if (method === "GET" && path === "/user") return json(response, 200, { login: viewer, id: 1 });
    if (method === "GET" && path === "/user/repos") {
      const visible = [...repositories.values()]
        .filter((each) => each.members === undefined || each.members.includes(viewer))
        .map((each) => ({
          id: each.name.length,
          name: each.name,
          full_name: `${each.owner}/${each.name}`,
          description: null,
          private: each.members !== undefined,
          default_branch: each.defaultBranch,
          owner: { login: each.owner },
        }));
      return json(response, 200, visible);
    }
    const repo = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    const repository = repo === null ? undefined : repositoryOf(repo[1], repo[2], viewer);
    if (repo === null || repository === undefined) {
      return json(response, 404, { message: "Not Found" });
    }
    const below = repo[3] ?? "";
    if (method === "GET" && below === "") {
      return json(response, 200, {
        id: repository.name.length,
        name: repository.name,
        full_name: `${repository.owner}/${repository.name}`,
        html_url: `https://github.com/${repository.owner}/${repository.name}`,
        ssh_url: `git@github.com:${repository.owner}/${repository.name}.git`,
        clone_url: `https://github.com/${repository.owner}/${repository.name}.git`,
        default_branch: repository.defaultBranch,
        private: repository.members !== undefined,
        owner: { login: repository.owner },
      });
    }
    if (method === "POST" && below === "/pulls") {
      if (repository.pulls.some((pull) => pull.head === body.head && pull.state === "OPEN")) {
        return json(response, 422, {
          message: "Validation Failed",
          errors: [
            {
              message: `A pull request already exists for ${repository.owner}:${String(body.head)}.`,
            },
          ],
        });
      }
      const now = new Date().toISOString();
      const pull: FakePull = {
        number: nextNumber++,
        title: String(body.title),
        body: String(body.body ?? ""),
        state: "OPEN",
        isDraft: body.draft === true,
        head: String(body.head),
        base: String(body.base),
        headSha: refIn(repository, `heads/${String(body.head)}`) ?? "0".repeat(40),
        author: viewer,
        createdAt: now,
        updatedAt: now,
        checks: [],
        reviews: [],
        threads: [],
        files: [],
        comments: [],
      };
      repository.pulls.push(pull);
      return json(response, 201, {
        number: pull.number,
        html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}`,
        title: pull.title,
        state: "open",
        draft: pull.isDraft,
        merged_at: null,
        closed_at: null,
        updated_at: now,
        base: { ref: pull.base, repo: { full_name: `${repository.owner}/${repository.name}` } },
        head: {
          ref: pull.head,
          sha: pull.headSha,
          repo: {
            full_name: `${repository.owner}/${repository.name}`,
            name: repository.name,
            owner: { login: repository.owner, type: "User" },
          },
        },
      });
    }
    if (method === "POST" && below === "/issues") {
      const now = new Date().toISOString();
      const issue: FakeIssue = {
        number: nextNumber++,
        title: String(body.title),
        body: String(body.body ?? ""),
        state: "OPEN",
        stateReason: null,
        author: viewer,
        labels: Array.isArray(body.labels) ? body.labels.map(String) : [],
        assignees: Array.isArray(body.assignees) ? body.assignees.map(String) : [],
        comments: [],
        createdAt: now,
        updatedAt: now,
        closedAt: null,
      };
      repository.issues.push(issue);
      return json(response, 201, {
        number: issue.number,
        html_url: issueUrl(repository, issue),
      });
    }
    const pullPath = /^\/pulls\/(\d+)(?:\/(reviews|files))?$/.exec(below);
    const reviewed = repository.pulls.find((each) => String(each.number) === pullPath?.[1]);
    if (pullPath !== null && reviewed === undefined) {
      return json(response, 404, { message: "Not Found" });
    }
    if (method === "PATCH" && reviewed !== undefined && pullPath?.[2] === undefined) {
      if (body.base === reviewed.head) {
        return json(response, 422, {
          message: "Validation Failed",
          errors: [{ message: "Cannot change the base branch to the head branch." }],
        });
      }
      if (typeof body.title === "string") reviewed.title = body.title;
      if (typeof body.body === "string") reviewed.body = body.body;
      if (typeof body.base === "string") reviewed.base = body.base;
      reviewed.updatedAt = new Date().toISOString();
      return json(response, 200, { number: reviewed.number });
    }
    if (method === "GET" && reviewed !== undefined && pullPath?.[2] === undefined) {
      if (accept !== "application/vnd.github.diff") {
        return json(response, 404, { message: `fake GitHub has no ${method} ${path} as JSON` });
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(
        reviewed.files
          .map((file) => {
            const from = file.previous_filename ?? file.filename;
            return [
              `diff --git a/${from} b/${file.filename}`,
              ...(file.status === "added" ? ["new file mode 100644"] : []),
              ...(file.status === "removed" ? ["deleted file mode 100644"] : []),
              ...(file.status === "renamed"
                ? [
                    `similarity index ${file.patch === undefined ? 100 : 90}%`,
                    `rename from ${from}`,
                    `rename to ${file.filename}`,
                  ]
                : []),
              ...(file.patch === undefined
                ? file.status === "renamed"
                  ? []
                  : [`Binary files a/${from} and b/${file.filename} differ`]
                : [
                    `--- ${file.status === "added" ? "/dev/null" : `a/${from}`}`,
                    `+++ ${file.status === "removed" ? "/dev/null" : `b/${file.filename}`}`,
                    file.patch,
                  ]),
              "",
            ].join("\n");
          })
          .join(""),
      );
      return;
    }
    if (method === "GET" && reviewed !== undefined && pullPath?.[2] === "files") {
      const perPage = Number(query.get("per_page") ?? 30);
      const start = (Number(query.get("page") ?? 1) - 1) * perPage;
      return json(
        response,
        200,
        reviewed.files.slice(start, start + perPage).map((file) => {
          const lines = (file.patch ?? "").split("\n");
          const additions = lines.filter((line) => line.startsWith("+")).length;
          const deletions = lines.filter((line) => line.startsWith("-")).length;
          return Object.assign({}, file, { additions, deletions, changes: additions + deletions });
        }),
      );
    }
    if (method === "POST" && reviewed !== undefined && pullPath?.[2] === "reviews") {
      if (body.event === "APPROVE" && reviewed.author === viewer) {
        return json(response, 422, {
          message: "Unprocessable Entity",
          errors: ["Can not approve your own pull request"],
          status: "422",
        });
      }
      const comments = Array.isArray(body.comments)
        ? (body.comments as ReadonlyArray<FakeReviewSubmission["comments"][number]>)
        : [];
      const now = new Date().toISOString();
      const id = `R_${nextNumber++}`;
      reviewed.reviews.push({
        id,
        author: viewer,
        state:
          body.event === "APPROVE"
            ? "APPROVED"
            : body.event === "REQUEST_CHANGES"
              ? "CHANGES_REQUESTED"
              : "COMMENTED",
        body: String(body.body ?? ""),
        submittedAt: now,
      });
      for (const comment of comments) {
        reviewed.threads.push({
          id: `T_${nextNumber++}`,
          path: comment.path,
          line: comment.line,
          resolved: false,
          comments: [
            { id: `C_${nextNumber++}`, author: viewer, body: comment.body, createdAt: now },
          ],
        });
      }
      reviewed.updatedAt = now;
      reviewSubmissions.push({
        number: reviewed.number,
        by: viewer,
        event: String(body.event),
        body: String(body.body ?? ""),
        commitId: typeof body.commit_id === "string" ? body.commit_id : null,
        comments,
      });
      return json(response, 200, { id, state: body.event });
    }
    const issuePath = /^\/issues\/(\d+)(\/comments)?$/.exec(below);
    const issue = repository.issues.find((each) => String(each.number) === issuePath?.[1]);
    if (issuePath !== null && issue === undefined) {
      return json(response, 404, { message: "Not Found" });
    }
    if (method === "POST" && issue !== undefined && issuePath?.[2] !== undefined) {
      const comment = {
        id: `IC_${nextNumber++}`,
        author: viewer,
        body: String(body.body),
        createdAt: new Date().toISOString(),
      };
      issue.comments.push(comment);
      issue.updatedAt = comment.createdAt;
      return json(response, 201, { id: comment.id });
    }
    if (method === "PATCH" && issue !== undefined && issuePath?.[2] === undefined) {
      const now = new Date().toISOString();
      if (body.state === "closed") {
        issue.state = "CLOSED";
        issue.stateReason =
          typeof body.state_reason === "string"
            ? (body.state_reason.toUpperCase() as FakeIssue["stateReason"])
            : "COMPLETED";
        issue.closedAt = now;
      } else if (body.state === "open") {
        issue.state = "OPEN";
        issue.stateReason = "REOPENED";
        issue.closedAt = null;
      }
      if (typeof body.title === "string") issue.title = body.title;
      if (typeof body.body === "string") issue.body = body.body;
      if (Array.isArray(body.labels)) issue.labels = body.labels.map(String);
      if (Array.isArray(body.assignees)) issue.assignees = body.assignees.map(String);
      issue.updatedAt = now;
      return json(response, 200, {
        number: issue.number,
        labels: issue.labels.map((name) => ({ name })),
        assignees: issue.assignees.map((login) => ({ login })),
      });
    }
    const commit = /^\/commits\/([0-9a-f]+)\/(check-runs|status)$/.exec(below);
    if (method === "GET" && commit !== null) {
      const checks = repository.commitChecks.get(commit[1] ?? "") ?? [];
      return json(
        response,
        200,
        commit[2] === "status"
          ? { statuses: [] }
          : {
              total_count: checks.length,
              check_runs: checks.map(({ name, status, conclusion, job }) => ({
                id: job,
                name,
                status: status.toLowerCase(),
                conclusion: conclusion?.toLowerCase() ?? null,
                html_url: null,
              })),
            },
      );
    }
    const tagged = /^\/(releases\/tags|git\/ref\/tags)\/(.+)$/.exec(below);
    if (method === "GET" && tagged !== null) {
      const name = decodeURIComponent(tagged[2] ?? "");
      const release = repository.releases.find((each) => each.tagName === name);
      if (tagged[1] === "releases/tags") {
        return release === undefined
          ? json(response, 404, { message: "Not Found" })
          : json(response, 200, releaseNode(repository, release));
      }
      const sha = refIn(repository, `tags/${name}`);
      return sha === undefined
        ? json(response, 404, { message: "Not Found" })
        : json(response, 200, { ref: `refs/tags/${name}`, object: { sha } });
    }
    if (method === "POST" && below === "/releases") {
      const release: FakeRelease = {
        id: `RE_${nextNumber++}`,
        tagName: String(body.tag_name),
        author: viewer,
        publishedAt: new Date().toISOString(),
        notes: String(body.body),
      };
      if (repository.releases.some((each) => each.tagName === release.tagName)) {
        return json(response, 422, {
          message: "Validation Failed",
          errors: [{ resource: "Release", code: "already_exists", field: "tag_name" }],
        });
      }
      repository.releases.push(release);
      return json(response, 201, releaseNode(repository, release));
    }
    if (method === "GET" && below === "/actions/runs") {
      const sha = query.get("head_sha");
      const wanted = query.get("status");
      const runs = new Map(
        repository.artifacts
          .filter(({ run }) => sha === null || run.headSha === sha)
          .filter(() => wanted === null || wanted === "completed" || wanted === "success")
          .map(({ run }) => [run.id, run]),
      );
      return json(response, 200, {
        total_count: runs.size,
        workflow_runs: [...runs.values()]
          .slice(0, Number(query.get("per_page") ?? 30))
          .map((run) => ({
            id: run.id,
            name: run.name,
            head_sha: run.headSha,
            event: "pull_request",
            pull_requests: [],
            html_url: `https://github.com/${repository.owner}/${repository.name}/actions/runs/${run.id}`,
            status: "completed",
            conclusion: "success",
          })),
      });
    }
    const runArtifacts = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(below);
    if (method === "GET" && runArtifacts !== null) {
      const kept = repository.artifacts.filter(({ run }) => String(run.id) === runArtifacts[1]);
      return json(response, 200, {
        total_count: kept.length,
        artifacts: kept.map((artifact) => ({
          id: artifact.id,
          name: artifact.name,
          size_in_bytes: artifact.content.length,
          expired: artifact.expired ?? false,
          created_at: "2026-12-20T10:00:00Z",
          expires_at: "2027-03-20T10:00:00Z",
        })),
      });
    }
    const archive = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(below);
    if (method === "GET" && archive !== null) {
      const artifact = repository.artifacts.find((each) => String(each.id) === archive[1]);
      if (artifact === undefined) return json(response, 404, { message: "Not Found" });
      if (artifact.expired) return json(response, 410, { message: "Artifact has expired" });
      response.writeHead(302, { location: `${storageUrl}/artifacts/${artifact.id}` });
      response.end();
      return;
    }
    const job = /^\/actions\/jobs\/(\d+)(\/rerun)?$/.exec(below);
    if (job !== null) {
      const check = repository.pulls
        .flatMap((pull) => pull.checks)
        .find((each) => String(each.job) === job[1]);
      if (check === undefined) return json(response, 404, { message: "Not Found" });
      if (method === "GET" && job[2] === undefined) {
        return json(response, 200, { id: check.job, run_id: runOf(check) });
      }
      if (method === "POST" && job[2] !== undefined) {
        check.status = "QUEUED";
        check.conclusion = null;
        reruns.push({ job: check.job, by: viewer });
        return json(response, 201, {});
      }
    }
    const logs = /^\/actions\/jobs\/(\d+)\/logs$/.exec(below);
    if (method === "GET" && logs !== null) {
      const check = repository.pulls
        .flatMap((pull) => pull.checks)
        .find((each) => String(each.job) === logs[1]);
      if (check?.log === undefined) return json(response, 404, { message: "Not Found" });
      response.writeHead(302, { location: `${storageUrl}/job-logs/${logs[1]}` });
      response.end();
      return;
    }
    return json(response, 404, { message: `fake GitHub has no ${method} ${path}` });
  };

  let losing: { readonly text: string; readonly done: () => void } | undefined;
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const lost = losing;
      const sent = `${request.method} ${request.url} ${Buffer.concat(chunks).toString("utf8")}`;
      if (lost !== undefined && sent.includes(lost.text)) {
        losing = undefined;
        response.end = () => {
          lost.done();
          return response;
        };
      }
      const authorization = request.headers.authorization ?? "";
      const token = /^(?:bearer|token) (.+)$/i.exec(authorization)?.[1] ?? null;
      const viewer = token === null ? undefined : viewers.get(token);
      const address = new URL(request.url ?? "/", "http://fake");
      const path = address.pathname;
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text === "" ? {} : (JSON.parse(text) as Node);
      const method = request.method ?? "GET";
      if (path === "/graphql") {
        const document = parse(String(body.query ?? ""));
        requests.push({
          method,
          path,
          token,
          operations: document.operations.map((operation) => operation.name),
          ...(isNode(body.variables) ? { variables: body.variables } : {}),
        });
        if (viewer === undefined) return json(response, 401, { message: "Bad credentials" });
        if (limited.has(viewer)) {
          response.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
          return response.end(JSON.stringify({ message: "API rate limit exceeded" }));
        }
        const select = execute(document, isNode(body.variables) ? body.variables : {});
        const data: Node = {};
        try {
          for (const operation of document.operations)
            merge(data, select(root(viewer), operation.selections));
        } catch (error) {
          return json(response, 200, {
            data: null,
            errors: [{ message: error instanceof Error ? error.message : String(error) }],
          });
        }
        return json(response, 200, { data });
      }
      requests.push({ method, path, token, operations: [] });
      if (path.startsWith("/avatars/")) {
        const picture = pictures.get(path.slice("/avatars/".length));
        response.writeHead(picture === undefined ? 404 : 200, { "content-type": "image/png" });
        return response.end(picture);
      }
      if (viewer === undefined) return json(response, 401, { message: "Bad credentials" });
      rest(method, path, body, viewer, response, address.searchParams, request.headers.accept);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  const storageRequests: Array<FakeRequest> = [];
  const storage = NodeHttp.createServer((request, response) => {
    const authorization = request.headers.authorization ?? "";
    storageRequests.push({
      method: request.method ?? "GET",
      path: request.url ?? "/",
      token: /^(?:bearer|token) (.+)$/i.exec(authorization)?.[1] ?? null,
      operations: [],
    });
    const archived = /^\/artifacts\/(\d+)$/.exec(request.url ?? "")?.[1];
    const artifact = [...repositories.values()]
      .flatMap((repository) => repository.artifacts)
      .find((each) => String(each.id) === archived);
    if (artifact !== undefined) {
      response.writeHead(200, { "content-type": "application/zip" });
      response.end(artifact.content);
      return;
    }
    const job = /^\/job-logs\/(\d+)$/.exec(request.url ?? "")?.[1];
    const check = [...repositories.values()]
      .flatMap((repository) => repository.pulls.flatMap((pull) => pull.checks))
      .find((each) => String(each.job) === job);
    if (check?.log === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(check.log);
  });
  await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
  const storageAddress = storage.address();
  const storageUrl = `http://localhost:${typeof storageAddress === "object" && storageAddress !== null ? storageAddress.port : 0}`;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** The picture it serves without a sign-in at `/avatars/<login>`. */
    pictures,
    /** The merges GitHub made, with the method and the login that asked. */
    merges,
    /** The reviews GitHub received, as they were sent. */
    reviewSubmissions,
    /** The check jobs re-run, with the login that asked. */
    reruns,
    /** Requests to the storage GitHub redirects a check's log or an artifact to, on another origin. */
    storageRequests,
    /** Carries out the next request that has `text` and never answers it; resolves once it is done. */
    loseReplyTo: (text: string) =>
      new Promise<void>((resolve) => {
        losing = { text, done: resolve };
      }),
    /** Makes GitHub accept `token` as `login`'s. */
    account: (login: string, token: string) => viewers.set(token, login),
    /** Makes GitHub answer `login`'s GraphQL requests as rate limited for a minute, or again normally. */
    rateLimit: (login: string, on: boolean) => (on ? limited.add(login) : limited.delete(login)),
    repository: (
      owner: string,
      name: string,
      {
        defaultBranch = "main",
        members,
        mergeMethods = ["merge", "squash", "rebase"],
      }: {
        defaultBranch?: string;
        members?: ReadonlyArray<string>;
        mergeMethods?: FakeRepository["mergeMethods"];
      } = {},
    ) => {
      const repository: FakeRepository = {
        owner,
        name,
        defaultBranch,
        pulls: [],
        issues: [],
        artifacts: [],
        mergeMethods,
        labels: [],
        releases: [],
        tips: new Map(),
        commitChecks: new Map(),
        ...(members === undefined ? {} : { members }),
      };
      repositories.set(`${owner}/${name}`.toLowerCase(), repository);
      return repository;
    },
    /** Moves a repository to `owner`, leaving its old name as a redirect. */
    move: (repository: FakeRepository, owner: string) => {
      const from = `${repository.owner}/${repository.name}`.toLowerCase();
      repositories.delete(from);
      moved.set(from, repository);
      repository.owner = owner;
      repositories.set(`${owner}/${repository.name}`.toLowerCase(), repository);
    },
    pull: (
      repository: FakeRepository,
      pull: Partial<FakePull> & Pick<FakePull, "title" | "head" | "author">,
    ) => {
      const now = new Date().toISOString();
      const made: FakePull = {
        number: nextNumber++,
        body: "",
        state: "OPEN",
        isDraft: false,
        base: repository.defaultBranch,
        headSha: "1".repeat(40),
        createdAt: now,
        updatedAt: now,
        checks: [],
        reviews: [],
        threads: [],
        files: [],
        comments: [],
        ...pull,
      };
      repository.pulls.push(made);
      return made;
    },
    /** Labels `target` now. */
    label: (target: FakePull | FakeIssue, label: string, by = target.author) => {
      const createdAt = new Date().toISOString();
      target.labels = [...(target.labels ?? []), label];
      target.updatedAt = createdAt;
      target.events = [
        ...(target.events ?? []),
        { id: `LE_${nextNumber++}`, type: "LABELED_EVENT", by, createdAt, label },
      ];
    },
    /** Asks `login` to review `pull` now. */
    requestReview: (pull: FakePull, login: string, by = pull.author) => {
      const createdAt = new Date().toISOString();
      pull.reviewRequests = [...(pull.reviewRequests ?? []), login];
      pull.updatedAt = createdAt;
      pull.events = [
        ...(pull.events ?? []),
        {
          id: `RRE_${nextNumber++}`,
          type: "REVIEW_REQUESTED_EVENT",
          by,
          createdAt,
          reviewer: { login },
        },
      ];
    },
    issue: (
      repository: FakeRepository,
      issue: Partial<FakeIssue> & Pick<FakeIssue, "title" | "author">,
    ) => {
      const now = new Date().toISOString();
      const made: FakeIssue = {
        number: nextNumber++,
        body: "",
        state: "OPEN",
        stateReason: null,
        labels: [],
        assignees: [],
        comments: [],
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        ...issue,
      };
      repository.issues.push(made);
      return made;
    },
    close: () =>
      Promise.all(
        [server, storage].map(
          (each) => new Promise<void>((resolve) => each.close(() => resolve())),
        ),
      ),
  };
};
