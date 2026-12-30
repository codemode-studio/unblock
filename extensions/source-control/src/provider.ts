import type { IssueTrackerApi } from "@unblock/source-control-core/server/IssueTracker";
import type { PullRequestProviderApi } from "@unblock/source-control-core/server/PullRequestProvider";
import type { SourceControlHost } from "@unblock/source-control-core/server/SourceControlHost";
import type { SourceControlProvider } from "@unblock/source-control-core/server/SourceControlProvider";
import { PullRequestCheckStatus } from "@unblock/orchestration-contracts";
import * as Environment from "@unblock/extension-threads/environment";
import type { ToolCall } from "@unblock/extension-threads/tool-calls";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/** A code host, as `source-control.hosts` lists it. */
export const Descriptor = Schema.Struct({
  /** The provider kind repository identities name, such as "github". */
  kind: Schema.String,
  title: Schema.String,
  /** The hosts it serves, such as "github.com". */
  hosts: Schema.Array(Schema.String),
  /** The host's own command that holds its sign-ins, such as "gh". */
  command: Schema.optional(Schema.String),
  /** Every variable `agentVariables` sets, and which hold a token. */
  agentVariables: Schema.optional(Schema.Array(Environment.Variable)),
});
export type Descriptor = typeof Descriptor.Type;

/** An account the host's command is signed in to. */
export interface SignedIn {
  readonly login: string;
  /** The account the command uses when none is named. */
  readonly active: boolean;
}

/** Why the host's command could not answer, in words the user can act on. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("SourceControlUnavailable", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** The account a connection acts as, and how to get its token for one request. */
export interface Account {
  readonly host: string;
  readonly login: string;
  readonly source: "command" | "saved";
  readonly token: Effect.Effect<Redacted.Redacted<string>, Unavailable>;
}

/** One account's way into a host. */
export interface Connection {
  readonly sourceControl: SourceControlProvider["Service"];
  readonly pullRequests: PullRequestProviderApi;
  /** The host's own issue tracker, where it has one. */
  readonly issues?: IssueTrackerApi;
}

/** Where an issue lives on a host: its repository, and its key there. */
export interface IssueAddress {
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}

/** Where a pull request lives on a host: its repository, and its number there. */
export interface ChangeRequestAddress {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

export type { ToolCall };

/** An item a tool call says it opened, by its web URL. */
export interface CreatedItem {
  readonly kind: "pull-request" | "issue";
  readonly url: string;
  /** The host refused a second pull request for the branch and named the one it has. */
  readonly existed: boolean;
}

/** One repository returned by a code host provider for live pickers (e.g. automations). */
export const RepositorySummary = Schema.Struct({
  fullName: Schema.String,
  description: Schema.optional(Schema.String),
  private: Schema.optional(Schema.Boolean),
});
export type RepositorySummary = typeof RepositorySummary.Type;
export interface RepositoryList {
  readonly items: ReadonlyArray<RepositorySummary>;
  readonly truncated: boolean;
}

/** One CI workflow run artifact exposed by a code host provider. */
export const WorkflowArtifact = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  sizeBytes: Schema.Int,
  expired: Schema.Boolean,
  createdAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  workflowName: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
});
export type WorkflowArtifact = typeof WorkflowArtifact.Type;

export const DownloadedArtifact = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  sizeBytes: Schema.Int,
});
export type DownloadedArtifact = typeof DownloadedArtifact.Type;

/** A check of one commit, by the statuses a pull request's checks have. */
export const CommitCheck = Schema.Struct({
  name: Schema.String,
  status: PullRequestCheckStatus,
  url: Schema.NullOr(Schema.String),
});
export type CommitCheck = typeof CommitCheck.Type;

export interface NewRelease {
  readonly tag: string;
  readonly title: string;
  readonly notes: string;
  readonly prerelease: boolean;
}

export interface PublishedRelease {
  /** False when the tag already had a release, which is left as it is. */
  readonly created: boolean;
  readonly url: string;
}

