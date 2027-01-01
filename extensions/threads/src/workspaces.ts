import type { AccessLevel, Caller } from "@unblock/contracts/caller";
import { ProviderOptionSelections } from "@unblock/orchestration-contracts/model";
import { ModelSelection } from "@unblock/orchestration-contracts/modelSelection";
import type * as ThreadLinks from "@unblock/orchestration/host/thread-links";
import { ExtensionPoint } from "@unblock/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export { RuntimeMode } from "@unblock/orchestration-contracts/providerPolicy";

/** Where a thread works and who its agent is, which threads offers and no other extension can supply. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export const AgentModelSelection = Schema.Struct({
  instanceId: Schema.String.annotate({ description: "An agent's `id` from threads.providers." }),
  model: Schema.String.annotate({
    description: "The `slug` of one of that agent's `models` from threads.providers.",
  }),
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
}).pipe(Schema.decodeTo(ModelSelection, SchemaTransformation.passthrough({ strict: false })));

export interface Workspace {
  /** The thread's worktree, or its project's root when it has none. */
  readonly folder: string;
  /** Who the thread's agent calls the kernel as now: its access mode, and the link that started it. */
  readonly agent: Caller;
  /** The thread's project. */
  readonly projectId: string;
  /** The thread that delegated this one, when it is a delegated task. */
  readonly delegatedBy?: string;
}

export interface LocalImportedMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface LocalImportInput {
  readonly source: string;
  readonly sourceThreadId: string;
  /** Null for No project, where the thread gets a private folder of its own. */
  readonly projectId: string | null;
  readonly title: string;
  readonly modelSelection: {
    readonly instanceId: string;
    readonly model: string;
  };
  readonly accessMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly pinned: boolean;
  readonly settled: boolean;
  readonly messages: ReadonlyArray<LocalImportedMessage>;
}

export interface LocalImportResult {
  readonly threadId: string;
  readonly created: boolean;
  readonly appended: number;
}

/** An agent's own sign-in program and the whole environment it runs in. */
export interface SignInProgram {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface ProjectScript {
  readonly id: string;
  readonly name: string;
  readonly command: string;
}

export interface Implementation {
  /** The thread's workspace, or undefined when there is no such thread. */
  readonly thread: (threadId: string) => Effect.Effect<Workspace | undefined>;
  /** Whether a project, not deleted, has this id. */
  readonly projectExists: (projectId: string) => Effect.Effect<boolean>;
  /** A saved script of a user project, not deleted, by its id, or undefined when none matches. */
  readonly projectScript?: (
    projectId: string,
    scriptId: string,
  ) => Effect.Effect<ProjectScript | undefined>;
  /** Each issue or pull request id mapped to its latest active thread, optionally within one project. */
  readonly linkedThreads?: (
    items: ReadonlyArray<ThreadLinks.Item>,
    projectId?: string,
  ) => Effect.Effect<ReadonlyMap<string, string>>;
  /**
   * Imports a run-less conversation by stable source id so the first message starts a fresh session
   * seeded with history. Importing it again appends the source's newer messages until it first runs here.
   */
  readonly importThread?: (input: LocalImportInput) => Effect.Effect<LocalImportResult, string>;
  /**
   * Moves a project's threads to No project, each to a private folder of its own, and forgets the
   * project. Answers why each thread that stayed did, which keeps the project.
   */
  readonly toNoProject?: (projectId: string) => Effect.Effect<ReadonlyArray<string>, string>;
  /**
   * Of the threads given, those that no longer exist, then each thread deleted from now on, whose
   * worktree goes with it.
   */
  readonly removed: (known: ReadonlyArray<string>) => Stream.Stream<string>;
  /**
   * What signs an agent in from a terminal, by its id and one of its sign-in methods. Stops the
   * sessions on the account it replaces.
   */
  readonly signIn?: (
    instanceId: string,
    methodId: string | undefined,
  ) => Effect.Effect<SignInProgram, string>;
  /** Keeps `secret`, such as a credential a thread's agent can print, out of every thread's history until the Scope closes. */
  readonly keepOut?: (secret: string) => Effect.Effect<void, never, Scope.Scope>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/workspaces");

/** What an extension says about its runs whose steps are threads. */
export interface Runs {
  /** The access its run `reference` works at while it can still take a step's answer. */
  readonly levelOf: (reference: string) => Effect.Effect<AccessLevel | undefined>;
  /**
   * Why nothing may start in the thread `threadId` of `reference` now, such as while it moves to
   * another machine. Asked as a run is about to be written, whatever started it.
   */
  readonly heldBy?: (reference: string, threadId: string) => Effect.Effect<string | undefined>;
}

/** Keeps a caller below a run's level from driving the threads whose answers the run takes. */
export const runs = ExtensionPoint.make<Descriptor, Runs>("threads/runs");
