import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** What reads items for the inbox, such as the code hosts. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export const Kind = Schema.Literals(["pull_request", "issue"]);
export type Kind = typeof Kind.Type;

export const State = Schema.Literals(["open", "closed", "merged", "draft"]);
export type State = typeof State.Type;

/** Why an item needs the user, the strongest when several apply. */
export const Reason = Schema.Literals(["review_requested", "assigned", "mentioned", "authored"]);
export type Reason = typeof Reason.Type;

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
}

/** A project the inbox reads, and its folder on this machine. */
export interface Project {
  readonly projectId: string;
  readonly folder: string;
}

/** One account's read: everything that needs the user now, or why it could not be read. */
export type AccountRead =
  | { readonly account: string; readonly items: ReadonlyArray<Found> }
  | { readonly account: string; readonly error: string };

export interface Implementation {
  /**
   * Reads, for each account the source reads `projects` with, every item that
   * needs the user. `fresh` when a person asked, so a read the source would
   * otherwise leave for later is made now. An account with no sign-in is
   * reported with its error and not read.
   */
  readonly read: (input: {
    readonly projects: ReadonlyArray<Project>;
    readonly fresh: boolean;
  }) => Effect.Effect<ReadonlyArray<AccountRead>>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("inbox/source");
