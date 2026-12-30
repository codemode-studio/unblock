import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Value = Schema.Struct({ value: Schema.String, title: Schema.String });
export type Value = typeof Value.Type;

/** A way to narrow the inbox by the values items carry under its id in `Found.facets`. */
export const Filter = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.optional(Schema.String),
  /** Every value it takes; without them, the values stored items carry are offered. */
  values: Schema.optional(Schema.Array(Value)),
});
export type Filter = typeof Filter.Type;

/** An order by the number items carry under `rank` in `Found.ranks`; items without one come last. */
export const Sort = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.optional(Schema.String),
  rank: Schema.String,
  descending: Schema.Boolean,
});
export type Sort = typeof Sort.Type;

/** What reads items for the inbox, such as the code hosts, and how its items can be narrowed and ordered. */
export const Descriptor = Schema.Struct({
  title: Schema.String,
  filters: Schema.optional(Schema.Array(Filter)),
  sorts: Schema.optional(Schema.Array(Sort)),
});
export type Descriptor = typeof Descriptor.Type;

export const Kind = Schema.Literals(["pull_request", "issue"]);
export type Kind = typeof Kind.Type;

export const State = Schema.Literals(["open", "closed", "merged", "draft"]);
export type State = typeof State.Type;

/** Why an item needs the user, the strongest when several apply. */
export const Reason = Schema.Literals(["review_requested", "assigned", "mentioned", "authored"]);
export type Reason = typeof Reason.Type;

export const Author = Schema.Struct({
  login: Schema.String,
  avatarUrl: Schema.optional(Schema.String),
});
export type Author = typeof Author.Type;

/** How the checks on a pull request's latest commit stand together. */
export const Checks = Schema.Literals(["passing", "failing", "pending"]);
export type Checks = typeof Checks.Type;

/** A pull request or issue as a source lists it. */
export interface Found {
  readonly kind: Kind;
  /** The repository on its host, such as "donnes/unblock". */
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: State;
  readonly reason: Reason;
  /** When it last changed upstream, as an ISO time. */
  readonly updatedAt: string;
  /** The project whose repository it belongs to. */
  readonly project?: string;
  readonly author?: Author;
  /** The lines a pull request adds. */
  readonly additions?: number;
  /** The lines a pull request removes. */
  readonly deletions?: number;
  readonly checks?: Checks;
  /** Its values for each of the source's filters, by filter id. */
  readonly facets?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Its number for each of the source's sorts, by rank. */
  readonly ranks?: Readonly<Record<string, number>>;
}

/** A project the inbox reads, and its folder on this machine. */
export interface Project {
  readonly projectId: string;
  readonly folder: string;
}

/** One repository's part of an account's read: what it lists, or why it could not be read. */
export type RepositoryRead =
  | {
      /** As the repository's items name it. */
      readonly repository: string;
      /** The projects whose folder is a checkout of it. */
      readonly projects: ReadonlyArray<string>;
      readonly items: ReadonlyArray<Found>;
      /**
       * The oldest change a search that was cut at its newest rows reached, as an ISO time, or
       * null when nothing was cut. An item that last changed before it may be missing.
       */
      readonly reachedBack: string | null;
    }
  | {
      readonly repository: string;
      readonly projects: ReadonlyArray<string>;
      readonly error: string;
    };

/** One account's read: each repository it read, or why none was read. */
export type AccountRead =
  | { readonly account: string; readonly repositories: ReadonlyArray<RepositoryRead> }
  | { readonly account: string; readonly error: string };

/** A project, folder or host a source could not place under an account, and why. */
export interface Unplaced {
  readonly name: string;
  readonly error: string;
}

export interface Read {
  readonly accounts: ReadonlyArray<AccountRead>;
  /**
   * While anything is unplaced, items of the accounts and repositories missing from `accounts`
   * are kept as they are; once nothing is, they are closed out.
   */
  readonly unplaced: ReadonlyArray<Unplaced>;
}

export interface RepositoryOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface RepositoryOptionsResult {
  readonly options: ReadonlyArray<RepositoryOption>;
  readonly note?: string | undefined;
}

export interface Implementation {
  /**
   * Reads, for each account the source reads `projects` with, every item that needs the user,
   * per repository. `fresh` when a person asked, so a read the source would otherwise leave for
   * later is made now. An account, repository or project that could not be read is reported
   * with why, never left out.
   */
  readonly read: (input: {
    readonly projects: ReadonlyArray<Project>;
    readonly fresh: boolean;
  }) => Effect.Effect<Read>;
  /**
   * Optional live repository/container list for automation triggers and pickers
   * (e.g. GitHub repositories, Linear teams, Jira projects).
   */
  readonly repositories?: (query?: string) => Effect.Effect<RepositoryOptionsResult>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("inbox/source");
