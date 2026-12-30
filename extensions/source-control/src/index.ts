import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { approvesShell, type Caller, localPerson } from "@unblock/contracts/caller";
import { SettingLayer } from "@unblock/contracts/setting";
import {
  type PullRequestComment,
  PullRequestListState,
  PullRequestMergeMethod,
  type PullRequestReviewCommentDraft,
  PullRequestReviewVerdict,
  TrimmedNonEmptyString,
  type ChangeRequest,
} from "@unblock/orchestration-contracts";
import { reviewPositionsInPatch } from "@unblock/orchestration/pullRequest/pullRequestReviewPosition";
import { sourceControlDefinitions } from "@unblock/orchestration/sourceControl/sourceControlDefinitions";
import type {
  ProviderChangeRequestActivity,
  ProviderChangeRequestDetail,
  ProviderCheckReference,
} from "@unblock/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@unblock/source-control-core/server/SourceControlHost";
import type { SourceControlProviderContext } from "@unblock/source-control-core/server/SourceControlProvider";
import * as Checkouts from "@unblock/extension-git/checkouts";
import * as GitWriter from "@unblock/extension-git/writer";
import * as Environment from "@unblock/extension-threads/environment";
import * as PullRequests from "@unblock/extension-threads/pull-requests";
import type { ToolCall } from "@unblock/extension-threads/tool-calls";
import * as ThreadsWriter from "@unblock/extension-threads/writer";
import { parseGitRemoteHost } from "@unblock/source-control-core/shared/definition";
import {
  Calls,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Registry,
  Setting,
  Stream,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Accounts from "./accounts.ts";
import * as ActionReads from "./action-reads.ts";
import * as AgentDeadline from "./agent-deadline.ts";
import * as Avatars from "./avatars.ts";
import * as Follower from "./follower.ts";
import * as Inbox from "./inbox.ts";
import * as Issues from "./issues.ts";
import * as MergeMethod from "./merge-method.ts";
import * as Provider from "./provider.ts";
import * as PullRequestReads from "./pull-request-reads.ts";
import * as RepositoryNames from "./repository-names.ts";
import * as Schedule from "./schedule.ts";
import { Detail, detailOf, Entry, entryOf } from "./schemas.ts";
import * as WatchGlances from "./watch-glances.ts";

const Folder = TrimmedNonEmptyString.annotate({
  description: "An absolute path: a project folder, a thread's worktree, or a folder inside one.",
});
const Number = Schema.Int.check(Schema.isGreaterThan(0));
const Url = Schema.optionalKey(TrimmedNonEmptyString);
const Branch = TrimmedNonEmptyString;
const DIFF_MOST_CHARACTERS = 1_000_000;
const human = ["palette", "cli"] as const;
const REVIEW_DIFF_PAGES = 10;
const agents = ["palette", "cli", "agent"] as const;

const Summary = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  headBranch: Schema.String,
  baseBranch: Schema.String,
});
type Summary = typeof Summary.Type;

const Hosts = Command.make("source-control.hosts", {
  title: "List code hosts",
  description: "The code hosts Unblock reaches, with the hosts each serves.",
  access: "read",
  expose: human,
  input: Schema.Struct({}),
  output: Schema.Array(Provider.Descriptor),
});

const RepositoriesOf = Command.make("source-control.repositories", {
  title: "List repositories",
  description: "Repositories the signed-in code host accounts reach, filtered by host or query.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    host: Schema.optional(TrimmedNonEmptyString),
    query: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({
    repositories: Schema.Array(
      Schema.Struct({
        fullName: Schema.String,
        host: Schema.String,
        provider: Schema.String,
        description: Schema.optional(Schema.String),
        private: Schema.optional(Schema.Boolean),
      }),
    ),
    note: Schema.optional(Schema.String),
  }),
});

const AccountsOf = Command.make("source-control.accounts", {
  title: "List accounts",
  description:
    "A host's accounts and active choice, optionally for folder's repository or user layer.",
  access: "read",
  expose: human,
  input: Schema.Struct({
    host: Schema.optional(TrimmedNonEmptyString),
    folder: Schema.optional(Folder),
    layer: Schema.optionalKey(Schema.Literal("user")),
  }),
  output: Schema.Struct({
    host: Schema.String,
    repository: Schema.optional(Schema.String),
    accounts: Schema.Array(
      Schema.Struct({
        login: Schema.String,
        source: Schema.Literals(["command", "saved"]),
        active: Schema.Boolean,
      }),
    ),
    unavailable: Schema.optional(Schema.String),
    chosen: Schema.NullOr(
      Schema.Struct({
        login: Schema.String,
        source: Schema.Literals(["command", "saved"]),
        by: Accounts.Chooser,
      }),
    ),
    overridden: Schema.optional(Schema.Boolean),
  }),
});

const ChooseAccount = Command.make("source-control.chooseAccount", {
  title: "Choose an account",
  description: "Set a host or repository login. Null picks automatically. Inherit resets.",
  access: "admin",
  expose: human,
  input: Schema.Struct({
    host: TrimmedNonEmptyString,
    login: Schema.NullOr(TrimmedNonEmptyString),
    folder: Schema.optional(Folder),
    layer: Schema.optionalKey(SettingLayer),
    inherit: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ repository: Schema.optional(Schema.String) }),
});

const List = Command.make("source-control.list", {
  title: "List pull requests",
  description: "The pull requests of folder's repository, recently updated first.",
  access: "read",
  expose: human,
  input: Schema.Struct({
    folder: Folder,
    state: Schema.optional(PullRequestListState),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({
    pullRequests: Schema.Array(Entry),
    truncated: Schema.Boolean,
    repository: Schema.String,
    host: Schema.String,
    viewer: Schema.String,
  }),
});

const Read = Command.make("source-control.read", {
  title: "Read a pull request",
  description:
    "A pull request with its checks, reviews and commits. Default: the checked-out branch's.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    viaIssue: Url,
  }),
  output: Detail,
});

const Diff = Command.make("source-control.diff", {
  title: "Read a pull request's diff",
  description: "A page of a pull request's patch.",
  access: "read",
  expose: [...human, "link"],
  input: Schema.Struct({
    folder: Folder,
    number: Number,
    url: Url,
    viaIssue: Url,
    cursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
  }),
  output: Schema.Struct({
    patch: Schema.String,
    truncated: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String),
  }),
});

const Find = Command.make("source-control.find", {
  title: "Find a branch's pull request",
  description: "The pull request of a branch, open first. Default: the checked-out branch.",
  access: "read",
  expose: agents,
  input: Schema.Struct({ folder: Folder, branch: Schema.optional(Branch) }),
  output: Schema.Struct({ pullRequest: Schema.NullOr(Summary) }),
});

const Create = Command.make("source-control.create", {
  title: "Open a pull request",
  description:
    "Opens a pull request from a pushed branch (default: checked out) into base, or returns the branch's open one.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    title: TrimmedNonEmptyString,
    body: Schema.optional(Schema.String),
    base: Schema.optional(Branch),
    head: Schema.optional(Branch),
    draft: Schema.optional(Schema.Boolean),
    threadId: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
        description: "A thread to link the pull request to.",
      }),
    ),
  }),
  output: Schema.Struct({
    created: Schema.Boolean,
    pullRequest: Summary,
    linkError: Schema.optional(
      Schema.String.annotate({
        description:
          "Why the pull request was not linked to threadId. Retry threads.linkPullRequest.",
      }),
    ),
  }),
});

const WritePullRequest = Command.make("source-control.writePullRequest", {
  title: "Write a pull request",
  description:
    "Has threads.writer's agent draft a title and body for the checked-out branch into base, from its commits and diff. Opens nothing.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({
    folder: Folder,
    base: Schema.optional(Branch),
    timeoutSeconds: Schema.optional(GitWriter.TimeoutSeconds),
  }),
  output: Schema.Struct({
    title: Schema.String,
    body: Schema.String,
    baseBranch: Schema.String,
    headBranch: Schema.String,
    writtenBy: GitWriter.WrittenBy,
  }),
});

const CheckLogs = Command.make("source-control.checkLogs", {
  title: "Read check logs",
  description: "The tail of a pull request's failing checks' logs, or one named check's.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    check: Schema.optional(TrimmedNonEmptyString),
    lines: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }))),
  }),
  output: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      url: Schema.NullOr(Schema.String),
      log: Schema.NullOr(Schema.String),
      truncated: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});

const Merge = Command.make("source-control.merge", {
  title: "Merge a pull request",
  description: "Merges a pull request only while its head is expectedHeadSha.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    expectedHeadSha: TrimmedNonEmptyString,
    method: Schema.optional(PullRequestMergeMethod),
  }),
  output: Schema.Struct({
    number: Schema.Int,
    state: Schema.NullOr(Schema.Literals(["open", "closed", "merged"])),
    note: Schema.optional(Schema.String),
  }),
});

const Respond = Command.make("source-control.respond", {
  title: "Answer on a pull request",
  description:
    "Replies to reviewThreadId, sets its resolved, or without it comments on the pull request.",
  access: "destructive",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    reviewThreadId: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(TrimmedNonEmptyString),
    resolved: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ replied: Schema.Boolean, resolved: Schema.NullOr(Schema.Boolean) }),
});

const RerunChecks = Command.make("source-control.rerunChecks", {
  title: "Re-run checks",
  description: "Re-runs a pull request's failing checks, or one named check.",
  access: "destructive",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    check: Schema.optional(TrimmedNonEmptyString),
  }),
  output: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rerun: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});

const ReviewComment = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  line: Number,
  startLine: Schema.optional(Number),
  side: Schema.optional(
    Schema.Literals(["new", "old"]).annotate({ description: "old: base lines, for removed ones." }),
  ),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(65_536)),
});
type ReviewComment = typeof ReviewComment.Type;

const Review = Command.make("source-control.review", {
  title: "Review a pull request",
  description:
    "Submits a review with comments on diff lines. Approving needs expectedHeadSha (headSha in source-control.read).",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    verdict: PullRequestReviewVerdict,
    expectedHeadSha: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    comments: Schema.optional(Schema.Array(ReviewComment).check(Schema.isMaxLength(50))),
  }),
  output: Schema.Struct({ number: Schema.Int, url: Schema.optional(Schema.String) }),
});