/** What source-control lends a provider that reads its hosts by itself, for those hosts only. */
export interface Lent {
  /** The account Unblock acts as for `repository`, or for the host when none is named. */
  readonly accountFor: (host: string, repository?: string) => Effect.Effect<Account, Unavailable>;
  /** Counts one background read against the account's share, false when it has none left now. */
  readonly spend: (account: Account) => Effect.Effect<boolean>;
  /** Stops every background read as `account` until a rate limit's reset. */
  readonly pause: (account: Account, until: number | undefined) => Effect.Effect<void>;
}

export interface Implementation {
  /** Called with what a provider that reads its hosts by itself needs, until the scope closes. */
  readonly lend?: (lent: Lent) => Effect.Effect<void, never, Scope.Scope>;
  /** The accounts the host's command is signed in to on `host`, checked with the host, so it may reach the network. */
  readonly signedIn: (host: string) => Effect.Effect<ReadonlyArray<SignedIn>, Unavailable>;
  /** The login the host's command uses on `host` when none is named, read without a request; null when it has none. */
  readonly active: (host: string) => Effect.Effect<string | null, Unavailable>;
  /** The token of `login` on `host`, asked of the host's command by name. */
  readonly token: (
    host: string,
    login: string,
  ) => Effect.Effect<Redacted.Redacted<string>, Unavailable>;
  /**
   * The variables that make the host's command, and Git over HTTPS through
   * it, act as one account in an agent's processes: with its token, or with
   * none when the chosen account's token could not be had, so they act as no
   * account rather than whichever one the command has active.
   */
  readonly agentVariables?: (
    host: string,
    token: Redacted.Redacted<string> | null,
  ) => Effect.Effect<Readonly<Record<string, string>>>;
  /** The repository and key an issue's web URL names on one of the hosts, or null when it names none. */
  readonly issueUrl?: (url: string) => Effect.Effect<IssueAddress | null>;
  /** The repository and number a pull request's web URL names on one of the hosts, or null when it names none. */
  readonly changeRequestUrl?: (url: string) => Effect.Effect<ChangeRequestAddress | null>;
  /**
   * What a finished tool call says it opened on one of the hosts, read from the call alone. Every
   * finished call is asked about, so it does no work for one that has nothing to do with the hosts.
   */
  readonly created?: (call: ToolCall) => ReadonlyArray<CreatedItem>;
  /** Whether the hosts' issue trackers could name an issue by `key`; one they could not belongs to another tracker. */
  readonly isIssueKey?: (key: string) => boolean;
  /** Builds a connection that acts as `account` for as long as the scope lasts. */
  readonly connect: (
    account: Account,
  ) => Effect.Effect<Connection, never, Scope.Scope | SourceControlHost>;
  /** Lists repositories accessible to `account` (optionally filtered by `query`) for live pickers. */
  readonly repositories?: (
    account: Account,
    query?: string,
  ) => Effect.Effect<RepositoryList, Unavailable>;
  /**
   * What the host calls each of `repositories` now, by the name asked for, when a renamed or moved
   * one still answers to its old name. Leaves out any the account cannot see.
   */
  readonly currentNames?: (
    account: Account,
    repositories: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, string>, Unavailable>;
  /** Where the host serves the small picture of a person, from an `avatarUrl` it gave; null when the address isn't the host's own. */
  readonly avatar?: (url: string) => Effect.Effect<string | null>;
  /** Lists CI workflow run artifacts attached to `headSha` in `repository`. */
  readonly artifacts?: (
    account: Account,
    repository: string,
    headSha: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowArtifact>, Unavailable>;
  /** Lists the checks of one commit, such as the one a tag names. */
  readonly commitChecks?: (
    account: Account,
    repository: string,
    sha: string,
  ) => Effect.Effect<ReadonlyArray<CommitCheck>, Unavailable>;
  /** Publishes the release of a pushed tag, or answers with the one it has. */
  readonly publishRelease?: (
    account: Account,
    repository: string,
    release: NewRelease,
  ) => Effect.Effect<PublishedRelease, Unavailable>;
  /** Downloads a CI workflow artifact archive to a safe local folder. */
  readonly downloadArtifact?: (
    account: Account,
    repository: string,
    artifactId: string,
    name: string,
  ) => Effect.Effect<DownloadedArtifact, Unavailable>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("source-control/provider");