const Update = Command.make("source-control.update", {
  title: "Edit a pull request",
  description: "Changes a pull request's title, body or base, or its draft state with ready.",
  access: "destructive",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    title: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    base: Schema.optional(Branch),
    ready: Schema.optional(Schema.Boolean),
  }),
  output: Summary,
});

const Checkout = Command.make("source-control.checkout", {
  title: "Check out a pull request",
  description: "Checks a pull request's branch out in folder. Refused while a thread runs there.",
  access: "destructive",
  expose: human,
  input: Schema.Struct({ folder: Folder, number: Number, url: Url }),
  output: Schema.Struct({ branch: Schema.String }),
});

const Refresh = Command.make("source-control.refresh", {
  title: "Read a pull request again",
  description: "Reads a pull request now, for its streams and threads.",
  access: "read",
  expose: [...human, "link"],
  acceptsAutomations: true,
  input: Schema.Struct({
    folder: Folder,
    number: Number,
    url: Url,
    force: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({}),
});

const Artifacts = Command.make("source-control.artifacts", {
  title: "List pull request CI artifacts",
  description: "Lists CI workflow run artifacts attached to a pull request's head commit.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    viaIssue: Url,
    headSha: Schema.optional(TrimmedNonEmptyString),
  }),
  output: Schema.Struct({
    artifacts: Schema.Array(Provider.WorkflowArtifact),
    supported: Schema.Boolean,
  }),
});

const DownloadArtifact = Command.make("source-control.downloadArtifact", {
  title: "Download a pull request CI artifact",
  description: "Downloads a workflow run artifact archive into Unblock's artifacts folder.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    number: Schema.optional(Number),
    url: Url,
    viaIssue: Url,
    artifactId: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
  }),
  output: Provider.DownloadedArtifact,
});

const CommitChecks = Command.make("source-control.commitChecks", {
  title: "Read a commit's checks",
  description: "The CI checks of one commit of folder's repository, such as the one a tag names.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
  }),
  output: Schema.Struct({
    state: Schema.Literals(["none", "pending", "failing", "passing"]),
    checks: Schema.Array(Provider.CommitCheck),
  }),
});

const PublishRelease = Command.make("source-control.publishRelease", {
  title: "Publish a release",
  description: "Publishes the release of a pushed tag, or returns the one the tag already has.",
  access: "destructive",
  expose: agents,
  input: Schema.Struct({
    folder: Folder,
    tag: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    notes: Schema.String.check(Schema.isMaxLength(120_000)),
    prerelease: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ created: Schema.Boolean, url: Schema.String }),
});

const Followed = Schema.Union([
  Schema.TaggedStruct("pullRequest", { pullRequest: Detail }),
  Schema.TaggedStruct("unavailable", { reason: Schema.String }),
]);
type Followed = typeof Followed.Type;

const PullRequest = Stream.make("source-control.pullRequest", {
  title: "A pull request as it changes",
  description:
    "A pull request with its checks, reviews and review threads: a snapshot, then each change, read while someone follows it (each minute while it is active, every five when quiet, every fifteen once closed, never once merged). An unavailable item says why a read failed.",
  input: Schema.Struct({ folder: Folder, number: Number, url: Url, viaIssue: Url }),
  item: Followed,
  access: "read",
});

interface Watched extends Schedule.Read {
  readonly number: number;
  readonly readAt: number;
  readonly read: PullRequests.WatchRead;
}

interface Tail {
  readonly count: number;
  readonly comments: ReadonlyArray<PullRequestComment>;
}

const SIGNED_OUT = "The account Unblock reads this repository as was refused:";

const repositoryNameOf = (identity: {
  readonly displayName?: string | undefined;
  readonly owner?: string | undefined;
  readonly name?: string | undefined;
}) =>
  identity.displayName ??
  [identity.owner, identity.name].filter((part) => part !== undefined).join("/");

const explain = (error: { readonly message: string; readonly detail?: unknown }) =>
  new Command.Failure({
    reason: typeof error.detail === "string" ? error.detail : error.message,
  });

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const unavailable = (refused: { readonly reason: string }) =>
  new PullRequests.Unavailable({ detail: refused.reason });

const ownsWork = (caller: Caller) => {
  const who = caller.who ?? "person";
  return who === "agent" || who === "bot" || who === "automation";
};

type Provided = ExtensionPoint.Contribution<Provider.Descriptor, Provider.Implementation>;

const turnedOff = (provider: Provided) =>
  new Command.Failure({
    reason: `The ${provider.extensionId} extension that reaches ${provider.descriptor.hosts.join(", ")} was turned off or reloaded. Try again once it is on.`,
  });

/**
 * The providers that serve their hosts. A host two extensions claim is served
 * by neither, whichever loaded first, so the account chosen for it never goes
 * to an extension the user did not mean to give it to.
 */
const serving = (providers: ReadonlyArray<Provided>) => {
  const claims = new Map<string, Array<Provided>>();
  for (const provider of providers) {
    for (const host of provider.descriptor.hosts) {
      claims.set(host, [...(claims.get(host) ?? []), provider]);
    }
  }
  const contested = [...claims].filter(([, claimants]) => claimants.length > 1);
  return {
    accepted: providers.filter((provider) =>
      contested.every(([, claimants]) => !claimants.includes(provider)),
    ),
    contested: contested.map(([host, claimants]) => ({
      host,
      extensions: claimants.map((each) => each.extensionId),
    })),
  };
};

const summaryOf = (found: ChangeRequest): Summary => ({
  number: found.number,
  title: found.title,
  url: found.url,
  state: found.state,
  isDraft: found.isDraft ?? false,
  headBranch: found.headRefName,
  baseBranch: found.baseRefName,
});

const readDetail = (reader: ActionReads.PullRequestReader) =>
  Effect.all([reader.detail, reader.activity], { concurrency: 2 }).pipe(
    Effect.map(([detail, activity]) => detailOf(detail, activity)),
    Effect.mapError(explain),
  );

const createdBy = (call: ToolCall, kind: Provider.CreatedItem["kind"]) =>
  ExtensionPoint.contributions(Provider.point).pipe(
    Effect.map((all) =>
      serving(all)
        .accepted.flatMap(({ implementation }) => implementation.created?.(call) ?? [])
        .filter((item) => item.kind === kind),
    ),
  );

const PASSED: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

const stateOfChecks = (checks: ReadonlyArray<Provider.CommitCheck>) => {
  if (checks.length === 0) return "none";
  if (checks.some(({ status }) => status !== "pending" && !PASSED.has(status))) return "failing";
  return checks.some(({ status }) => status === "pending") ? "pending" : "passing";
};

const accountName = ({ host, login }: Provider.Account) => `${host}/${login}`;

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "source-control",
      titleKey: "page.sourceControl.title",
      icon: "branch",
      navGroupKey: "navGroup.code",
      order: 200,
      scopes: ["user", "space", "machine"],
    });
    yield* Setting.declare(Accounts.HostAccounts);
    yield* Setting.declare(Accounts.ProjectAccounts);
    yield* Setting.declare(Accounts.SavedToken);
    yield* Setting.declare(MergeMethod.Preferred);
    yield* Setting.declare(MergeMethod.RepositoryDefaults);
    const settings = yield* Setting.Settings;
    const scope = yield* Effect.scope;
    const { path: dataFolder } = yield* DataDirectory;
    const platform = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    const services = yield* Effect.cached(
      Effect.promise(() => import("./runtime.ts")).pipe(
        Effect.flatMap((runtime) => runtime.make(dataFolder)),
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(platform),
        Effect.mapError(
          (error) =>
            new Command.Failure({
              reason: `Unblock could not start reading repositories: ${error.message}`,
            }),
        ),
      ),
    );

    const registry = yield* Registry;
    const withSettings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Setting.Settings, settings);

    interface Open {
      readonly implementation: Provider.Implementation;
      readonly source: Provider.Account["source"];
      readonly scope: Scope.Closeable;
      readonly connection: Effect.Effect<Provider.Connection>;
    }
    const opened = new Map<string, Open>();
    const opening = yield* Semaphore.make(1);
    const close = (keep: (each: Open) => boolean) =>
      Effect.forEach(
        [...opened].filter(([, each]) => !keep(each)),
        ([key, each]) =>
          Effect.suspend(() => {
            if (opened.get(key) === each) opened.delete(key);
            return Scope.close(each.scope, Exit.void);
          }),
        { discard: true },
      );
    const connectionFor = Effect.fnUntraced(function* (
      provider: Provided,
      account: Provider.Account,
    ) {
      const { host } = yield* services;
      const key = `${provider.extensionId}\u0000${account.host}\u0000${account.login}\u0000${account.source}`;
      const entry = yield* Semaphore.withPermits(
        opening,
        1,
      )(
        Effect.gen(function* () {
          const { accepted: providers } = serving(
            yield* ExtensionPoint.contributions(Provider.point),
          );
          if (!providers.some((each) => each.implementation === provider.implementation)) {
            return yield* turnedOff(provider);
          }
          const existing = opened.get(key);
          if (existing?.implementation === provider.implementation) return existing;
          if (existing !== undefined) yield* close((each) => each !== existing);
          const own = yield* Scope.fork(scope);
          const made: Open = {
            implementation: provider.implementation,
            source: account.source,
            scope: own,
            connection: yield* Effect.cached(
              provider.implementation
                .connect(account)
                .pipe(
                  Effect.provideService(Scope.Scope, own),
                  Effect.provideService(SourceControlHost.SourceControlHost, host),
                ),
            ),
          };
          opened.set(key, made);
          return made;
        }),
      );
      return yield* entry.connection;
    });

    const follower = Follower.make<Detail, Provider.Implementation>(scope);

    yield* ExtensionPoint.watch(Provider.point).pipe(
      EffectStream.runForEach((all) => {
        const { accepted: providers, contested } = serving(all);
        const gone = (implementation: Provider.Implementation) =>
          !providers.some((each) => each.implementation === implementation);
        return Effect.forEach(
          contested,
          ({ host, extensions }) =>
            Effect.logWarning(
              `source-control reaches ${host} through none of the extensions ${extensions.join(", ")}, as each of them claims it. Turn all but one of them off.`,
            ),
          { discard: true },
        ).pipe(
          Effect.andThen(
            Semaphore.withPermits(opening, 1)(close((each) => !gone(each.implementation))),
          ),
          Effect.andThen(follower.stop(gone)),
        );
      }),
      Effect.forkIn(scope),
    );

    const activeAccounts = yield* Accounts.makeActive;
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.runForEach(({ item }) => {
        const changed = item._tag === "Changed" ? item.setting.id : undefined;
        if (changed === Accounts.HostAccounts.id) return activeAccounts.forget;
        if (changed !== Accounts.SavedToken.id) return Effect.void;
        return Effect.andThen(
          activeAccounts.forget,
          close((each) => each.source !== "saved"),
        );
      }),
      withSettings,
      Effect.forkIn(scope),
    );

    const providerFor = Effect.fnUntraced(function* (kind: string | undefined, host: string) {
      const { accepted: providers, contested } = serving(
        yield* ExtensionPoint.contributions(Provider.point),
      );
      const claimed = contested.find((each) => each.host === host);
      if (claimed !== undefined) {
        return yield* new Command.Failure({
          reason: `The extensions ${claimed.extensions.join(", ")} each claim ${host}, so Unblock reaches it through none of them. Turn all but one of them off.`,
        });
      }
      const found = providers.find(
        (provider) =>
          (kind === undefined || provider.descriptor.kind === kind) &&
          provider.descriptor.hosts.includes(host),
      );
      if (found === undefined) {
        return yield* new Command.Failure({
          reason: `${host} is not a code host Unblock can reach. Turn on the extension for it, such as github.`,
        });
      }
      return found;
    });

    const checkouts = Effect.gen(function* () {
      const [first] = yield* ExtensionPoint.contributions(Checkouts.point);
      if (first === undefined) {
        return yield* new Command.Failure({
          reason:
            "The git extension is off, so Unblock cannot read repositories. Turn it on with extensions.enable.",
        });
      }
      return first.implementation;
    });

    const remoteAt = Effect.fnUntraced(function* (root: string) {
      const identity = yield* (yield* services).identity(root).pipe(
        Effect.mapError(
          () =>
            new Command.Failure({
              reason: `Git did not answer in ${root}. Try again in a moment.`,
            }),
        ),
      );
      const resolved =
        identity === null ? null : parseGitRemoteHost(`https://${identity.canonicalKey}`);
      if (identity === null || resolved === null) return null;
      return {
        root,
        identity,
        host: resolved.hostname.toLowerCase(),
        info: sourceControlDefinitions.recognizeRemote(resolved.remoteUrl),
      };
    });

    const identityAt = Effect.fnUntraced(function* (root: string) {
      const found = yield* remoteAt(root);
      if (found !== null) return found;
      return yield* new Command.Failure({
        reason: `The repository at ${root} has no remote on a code host. Add one with git remote add origin <url>.`,
      });
    });

    const identityOf = Effect.fnUntraced(function* (folder: string, caller: Caller) {
      const { root } = yield* (yield* checkouts).repository(folder, caller);
      return yield* identityAt(root);
    });

    const agentHosts = Effect.gen(function* () {
      const { accepted } = serving(yield* ExtensionPoint.contributions(Provider.point));
      return accepted.flatMap((provider) => {
        const variablesOf = provider.implementation.agentVariables;
        return variablesOf === undefined
          ? []
          : provider.descriptor.hosts.map((host) => ({ provider, host, variablesOf }));
      });
    });
    type AgentHost = Effect.Success<typeof agentHosts>[number];

    const merged = <E, R>(
      hosts: ReadonlyArray<AgentHost>,
      each: (host: AgentHost) => Effect.Effect<Readonly<Record<string, string>>, E, R>,
    ) =>
      Effect.forEach(hosts, each).pipe(
        Effect.map((all) => Object.assign({}, ...all) as Record<string, string>),
      );

    const signedOutWhereChosen = (hosts: ReadonlyArray<AgentHost>) =>
      merged(hosts, ({ host, variablesOf }) =>
        withSettings(Accounts.chosenOn(host)).pipe(
          Effect.flatMap((chosen) =>
            chosen.host !== undefined || chosen.repositories
              ? variablesOf(host, null)
              : Effect.succeed({}),
          ),
        ),
      );

    const accountVariables = Effect.fnUntraced(function* (
      { provider, host, variablesOf }: AgentHost,
      key: string | undefined,
      folder: string,
    ) {
      const account = yield* withSettings(Accounts.choose(provider, host, key));
      const token = yield* account.token.pipe(Effect.option);
      if (Option.isSome(token)) return yield* variablesOf(host, token.value);
      yield* Effect.logWarning(
        `A thread's agent in ${folder} acts as no account on ${host}: ${account.login}'s token could not be had.`,
      );
      return account.by === "command" ? {} : yield* variablesOf(host, null);
    });

    const agentVariables = Effect.fnUntraced(function* (folder: string) {
      const hosts = yield* agentHosts;
      const found = yield* identityAt(folder).pipe(Effect.option);
      if (Option.isSome(found)) {
        const { host, identity, info } = found.value;
        const provider = yield* providerFor(info?.kind, host).pipe(Effect.option);
        const served = hosts.find(
          (each) =>
            Option.isSome(provider) && each.provider === provider.value && each.host === host,
        );
        if (served === undefined) return {};
        return yield* accountVariables(served, identity.canonicalKey, folder).pipe(
          Effect.catchTag("CommandFailure", () =>
            withSettings(Accounts.chooseFor(host, identity.canonicalKey)).pipe(
              Effect.flatMap((login) =>
                login === undefined ? Effect.succeed({}) : served.variablesOf(host, null),
              ),
            ),
          ),
        );
      }
      return yield* merged(hosts, (each) =>
        withSettings(Accounts.chosenOn(each.host)).pipe(
          Effect.flatMap((chosen) =>
            chosen.host !== undefined
              ? accountVariables(each, undefined, folder).pipe(
                  Effect.catchTag("CommandFailure", () => each.variablesOf(each.host, null)),
                )
              : chosen.repositories
                ? each.variablesOf(each.host, null)
                : Effect.succeed({}),
          ),
        ),
      );
    });

    const environment: Environment.Implementation = {
      variables: ({ folder, caller }) =>
        Effect.gen(function* () {
          const hosts = yield* agentHosts;
          if (caller.origin !== undefined) {
            return yield* merged(hosts, ({ host, variablesOf }) => variablesOf(host, null));
          }
          const fallback = yield* signedOutWhereChosen(hosts);
          return yield* AgentDeadline.withinDeadline(folder, agentVariables(folder), fallback);
        }).pipe(Effect.provideService(Registry, registry)),
    };
    let declared: { readonly names: string; readonly scope: Scope.Closeable } | undefined;
    const declare = (all: ReadonlyArray<Provided>) =>
      Effect.gen(function* () {
        const variables = new Map<string, Environment.Variable>();
        for (const provider of serving(all).accepted) {
          for (const variable of provider.descriptor.agentVariables ?? []) {
            variables.set(variable.name, variable);
          }
        }
        const names = JSON.stringify([...variables.values()]);
        if (declared?.names === names) return;
        if (declared !== undefined) yield* Scope.close(declared.scope, Exit.void);
        const own = yield* Scope.fork(scope);
        declared = { names, scope: own };
        yield* ExtensionPoint.contribute(Environment.point, {
          descriptor: { title: "Code host accounts", variables: [...variables.values()] },
          implementation: environment,
        }).pipe(Effect.provideService(Scope.Scope, own));
      });
    yield* declare(yield* ExtensionPoint.contributions(Provider.point));
    yield* ExtensionPoint.watch(Provider.point).pipe(
      EffectStream.runForEach((all) =>
        declare(all).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("source-control could not declare an agent's variables", cause),
          ),
        ),
      ),
      Effect.forkIn(scope),
    );

    const accounts = PullRequestReads.makeAccounts();
    const names = RepositoryNames.make(accounts);

    type Found = Effect.Success<ReturnType<typeof identityAt>>;
    const accountFor = (found: Found, provider: Provided, active?: Accounts.Active["on"]) =>
      withSettings(Accounts.choose(provider, found.host, found.identity.canonicalKey, active));
    const repositoryWith = Effect.fnUntraced(function* (
      found: Found,
      provider: Provided,
      account: Provider.Account,
    ) {
      const { root, identity, host, info } = found;
      const connection = yield* connectionFor(provider, account);
      const context: SourceControlProviderContext | undefined =
        info === null
          ? undefined
          : {
              provider: info,
              remoteName: identity.locator.remoteName,
              remoteUrl: identity.locator.remoteUrl,
            };
      const repository = repositoryNameOf(identity);
      return {
        root,
        host,
        provider,
        key: identity.canonicalKey,
        repository,
        ...names.of(provider, account, repository),
        account,
        connection,
        issues: connection.issues,
        ...(context === undefined ? {} : { context }),
      };
    });
    const repositoryOf = Effect.fnUntraced(function* (found: Found) {
      const provider = yield* providerFor(found.info?.kind, found.host);
      return yield* repositoryWith(found, provider, yield* accountFor(found, provider));
    });
    const repositoryAt = (folder: string, caller: Caller) =>
      Effect.flatMap(identityOf(folder, caller), repositoryOf);
    type Repository = Effect.Success<ReturnType<typeof repositoryWith>>;

    const ref = (repository: Repository) => ({
      cwd: repository.root,
      repository: repository.repository,
      host: repository.host,
    });

    const currentBranch = Effect.fnUntraced(function* (root: string) {
      const { host } = yield* services;
      const output = yield* host.git
        .execute({
          operation: "source-control.branch",
          cwd: root,
          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
        })
        .pipe(
          Effect.mapError(
            () =>
              new Command.Failure({
                reason: `${root} has no branch checked out. Name one with branch.`,
              }),
          ),
        );
      return output.stdout.trim();
    });

    const findFor = Effect.fnUntraced(function* (repository: Repository, branch: string) {
      const list = (state: "open" | "all", limit: number) =>
        repository.connection.sourceControl
          .listChangeRequests({
            cwd: repository.root,
            ...(repository.context === undefined ? {} : { context: repository.context }),
            repository: repository.repository,
            headSelector: branch,
            state,
            limit,
          })
          .pipe(Effect.mapError(explain));
      const open = yield* list("open", 1);
      const found = open[0] ?? (yield* list("all", 20)).toSorted((a, b) => b.number - a.number)[0];
      return found === undefined ? null : summaryOf(found);
    });

    const numberFor = Effect.fnUntraced(function* (
      repository: Repository,
      number: number | undefined,
    ) {
      if (number !== undefined) return number;
      const branch = yield* currentBranch(repository.root);
      const found = yield* findFor(repository, branch);
      if (found === null) {
        return yield* new Command.Failure({
          reason: `Branch ${branch} has no pull request. Open one with source-control.create, or name one with number.`,
        });
      }
      return found.number;
    });

    const targetOf = Effect.fnUntraced(function* (
      repository: Repository,
      number: number | undefined,
      url: string | undefined,
    ) {
      if (url === undefined) return yield* numberFor(repository, number);
      const parsed = yield* (
        repository.provider.implementation.changeRequestUrl?.(url) ?? Effect.succeed(null)
      );
      if (
        parsed !== null &&
        parsed.host.toLowerCase() === repository.host &&
        (number === undefined || parsed.number === number) &&
        (yield* repository.isNamed(parsed.repository))
      ) {
        return parsed.number;
      }
      return yield* new Command.Failure({
        reason: `${url} is not ${number === undefined ? "a pull request" : `pull request ${number}`} of ${repository.repository}, the repository at ${repository.root}. Open it on ${repository.host}, or from a checkout of its own repository.`,
      });
    });

    const readablePull = Effect.fnUntraced(function* (
      input: typeof Read.input.Type,
      caller: Caller,
    ) {
      const { folder, url, number, viaIssue } = input;
      const from = yield* repositoryAt(folder, caller);
      if (viaIssue === undefined) {
        return { repository: from, number: yield* targetOf(from, number, url) };
      }
      const { host, provider } = from;
      const parse = provider.implementation.changeRequestUrl;
      const parsed =
        url && parse && localPerson(caller) && caller.thread === undefined
          ? yield* parse(url)
          : null;
      if (
        !url ||
        !parsed ||
        parsed.host.toLowerCase() !== host ||
        (number !== undefined && parsed.number !== number) ||
        !(yield* Issues.linksPullRequest(from, viaIssue, url))
      ) {
        return yield* new Command.Failure({
          reason:
            "This pull request is not linked from the issue. Refresh the issue to see its current links.",
        });
      }
      const repository = parsed.repository;
      const key = sourceControlDefinitions.repositoryKeyFromRemote(`https://${host}/${repository}`);
      const account = yield* withSettings(Accounts.choose(provider, host, key));
      const connection = yield* connectionFor(provider, account);
      return {
        repository: {
          root: from.root,
          provider,
          host,
          repository,
          ...names.of(provider, account, repository),
          key,
          account,
          connection,
          issues: connection.issues,
        },
        number: parsed.number,
      };
    });

    const followKey = (repository: Repository, number: number) =>
      `${repository.host}/${repository.repository}#${number}\u0000${repository.account.login}`;

    const actionReads = ActionReads.make();
    const directly = (repository: Repository, number: number): ActionReads.PullRequestReader => ({
      detail: repository.connection.pullRequests.getChangeRequest({ ...ref(repository), number }),
      activity: repository.connection.pullRequests.getChangeRequestActivity({
        ...ref(repository),
        number,
      }),
    });
    const readerOf = (repository: Repository, number: number) =>
      actionReads.of(followKey(repository, number), directly(repository, number));

    const listRepositories = (input: { readonly host?: string; readonly query?: string }) =>
      Effect.gen(function* () {
        const all = yield* ExtensionPoint.contributions(Provider.point).pipe(
          Effect.provideService(Registry, registry),
        );
        const providers = serving(all).accepted;
        const seen = new Set<string>();
        const repositories: Array<{
          readonly fullName: string;
          readonly host: string;
          readonly provider: string;
          readonly description?: string;
          readonly private?: boolean;
        }> = [];
        const notes: Array<string> = [];
        for (const provider of providers) {
          if (provider.implementation.repositories === undefined) continue;
          const hosts =
            input.host === undefined
              ? provider.descriptor.hosts
              : provider.descriptor.hosts.filter((h) => h === input.host);
          for (const host of hosts) {
            const chosen = yield* withSettings(Accounts.choose(provider, host, undefined)).pipe(
              Effect.result,
            );
            if (Result.isFailure(chosen)) {
              notes.push(chosen.failure.reason);
              continue;
            }
            const listed = yield* provider.implementation
              .repositories(chosen.success, input.query)
              .pipe(Effect.result);
            if (Result.isFailure(listed)) {
              notes.push(listed.failure.reason);
              continue;
            }
            if (listed.success.truncated)
              notes.push(
                "Only the most recently updated repositories are shown. Enter a full repository name to use another.",
              );
            for (const repo of listed.success.items) {
              const key = `${host}\0${repo.fullName.toLowerCase()}`;
              if (seen.has(key)) continue;
              seen.add(key);
              repositories.push({
                fullName: repo.fullName,
                host,
                provider: provider.descriptor.kind,
                ...(repo.description === undefined ? {} : { description: repo.description }),
                ...(repo.private === undefined ? {} : { private: repo.private }),
              });
            }
          }
        }
        return {
          repositories,
          ...(notes.length > 0 ? { note: notes[0] } : {}),
        };
      });

    yield* Inbox.register({
      remoteAt: (root) =>
        Effect.map(remoteAt(root), (found) =>
          found === null
            ? null
            : {
                root,
                host: found.host,
                key: found.identity.canonicalKey,
                repository: repositoryNameOf(found.identity),
                kind: found.info?.kind,
              },
        ),
      providerFor: (kind, host) =>
        providerFor(kind, host).pipe(Effect.provideService(Registry, registry)),
      accountFor: (provider, host, key) => withSettings(Accounts.choose(provider, host, key)),
      connectionFor: (provider, account) =>
        connectionFor(provider, account).pipe(Effect.provideService(Registry, registry)),
      currentNames: names.current,
      accounts,
      repositories: (query) =>
        listRepositories(query === undefined ? {} : { query }).pipe(
          Effect.map(({ repositories, note }) => ({
            options: repositories.map((repo) => ({
              value: repo.fullName,
              label: repo.fullName,
              ...(repo.description !== undefined
                ? { description: repo.description }
                : repo.private !== undefined
                  ? { description: repo.private ? "Private" : "Public" }
                  : {}),
            })),
            ...(note === undefined ? {} : { note }),
          })),
        ),
    });
    const lentTo = (provider: Provided): Provider.Lent => {
      return {
        accountFor: (host, repository) =>
          provider.descriptor.hosts.includes(host)
            ? withSettings(
                Accounts.choose(
                  provider,
                  host,
                  repository === undefined
                    ? undefined
                    : sourceControlDefinitions.repositoryKeyFromRemote(
                        `https://${host}/${repository}`,
                      ),
                  activeAccounts.on,
                ),
              ).pipe(Effect.mapError(({ reason }) => new Provider.Unavailable({ reason })))
            : Effect.fail(
                new Provider.Unavailable({
                  reason: `${provider.descriptor.title} does not serve ${host}.`,
                }),
              ),
        spend: (account) =>
          Effect.map(
            PullRequestReads.take(accounts, accountName(account), 1, false),
            (refused) => refused === undefined,
          ),
        pause: (account, until) => PullRequestReads.pause(accounts, accountName(account), until),
      };
    };
    yield* ExtensionPoint.watch(Provider.point).pipe(
      EffectStream.switchMap((all) =>
        EffectStream.fromEffect(
          Effect.forEach(
            serving(all).accepted,
            (provider) =>
              (provider.implementation.lend?.(lentTo(provider)) ?? Effect.void).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    `source-control could not lend to ${provider.extensionId}`,
                    cause,
                  ),
                ),
              ),
            { discard: true },
          ).pipe(Effect.andThen(Effect.never), Effect.scoped),
        ),
      ),
      EffectStream.runDrain,
      Effect.forkIn(scope),
    );
    const reads = yield* PullRequestReads.make<
      PullRequests.PullRequest & { readonly createdAt: string }
    >(accounts);
    const watchReads = yield* PullRequestReads.make<Watched>(accounts);
    const branchNumbers = new Map<string, number>();
    const changes = yield* PubSub.unbounded<PullRequests.Change>();
    const accountOf = (repository: Repository) => `${repository.host}/${repository.account.login}`;

    const pullRequestOf = (repository: Repository, read: ProviderChangeRequestDetail) => ({
      number: read.number,
      title: read.title,
      url: read.url,
      state: read.state,
      isDraft: read.isDraft,
      headBranch: read.headBranch,
      baseBranch: read.baseBranch,
      createdAt: read.createdAt,
      updatedAt: read.updatedAt,
      closedAt: read.closedAt ?? null,
      mergedAt: read.mergedAt ?? null,
      repositoryKey: repository.key,
    });

    const readForThread = (repository: Repository, number: number, fresh: boolean) =>
      reads
        .read({
          repository: repository.key,
          number,
          account: accountOf(repository),
          fresh,
          read: readerOf(repository, number).pipe(
            Effect.flatMap((reader) => reader.detail),
            Effect.map((read) => pullRequestOf(repository, read)),
            Effect.mapError((error) => ({
              reason: error.reason,
              message: explain(error).reason,
              retryAt: error.retryAt,
            })),
          ),
        })
        .pipe(Effect.mapError((unread) => new Command.Failure({ reason: unread.reason })));

    const threadIdentity = (folder: string) =>
      identityAt(folder).pipe(
        Effect.map(Option.some),
        Effect.catchTag("CommandFailure", (refused) =>
          Effect.logDebug(`No pull requests for ${folder}: ${refused.reason}`).pipe(
            Effect.as(Option.none<Effect.Success<ReturnType<typeof identityAt>>>()),
          ),
        ),
      );

    const isCheckoutOf = Effect.fnUntraced(function* (found: Found, name: string) {
      const own = repositoryNameOf(found.identity);
      if (own.toLowerCase() === name.toLowerCase()) return true;
      const provider = yield* providerFor(found.info?.kind, found.host);
      const account = yield* accountFor(found, provider, activeAccounts.on);
      return yield* names.of(provider, account, own).isNamed(name);
    });

    /** The checkout at `cwd`, when it is one of the repository `name` names. */
    const checkoutOf = Effect.fnUntraced(function* (cwd: string, name: string, number: number) {
      const found = yield* threadIdentity(cwd);
      if (Option.isSome(found) && (yield* isCheckoutOf(found.value, name))) return found.value;
      return yield* new Command.Failure({
        reason: `${cwd} is not a checkout of ${name}, so Unblock cannot read its pull request ${number}.`,
      });
    });

    /**
     * The number `pullRequest` names in the folder's repository: a number, or a URL into it. Null
     * for a URL of another host, which another extension may know; a URL of another repository on
     * this host is refused, so a thread is tied only to what its own checkout reads.
     */
    const numberNamed = Effect.fnUntraced(function* (repository: Repository, pullRequest: string) {
      const key = /^#?([1-9]\d{0,9})$/.exec(pullRequest)?.[1];
      if (key !== undefined) return globalThis.Number(key);
      const parsed = yield* (
        repository.provider.implementation.changeRequestUrl?.(pullRequest) ?? Effect.succeed(null)
      );
      if (parsed === null || parsed.host.toLowerCase() !== repository.host) return null;
      if (!(yield* repository.isNamed(parsed.repository))) {
        return yield* new Command.Failure({
          reason: `${pullRequest} is not a pull request of ${repository.repository}, the repository at ${repository.root}. Tie it to a thread working in a checkout of its own repository.`,
        });
      }
      return parsed.number;
    });

    const tails = new Map<string, ReadonlyMap<string, Tail>>();

    /** A review thread's comments past its first page, or null when they could not all be read. */
    const tailOf = Effect.fnUntraced(function* (
      repository: Repository,
      number: number,
      thread: ProviderChangeRequestActivity["reviewThreads"][number],
    ) {
      const readPage = repository.connection.pullRequests.getReviewThreadComments;
      if (readPage === undefined) return null;
      const count = thread.commentCount ?? 0;
      const comments = new Map<string, PullRequestComment>();
      const cursors = new Set<string>();
      let cursor = thread.nextCommentsCursor ?? null;
      let hidden = 0;
      while (cursor !== null) {
        if (cursors.has(cursor) || !(yield* watchReads.spend(accountOf(repository)))) return null;
        cursors.add(cursor);
        const page = yield* readPage({ ...ref(repository), number, threadId: thread.id, cursor });
        for (const comment of page.comments) {
          comments.set(comment.id, {
            ...comment,
            kind: "review-comment",
            path: thread.path,
            reviewState: null,
          });
        }
        hidden += page.hiddenCount ?? 0;
        cursor = page.nextCursor;
      }
      if (thread.comments.length + comments.size + hidden < count) return null;
      return { count, comments: [...comments.values()] } satisfies Tail;
    });

    /**
     * Every comment and review on the pull request, reading the rest of each review thread longer
     * than the host's first page again only when its count changed; null when some may be missing.
     */
    const remarksOf = Effect.fnUntraced(
      function* (repository: Repository, number: number, activity: ProviderChangeRequestActivity) {
        if (activity.commentsTruncated && activity.reviewThreadsTruncated !== false) return null;
        const key = `${repository.key}#${number}`;
        const kept = tails.get(key);
        const next = new Map<string, Tail>();
        const remarks = [...activity.comments];
        for (const thread of activity.reviewThreads) {
          if (thread.nextCommentsCursor == null) continue;
          const known = kept?.get(thread.id);
          const tail =
            known !== undefined && known.count === (thread.commentCount ?? 0)
              ? known
              : yield* tailOf(repository, number, thread);
          if (tail === null) return null;
          next.set(thread.id, tail);
          remarks.push(...tail.comments);
        }
        tails.set(key, next);
        return remarks.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
      },
      (effect) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logDebug("Could not read a review thread's later comments", error).pipe(
              Effect.as(null),
            ),
          ),
        ),
    );

    const readWatchedFully = (repository: Repository, number: number) =>
      readerOf(repository, number).pipe(
        Effect.flatMap((reader) =>
          Effect.all([reader.detail, reader.activity], { concurrency: 2 }),
        ),
        Effect.tap(([detail]) =>
          reads.remember(repository.key, accountOf(repository), pullRequestOf(repository, detail)),
        ),
        Effect.flatMap(([detail, activity]) =>
          Effect.all({
            detail: Effect.succeed(detail),
            activity: Effect.succeed(activity),
            remarks: remarksOf(repository, number, activity),
            readAt: Clock.currentTimeMillis,
          }),
        ),
        Effect.tap(({ detail }) =>
          Effect.sync(() => {
            if (detail.state !== "open") tails.delete(`${repository.key}#${number}`);
          }),
        ),
        Effect.map(({ detail, activity, remarks, readAt }): Watched => ({
          number: detail.number,
          readAt,
          state: detail.state,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt ?? null,
          read: {
            detail: {
              capabilities: repository.connection.pullRequests.capabilities,
              ...(detail.headSha == null ? {} : { headSha: detail.headSha }),
              checks: detailOf(detail, activity).checks,
              mergeability: detail.mergeability,
              viewer: repository.account.login,
              author: detail.author,
              ...(detail.rebaseRequired === undefined
                ? {}
                : { rebaseRequired: detail.rebaseRequired }),
              ...(detail.mergeQueueRemoval === undefined
                ? {}
                : { mergeQueueRemoval: detail.mergeQueueRemoval }),
              state: detail.state,
              baseBranch: detail.baseBranch,
              ...(detail.mergeCommitSha == null ? {} : { mergeCommitSha: detail.mergeCommitSha }),
              ...(detail.mergedBy == null ? {} : { mergedBy: detail.mergedBy }),
            },
            remarks,
            readAt,
          },
        })),
        Effect.mapError((error) => ({
          reason: error.reason,
          message:
            error.reason === "unauthenticated"
              ? `${SIGNED_OUT} ${explain(error).reason}`
              : explain(error).reason,
          retryAt: error.retryAt,
        })),
      );

    const glances = WatchGlances.make<{
      readonly open: boolean;
      readonly running: boolean;
      readonly watched: Watched;
    }>();

    const readWatched = (repository: Repository, number: number, fresh: boolean) =>
      Effect.gen(function* () {
        const ask = repository.connection.pullRequests.getChangeRequestWatchFingerprint;
        if (ask === undefined) return yield* readWatchedFully(repository, number);
        const { read, glanced } = yield* glances.read({
          key: followKey(repository, number),
          fresh,
          fingerprint: ask({ ...ref(repository), number }).pipe(Effect.orElseSucceed(() => null)),
          full: Effect.map(readWatchedFully(repository, number), (watched) => ({
            open: watched.state === "open",
            running: watched.read.detail.checks.some((check) => check.status === "pending"),
            watched,
          })),
        });
        const readAt = yield* Clock.currentTimeMillis;
        const { watched } = read;
        return { ...watched, glanced, readAt, read: { ...watched.read, readAt } };
      });

    const namedOf = (
      repository: Repository,
      read: Pick<PullRequests.PullRequest, "number" | "url" | "title" | "state">,
    ) => ({
      host: repository.host,
      repository: repository.repository,
      number: read.number,
      url: read.url,
      title: read.title,
      state: read.state,
    });

    yield* ExtensionPoint.contribute(PullRequests.point, {
      descriptor: { title: "Code host pull requests" },
      implementation: {
        branch: ({ cwd, branch, fresh }) =>
          Effect.gen(function* () {
            const found = yield* threadIdentity(cwd);
            if (Option.isNone(found)) return null;
            const key = `${found.value.identity.canonicalKey}\u0000${branch}`;
            const remembered = branchNumbers.get(key);
            const repository = yield* repositoryOf(found.value);
            if (!fresh && remembered !== undefined) {
              return yield* readForThread(repository, remembered, false);
            }
            if (!fresh && !(yield* reads.spend(accountOf(repository)))) {
              return yield* new Command.Failure({
                reason: `${repository.account.login} has read its share of pull requests for now; ${branch}'s is looked up later.`,
              });
            }
            const listed = yield* findFor(repository, branch);
            if (listed === null) {
              branchNumbers.delete(key);
              return null;
            }
            branchNumbers.set(key, listed.number);
            return yield* readForThread(repository, listed.number, fresh);
          }).pipe(Effect.provideService(Registry, registry), Effect.mapError(unavailable)),
        read: ({ cwd, repository: name, number, fresh }) =>
          Effect.gen(function* () {
            const found = yield* checkoutOf(cwd, name, number);
            return yield* readForThread(yield* repositoryOf(found), number, fresh);
          }).pipe(Effect.provideService(Registry, registry), Effect.mapError(unavailable)),
        name: ({ cwd, pullRequest }) =>
          Effect.gen(function* () {
            const found = yield* threadIdentity(cwd);
            if (Option.isNone(found)) return null;
            const repository = yield* repositoryOf(found.value);
            const number = yield* numberNamed(repository, pullRequest);
            if (number === null) return null;
            return namedOf(repository, yield* readForThread(repository, number, true));
          }).pipe(Effect.provideService(Registry, registry), Effect.mapError(unavailable)),
        created: ({ cwd, call }) =>
          Effect.gen(function* () {
            const items = yield* createdBy(call, "pull-request");
            if (items.length === 0) return [];
            const found = yield* threadIdentity(cwd);
            if (Option.isNone(found)) return [];
            const repository = yield* repositoryOf(found.value);
            const recent: Array<PullRequests.Named> = [];
            for (const { url, existed } of items) {
              const number = yield* numberNamed(repository, url);
              if (number === null) continue;
              const read = yield* readForThread(repository, number, true);
              if (existed || Issues.openedDuring(call, read.createdAt)) {
                recent.push(namedOf(repository, read));
              }
            }
            return recent;
          }).pipe(Effect.provideService(Registry, registry), Effect.mapError(unavailable)),
        watchRead: ({ cwd, repository: name, number, fresh }) =>
          Effect.gen(function* () {
            const found = yield* checkoutOf(cwd, name, number).pipe(Effect.mapError(unavailable));
            const provider = yield* providerFor(found.info?.kind, found.host).pipe(
              Effect.mapError(unavailable),
            );
            const account = yield* accountFor(found, provider, activeAccounts.on).pipe(
              Effect.mapError(
                (refused) =>
                  new PullRequests.Unavailable({
                    detail: refused.reason,
                    ...(refused.reason.startsWith(Accounts.NO_ACCOUNT) ? { signedOut: true } : {}),
                  }),
              ),
            );
            const repository = yield* repositoryWith(found, provider, account).pipe(
              Effect.mapError(unavailable),
            );
            const watched = yield* watchReads
              .read({
                repository: repository.key,
                number,
                account: accountOf(repository),
                fresh,
                read: readWatched(repository, number, fresh),
              })
              .pipe(
                Effect.mapError(
                  (unread) =>
                    new PullRequests.Unavailable({
                      detail: unread.reason,
                      ...(unread.reason.startsWith(SIGNED_OUT) ? { signedOut: true } : {}),
                    }),
                ),
              );
            return watched.read;
          }).pipe(Effect.provideService(Registry, registry)),
        changes: EffectStream.fromPubSub(changes),
      },
    });

    const calls = yield* Calls.Calls;
    /** Ties what a thread's agent just opened to its thread; the item is open whether or not that works. */
    const linkCreated: Issues.LinkCreated = (caller, item) =>
      caller.thread === undefined || !ownsWork(caller)
        ? Effect.void
        : calls
            .run(
              "threads.linkCreated",
              { threadId: caller.thread, ...item },
              { who: "automation", level: caller.level, for: caller },
            )
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning(`Could not link what thread ${caller.thread} opened`, error),
              ),
              Effect.asVoid,
            );

    yield* Issues.register({
      at: (folder, caller) =>
        repositoryAt(folder, caller).pipe(Effect.provideService(Registry, registry)),
      forThread: (folder) =>
        remoteAt(folder).pipe(
          Effect.flatMap((found) => (found === null ? Effect.succeed(null) : repositoryOf(found))),
          Effect.provideService(Registry, registry),
        ),
      createdBy: (call) => createdBy(call, "issue").pipe(Effect.provideService(Registry, registry)),
      linkCreated,
    });

    yield* Avatars.register(
      ExtensionPoint.contributions(Provider.point).pipe(
        Effect.map((all) => serving(all).accepted.map((each) => each.implementation)),
        Effect.provideService(Registry, registry),
      ),
    );

    yield* Command.handle(Hosts, () =>
      ExtensionPoint.contributions(Provider.point).pipe(
        Effect.map((all) => serving(all).accepted.map((each) => each.descriptor)),
      ),
    );

    yield* Command.handle(RepositoriesOf, ({ host, query }) =>
      listRepositories({
        ...(host === undefined ? {} : { host }),
        ...(query === undefined ? {} : { query }),
      }),
    );

    yield* Command.handle(AccountsOf, ({ host: named, folder, layer }, caller) =>
      Effect.gen(function* () {
        const found = folder === undefined ? undefined : yield* identityOf(folder, caller);
        const host = found?.host ?? named ?? "github.com";
        const provider = yield* providerFor(found?.info?.kind, host);
        const signedIn = yield* provider.implementation.signedIn(host).pipe(Effect.result);
        const saved =
          layer === undefined
            ? yield* withSettings(Setting.get(Accounts.SavedToken)).pipe(
                Effect.orElseSucceed(() => Accounts.SavedToken.default),
              )
            : yield* withSettings(Accounts.inspectLayer(Accounts.SavedToken, layer));
        const chosen = yield* withSettings(
          Accounts.choose(provider, host, found?.identity.canonicalKey, undefined, layer),
        ).pipe(Effect.option);
        let overridden: boolean | undefined;
        if (layer === undefined) {
          const targetSetting =
            found === undefined ? Accounts.HostAccounts : Accounts.ProjectAccounts;
          const targetKey = found === undefined ? host : found.identity.canonicalKey;
          const overrides = yield* withSettings(Accounts.inspectLayer(targetSetting, "space"));
          overridden = Object.hasOwn(overrides, targetKey);
        }
        return {
          host,
          ...(found === undefined ? {} : { repository: found.identity.canonicalKey }),
          accounts: [
            ...(Result.isSuccess(signedIn) ? signedIn.success : []).map((account) => ({
              login: account.login,
              source: "command" as const,
              active: account.active,
            })),
            ...(saved.host === host &&
            saved.login !== "" &&
            saved.token !== undefined &&
            saved.token.trim() !== ""
              ? [{ login: saved.login, source: "saved" as const, active: false }]
              : []),
          ],
          ...(Result.isFailure(signedIn) ? { unavailable: signedIn.failure.reason } : {}),
          chosen: Option.match(chosen, {
            onNone: () => null,
            onSome: ({ login, source, by }) => ({ login, source, by }),
          }),
          ...(overridden === undefined ? {} : { overridden }),
        };
      }),
    );

    yield* Command.handle(ChooseAccount, ({ host, login, folder, layer, inherit }, caller) =>
      Effect.gen(function* () {
        if (inherit && (login !== null || layer !== "space")) {
          return yield* new Command.Failure({
            reason: "Use login: null and layer: space to inherit an account.",
          });
        }
        const found = folder === undefined ? undefined : yield* identityOf(folder, caller);
        const targetSetting =
          found === undefined ? Accounts.HostAccounts : Accounts.ProjectAccounts;
        const targetKey = found === undefined ? host : found.identity.canonicalKey;
        const targetLayer = layer ?? "user";
        const choice =
          login ?? (targetLayer === "space" && !inherit ? Accounts.automatic : undefined);
        yield* settings
          .setEntry(targetSetting.id, targetLayer, targetKey, choice)
          .pipe(Effect.mapError(failure));
        return found === undefined ? {} : { repository: found.identity.canonicalKey };
      }),
    );

    yield* Command.handle(List, ({ folder, state, limit }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const pullRequests = repository.connection.pullRequests;
        const viewer = yield* pullRequests
          .getViewer({ cwd: repository.root, host: repository.host })
          .pipe(Effect.mapError(explain));
        const page = yield* pullRequests
          .listChangeRequests({
            ...ref(repository),
            state: state ?? "open",
            involvement: "all",
            viewer,
            limit: limit ?? 30,
          })
          .pipe(Effect.mapError(explain));
        return {
          pullRequests: page.items.map(entryOf),
          truncated: page.truncated || page.continues,
          repository: repository.repository,
          host: repository.host,
          viewer,
        };
      }),
    );

    const mergeMethodFor = (
      repository: Repository,
      { mergeCapabilities }: Pick<ProviderChangeRequestDetail, "mergeCapabilities">,
    ) =>
      withSettings(
        MergeMethod.preselected(
          repository.key,
          PullRequestMergeMethod.literals.filter((method) => mergeCapabilities[method]),
        ),
      );
    const withMergeMethod = (repository: Repository, detail: Detail) =>
      detail.mergeCapabilities === undefined
        ? Effect.succeed(detail)
        : Effect.map(
            mergeMethodFor(repository, { mergeCapabilities: detail.mergeCapabilities }),
            (mergeMethod) => (mergeMethod === undefined ? detail : { ...detail, mergeMethod }),
          );

    yield* Command.handle(Read, (input, caller) =>
      Effect.gen(function* () {
        const { repository, number } = yield* readablePull(input, caller);
        const detail = yield* readDetail(directly(repository, number));
        return yield* withMergeMethod(repository, detail);
      }),
    );

    yield* Command.handle(Diff, (input, caller) =>
      Effect.gen(function* () {
        const { repository, number } = yield* readablePull(input, caller);
        const { cursor } = input;
        const slice = yield* repository.connection.pullRequests
          .getDiff({
            ...ref(repository),
            number,
            ...(cursor === undefined ? {} : { cursor }),
          })
          .pipe(Effect.mapError(explain));
        const patch =
          slice.patch.length <= DIFF_MOST_CHARACTERS
            ? slice.patch
            : slice.patch.slice(0, slice.patch.lastIndexOf("\n", DIFF_MOST_CHARACTERS) + 1);
        return {
          patch,
          truncated: slice.truncated || patch.length < slice.patch.length,
          nextCursor: slice.nextCursor,
        };
      }),
    );

    yield* Command.handle(Find, ({ folder, branch }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const name = branch ?? (yield* currentBranch(repository.root));
        return { pullRequest: yield* findFor(repository, name) };
      }),
    );

    const linked = <A extends { readonly pullRequest: Summary }>(
      repository: Repository,
      result: A,
      threadId: string | undefined,
      caller: Caller,
    ) =>
      threadId === undefined
        ? linkCreated(caller, {
            pullRequest: namedOf(repository, result.pullRequest),
          }).pipe(Effect.as(result))
        : calls
            .run(
              "threads.linkPullRequest",
              { threadId, pullRequest: result.pullRequest.url },
              { who: "automation", level: caller.level, for: caller },
            )
            .pipe(
              Effect.match({
                onSuccess: () => result,
                onFailure: (error) => ({ ...result, linkError: error.message }),
              }),
            );

    yield* Command.handle(Create, ({ folder, title, body, base, head, draft, threadId }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const current = yield* currentBranch(repository.root).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const branch = head ?? current;
        if (branch === undefined) {
          return yield* new Command.Failure({
            reason: `${folder} has no branch checked out. Name the branch to open it from with head.`,
          });
        }
        if (ownsWork(caller)) {
          const running = yield* (yield* checkouts).running(repository.root);
          if (
            caller.thread === undefined ||
            !running.includes(caller.thread) ||
            branch !== current
          ) {
            return yield* new Command.Failure({
              reason:
                "An agent may open a pull request only from its own thread's branch, checked out in the folder its thread works in. Ask a person to open this one.",
            });
          }
        }
        const createsIn = repository.connection.sourceControl.createsChangeRequestsIn;
        if (repository.context !== undefined && createsIn !== undefined) {
          const same = yield* createsIn({
            cwd: repository.root,
            context: repository.context,
            repository: repository.repository,
          }).pipe(Effect.mapError(explain));
          if (!same) {
            return yield* new Command.Failure({
              reason: `This checkout's remotes would open the pull request in another repository than ${repository.repository}, which Unblock reads for it (gh prefers a remote named upstream or github to origin, and the one \`gh repo set-default\` chose to both). Open it from a checkout whose remotes lead to ${repository.repository}, or run \`gh repo set-default ${repository.repository}\` there.`,
            });
          }
        }
        const existing = yield* findFor(repository, branch);
        if (existing !== null && existing.state === "open") {
          return yield* linked(
            repository,
            { created: false, pullRequest: existing },
            threadId,
            caller,
          );
        }
        const baseBranch =
          base ??
          (yield* repository.connection.sourceControl
            .getDefaultBranch({
              cwd: repository.root,
              ...(repository.context === undefined ? {} : { context: repository.context }),
            })
            .pipe(Effect.mapError(explain)));
        if (baseBranch === null) {
          return yield* new Command.Failure({
            reason: `${repository.repository} has no default branch. Name the branch to merge into with base.`,
          });
        }
        const bodyFile = NodePath.join(dataFolder, `body-${NodeCrypto.randomUUID()}.md`);
        const answer = yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => NodeFS.writeFile(bodyFile, body ?? "", { mode: 0o600 }),
            catch: () =>
              new Command.Failure({ reason: "Unblock could not write the description down." }),
          }),
          () =>
            repository.connection.sourceControl
              .createChangeRequest({
                cwd: repository.root,
                ...(repository.context === undefined ? {} : { context: repository.context }),
                baseRefName: baseBranch,
                headSelector: branch,
                title,
                bodyFile,
                ...(draft === undefined ? {} : { draft }),
              })
              .pipe(Effect.mapError(explain)),
          () => Effect.promise(() => NodeFS.rm(bodyFile, { force: true })),
        );
        const created =
          answer === undefined ? yield* findFor(repository, branch) : summaryOf(answer);
        if (created === null) {
          return yield* new Command.Failure({
            reason: `${repository.host} accepted the pull request from ${branch}, but does not list it yet. Find it with source-control.find in a moment.`,
          });
        }
        return yield* linked(repository, { created: true, pullRequest: created }, threadId, caller);
      }),
    );

    yield* Command.handle(WritePullRequest, ({ folder, base, timeoutSeconds }, caller) =>
      Effect.gen(function* () {
        const [writer] = yield* ExtensionPoint.contributions(ThreadsWriter.point);
        if (writer === undefined) {
          return yield* new Command.Failure({
            reason: "No extension writes pull requests. Turn the threads extension on.",
          });
        }
        const repository = yield* repositoryAt(folder, caller);
        const headBranch = yield* currentBranch(repository.root);
        const baseBranch =
          base ??
          (yield* repository.connection.sourceControl
            .getDefaultBranch({
              cwd: repository.root,
              ...(repository.context === undefined ? {} : { context: repository.context }),
            })
            .pipe(Effect.mapError(explain)));
        if (baseBranch === null) {
          return yield* new Command.Failure({
            reason: `${repository.repository} has no default branch. Name the branch to merge into with base.`,
          });
        }
        const { git, host } = yield* services;
        const read = Effect.gen(function* () {
          const baseRef = yield* git.resolvePrimaryRemoteName(repository.root).pipe(
            Effect.flatMap((remote) =>
              git.resolveRemoteTrackingCommit({
                cwd: repository.root,
                refName: baseBranch,
                fallbackRemoteName: remote,
              }),
            ),
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => baseBranch),
          );
          const range = yield* git
            .readRangeContext(repository.root, baseRef)
            .pipe(Effect.mapError(explain));
          if (range.commitSummary.trim() === "") {
            return yield* new Command.Failure({
              reason: `${headBranch} has no commits that ${baseBranch} lacks, so there is nothing to write about. Commit first, or name another base.`,
            });
          }
          const readTemplate = repository.connection.sourceControl.readChangeRequestTemplate;
          const template =
            readTemplate === undefined
              ? undefined
              : Option.getOrUndefined(
                  yield* readTemplate({ cwd: repository.root, treeish: baseRef }),
                );
          const subjects = yield* host.git
            .execute({
              operation: "source-control.writePullRequest.subjects",
              cwd: repository.root,
              args: [...GitWriter.RECENT_SUBJECTS_ARGS],
            })
            .pipe(
              Effect.map((result) => GitWriter.subjectsOf(result.stdout)),
              Effect.orElseSucceed(() => []),
            );
          return {
            input: {
              baseBranch,
              headBranch,
              commitSummary: GitWriter.limitContext(
                range.commitSummary,
                GitWriter.limits.commitSummary,
              ),
              diffSummary: GitWriter.limitContext(range.diffSummary, GitWriter.limits.diffSummary),
              diffPatch: GitWriter.limitContext(range.diffPatch, GitWriter.limits.diffPatch),
              ...(template === undefined ? {} : { changeRequestTemplate: template }),
            },
            conventions: yield* GitWriter.conventions(repository.root, subjects),
          };
        });
        const written = yield* writer.implementation.pullRequest(read, {
          timeoutSeconds: timeoutSeconds ?? GitWriter.DEFAULT_TIMEOUT_SECONDS,
        });
        return {
          title: GitWriter.cut(written.title, GitWriter.textLimits.pullRequestTitle),
          body: GitWriter.cut(written.body, GitWriter.textLimits.pullRequestBody),
          baseBranch,
          headBranch,
          writtenBy: written.writtenBy,
        };
      }),
    );

    yield* Command.handle(CheckLogs, ({ folder, number, url: link, check, lines }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const pullRequests = repository.connection.pullRequests;
        const getCheckLogs = pullRequests.getCheckLogs;
        if (getCheckLogs === undefined) {
          return yield* new Command.Failure({
            reason: `${repository.host} does not give check logs.`,
          });
        }
        const detail = yield* pullRequests
          .getChangeRequest({
            ...ref(repository),
            number: yield* targetOf(repository, number, link),
          })
          .pipe(Effect.mapError(explain));
        const wanted: ReadonlyArray<ProviderCheckReference> = detail.checks.filter((each) =>
          check === undefined
            ? each.status === "failure" ||
              each.status === "cancelled" ||
              each.status === "action-required"
            : each.name === check,
        );
        if (wanted.length === 0) {
          return yield* new Command.Failure({
            reason:
              check === undefined
                ? "No check has failed on this pull request."
                : `This pull request has no check named ${check}.`,
          });
        }
        return yield* getCheckLogs({
          ...ref(repository),
          checks: wanted.map(({ name, url, nativeId }) =>
            nativeId === undefined ? { name, url } : { name, url, nativeId },
          ),
          tailLines: lines ?? 200,
        }).pipe(Effect.mapError(explain));
      }),
    );

    const acted = (repository: Repository, number: number) =>
      actionReads.after(followKey(repository, number), directly(repository, number)).pipe(
        Effect.flatMap((reader) => reader.detail),
        Effect.flatMap((read) =>
          reads.remember(repository.key, accountOf(repository), pullRequestOf(repository, read)),
        ),
        Effect.map(Option.some),
        Effect.catchCause((cause) =>
          Effect.logDebug("Could not read a pull request again after acting on it", cause).pipe(
            Effect.as(Option.none<PullRequests.PullRequest>()),
          ),
        ),
        Effect.tap(() => follower.refresh(followKey(repository, number), { force: true })),
        Effect.tap(() =>
          PubSub.publish(changes, {
            host: repository.host,
            repository: repository.repository,
            number,
          }),
        ),
        Effect.map(Option.getOrUndefined),
      );

    yield* Command.handle(Merge, ({ folder, number, url, expectedHeadSha, method }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const target = yield* targetOf(repository, number, url);
        const mergeMethod =
          method ??
          (yield* directly(repository, target).detail.pipe(
            Effect.mapError(explain),
            Effect.flatMap((detail) => mergeMethodFor(repository, detail)),
          ));
        yield* repository.connection.pullRequests
          .runAction({
            ...ref(repository),
            number: target,
            action: "merge",
            expectedHeadSha,
            ...(mergeMethod === undefined ? {} : { mergeMethod }),
          })
          .pipe(Effect.mapError(explain));
        const after = yield* acted(repository, target);
        return after === undefined
          ? {
              number: target,
              state: null,
              note: `${repository.host} accepted the merge, but reading the pull request afterwards failed. Do not merge again; source-control.read shows its state.`,
            }
          : { number: target, state: after.state };
      }),
    );

    yield* Command.handle(
      Respond,
      ({ folder, number, url, reviewThreadId, body, resolved }, caller) =>
        Effect.gen(function* () {
          if (body === undefined && (reviewThreadId === undefined || resolved === undefined)) {
            return yield* new Command.Failure({
              reason: "Pass body, or reviewThreadId with resolved.",
            });
          }
          if (reviewThreadId === undefined && resolved !== undefined) {
            return yield* new Command.Failure({ reason: "resolved needs reviewThreadId." });
          }
          const repository = yield* repositoryAt(folder, caller);
          const target = { ...ref(repository), number: yield* targetOf(repository, number, url) };
          const pullRequests = repository.connection.pullRequests;
          if (body !== undefined) {
            yield* (
              reviewThreadId === undefined
                ? pullRequests.comment({ ...target, body })
                : pullRequests.replyToThread({ ...target, threadId: reviewThreadId, body })
            ).pipe(Effect.mapError(explain));
          }
          if (reviewThreadId !== undefined && resolved !== undefined) {
            yield* pullRequests
              .setThreadResolution({ ...target, threadId: reviewThreadId, resolved })
              .pipe(
                Effect.mapError((error) =>
                  body === undefined
                    ? explain(error)
                    : new Command.Failure({
                        reason: `The reply was posted, but setting resolved failed: ${error.message} Retry without body.`,
                      }),
                ),
              );
          }
          yield* acted(repository, target.number);
          return { replied: body !== undefined, resolved: resolved ?? null };
        }),
    );

    yield* Command.handle(RerunChecks, ({ folder, number, url: link, check }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const pullRequests = repository.connection.pullRequests;
        const rerunChecks = pullRequests.rerunChecks;
        if (rerunChecks === undefined) {
          return yield* new Command.Failure({
            reason: `${repository.host} cannot re-run checks.`,
          });
        }
        const target = yield* targetOf(repository, number, link);
        const detail = yield* pullRequests
          .getChangeRequest({ ...ref(repository), number: target })
          .pipe(Effect.mapError(explain));
        const wanted: ReadonlyArray<ProviderCheckReference> = detail.checks.filter((each) =>
          check === undefined
            ? each.status === "failure" ||
              each.status === "cancelled" ||
              each.status === "action-required"
            : each.name === check,
        );
        if (wanted.length === 0) {
          return yield* new Command.Failure({
            reason:
              check === undefined
                ? "No check has failed on this pull request."
                : `This pull request has no check named ${check}.`,
          });
        }
        const outcomes = yield* rerunChecks({
          ...ref(repository),
          checks: wanted.map(({ name, url, nativeId }) =>
            nativeId === undefined ? { name, url } : { name, url, nativeId },
          ),
        }).pipe(Effect.mapError(explain));
        yield* acted(repository, target);
        return outcomes;
      }),
    );

    const placed = Effect.fnUntraced(function* (
      repository: Repository,
      number: number,
      comments: ReadonlyArray<ReviewComment>,
    ) {
      const drafts = new Map<ReviewComment, PullRequestReviewCommentDraft>();
      const unplaced = () => comments.filter((comment) => !drafts.has(comment));
      let cursor: string | undefined;
      for (let page = 0; page < REVIEW_DIFF_PAGES && unplaced().length > 0; page += 1) {
        const diff = yield* repository.connection.pullRequests
          .getDiff({ ...ref(repository), number, ...(cursor === undefined ? {} : { cursor }) })
          .pipe(Effect.mapError(explain));
        const positionOf = reviewPositionsInPatch(diff.patch, unplaced());
        for (const comment of unplaced()) {
          const side = comment.side ?? "new";
          const end = positionOf(comment.path, comment.line, side);
          const start =
            comment.startLine === undefined
              ? undefined
              : positionOf(comment.path, comment.startLine, side);
          if (end === null || start === null) continue;
          drafts.set(comment, {
            path: comment.path,
            ...(end.oldPath === undefined ? {} : { oldPath: end.oldPath }),
            position: end.position,
            ...(start === undefined ? {} : { startPosition: start.position }),
            body: comment.body,
          });
        }
        if (diff.nextCursor === null) break;
        cursor = diff.nextCursor;
      }
      const missing = unplaced()[0];
      if (missing !== undefined) {
        return yield* new Command.Failure({
          reason: `${missing.path} line ${missing.startLine ?? missing.line} (${missing.side ?? "new"} side) is not in this pull request's diff. Comment on a changed line or one shown around it.`,
        });
      }
      return comments.flatMap((comment) => drafts.get(comment) ?? []);
    });

    yield* Command.handle(
      Review,
      ({ folder, number, url, verdict, expectedHeadSha, body, comments }, caller) =>
        Effect.gen(function* () {
          if (verdict === "approve" && expectedHeadSha === undefined) {
            return yield* new Command.Failure({
              reason:
                "Approving needs expectedHeadSha: the headSha source-control.read reported for the commits you reviewed.",
            });
          }
          const repository = yield* repositoryAt(folder, caller);
          const target = yield* targetOf(repository, number, url);
          const drafts = yield* placed(repository, target, comments ?? []);
          yield* repository.connection.pullRequests
            .submitReview({
              ...ref(repository),
              number: target,
              verdict,
              body: body ?? "",
              comments: drafts,
              ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
            })
            .pipe(Effect.mapError(explain));
          const after = yield* acted(repository, target);
          return { number: target, ...(after === undefined ? {} : { url: after.url }) };
        }),
    );

    yield* Command.handle(Update, ({ folder, number, url, title, body, base, ready }, caller) =>
      Effect.gen(function* () {
        if (
          title === undefined &&
          body === undefined &&
          base === undefined &&
          ready === undefined
        ) {
          return yield* new Command.Failure({ reason: "Pass title, body, base or ready." });
        }
        const repository = yield* repositoryAt(folder, caller);
        const target = yield* targetOf(repository, number, url);
        const pullRequests = repository.connection.pullRequests;
        if (title !== undefined || body !== undefined || base !== undefined) {
          const update = pullRequests.updateChangeRequest;
          if (update === undefined) {
            return yield* new Command.Failure({
              reason: `${repository.host} does not let Unblock edit pull requests.`,
            });
          }
          yield* update({
            ...ref(repository),
            number: target,
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
            ...(base === undefined ? {} : { baseBranch: base }),
          }).pipe(Effect.mapError(explain));
        }
        if (ready !== undefined) {
          yield* pullRequests
            .runAction({ ...ref(repository), number: target, action: ready ? "ready" : "draft" })
            .pipe(
              Effect.mapError((error) =>
                title === undefined && body === undefined && base === undefined
                  ? explain(error)
                  : new Command.Failure({
                      reason: `The edit was made, but ${ready ? "marking it ready" : "moving it back to draft"} failed: ${explain(error).reason} Retry with only ready.`,
                    }),
              ),
            );
        }
        const after = yield* acted(repository, target);
        if (after === undefined) {
          return yield* new Command.Failure({
            reason: `${repository.host} accepted the edit, but reading the pull request afterwards failed. source-control.read shows it.`,
          });
        }
        return {
          number: after.number,
          title: after.title,
          url: after.url,
          state: after.state,
          isDraft: after.isDraft,
          headBranch: after.headBranch,
          baseBranch: after.baseBranch,
        };
      }),
    );

    yield* Command.handle(Checkout, ({ folder, number, url }, caller) =>
      Effect.gen(function* () {
        const repository = yield* repositoryAt(folder, caller);
        const target = yield* targetOf(repository, number, url);
        if (approvesShell(caller)) {
          return yield* new Command.Failure({
            reason:
              "Checking a pull request out runs the repository's hooks, which are shell commands, and this caller's shell commands need a person's approval. Run `gh pr checkout` in a shell instead.",
          });
        }
        yield* (yield* checkouts).exclusive(
          repository.root,
          caller,
          "checking a pull request out",
          repository.connection.sourceControl
            .checkoutChangeRequest({
              cwd: repository.root,
              ...(repository.context === undefined ? {} : { context: repository.context }),
              reference: String(target),
            })
            .pipe(Effect.mapError(explain)),
        );
        return { branch: yield* currentBranch(repository.root) };
      }),
    );

    yield* Command.handle(Refresh, ({ folder, number, url, force }, caller) =>
      Effect.gen(function* () {
        if (force === true && ownsWork(caller)) {
          return yield* new Command.Failure({
            reason: "Only a person may force an immediate pull request refresh.",
          });
        }
        const repository = yield* repositoryAt(folder, caller);
        yield* targetOf(repository, number, url);
        if (ownsWork(caller) && !(yield* reads.spend(accountOf(repository)))) {
          return yield* new Command.Failure({
            reason: `${repository.account.login} has read its share of pull requests for now. Refresh it again in a minute.`,
          });
        }
        yield* actionReads.forget(followKey(repository, number));
        yield* follower.refresh(
          followKey(repository, number),
          force === true ? { force: true } : undefined,
        );
        yield* PubSub.publish(changes, {
          host: repository.host,
          repository: repository.repository,
          number,
        });
        return {};
      }),
    );

    yield* Command.handle(Artifacts, (input, caller) =>
      Effect.gen(function* () {
        const resolved = yield* readablePull(input, caller);
        const list = resolved.repository.provider.implementation.artifacts;
        if (list === undefined) return { artifacts: [], supported: false };
        let sha = input.headSha;
        if (sha === undefined) {
          const detail = yield* resolved.repository.connection.pullRequests
            .getChangeRequest({ ...ref(resolved.repository), number: resolved.number })
            .pipe(Effect.mapError(explain));
          sha = detail.headSha ?? undefined;
        }
        if (sha === undefined) return { artifacts: [], supported: true };
        const items = yield* list(
          resolved.repository.account,
          resolved.repository.repository,
          sha,
        ).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.reason })));
        return { artifacts: items, supported: true };
      }),
    );

    yield* Command.handle(DownloadArtifact, (input, caller) =>
      Effect.gen(function* () {
        const resolved = yield* readablePull(input, caller);
        const download = resolved.repository.provider.implementation.downloadArtifact;
        if (download === undefined) {
          return yield* new Command.Failure({
            reason: `${resolved.repository.host} does not support downloading CI artifacts.`,
          });
        }
        return yield* download(
          resolved.repository.account,
          resolved.repository.repository,
          input.artifactId,
          input.name,
        ).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.reason })));
      }),
    );

    yield* Command.handle(CommitChecks, ({ folder, sha }, caller) =>
      Effect.gen(function* () {
        const { account, host, provider, repository } = yield* repositoryAt(folder, caller);
        const read = provider.implementation.commitChecks;
        if (read === undefined) {
          return yield* new Command.Failure({
            reason: `Unblock can’t read a commit’s checks on ${host}.`,
          });
        }
        const checks = yield* read(account, repository, sha).pipe(Effect.mapError(failure));
        return { state: stateOfChecks(checks), checks };
      }),
    );

    yield* Command.handle(
      PublishRelease,
      ({ folder, tag, title, notes, prerelease = false }, caller) =>
        Effect.gen(function* () {
          const { account, host, provider, repository } = yield* repositoryAt(folder, caller);
          const publish = provider.implementation.publishRelease;
          if (publish === undefined) {
            return yield* new Command.Failure({
              reason: `Unblock can’t publish releases on ${host}.`,
            });
          }
          return yield* publish(account, repository, {
            tag,
            title: title ?? tag,
            notes,
            prerelease,
          }).pipe(Effect.mapError(failure));
        }),
    );

    let sequence = Date.now();
    yield* Stream.handle(PullRequest, (input, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const { repository, number } = yield* readablePull(input, caller);
          return follower
            .follow(followKey(repository, number), {
              owner: repository.provider.implementation,
              stopped: `The ${repository.provider.extensionId} extension that reaches ${repository.host} was turned off or reloaded, so Unblock stopped following this pull request. Subscribe again once it is on.`,
              read: connectionFor(repository.provider, repository.account).pipe(
                Effect.flatMap((connection) => readerOf({ ...repository, connection }, number)),
                Effect.flatMap(readDetail),
                Effect.provideService(Registry, registry),
              ),
            })
            .pipe(
              EffectStream.mapEffect((item): Effect.Effect<Followed> =>
                item._tag === "unavailable"
                  ? Effect.succeed(item)
                  : Effect.map(withMergeMethod(repository, item.pullRequest), (pullRequest) => ({
                      ...item,
                      pullRequest,
                    })),
              ),
              EffectStream.map((item) => ({ sequence: ++sequence, item })),
            );
        }),
      ),
    );
  }),
});
