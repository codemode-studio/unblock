import * as PullRequestHost from "@unblock/orchestration/host/pull-request-host";
import { ExtensionPoint, Registry } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ToolCall } from "./tool-calls.ts";

export type PullRequest = PullRequestHost.PullRequest;
export type Change = PullRequestHost.Change;
export type Named = PullRequestHost.Named;
export type WatchRead = PullRequestHost.WatchRead;
export const Unavailable = PullRequestHost.PullRequestHostError;

/** An extension that finds and reads threads' pull requests on the code hosts it reaches. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

/**
 * What `threads` asks of a code host for its threads. It asks only for the
 * folders its threads work in, and the implementation decides how often a
 * read reaches the host; `fresh` says the caller has reason to read now.
 */
export type Implementation = PullRequestHost.PullRequestHost["Service"] & {
  /**
   * The pull requests a finished tool call of a thread working in `cwd` opened, or was told its
   * branch already has, as their host names them.
   */
  readonly created?: (input: {
    readonly cwd: string;
    readonly call: ToolCall;
  }) => Effect.Effect<ReadonlyArray<Named>, PullRequestHost.PullRequestHostError>;
};

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/pull-requests");

const none = new PullRequestHost.PullRequestHostError({
  detail: "No extension reads pull requests. Turn on source-control.",
});

/**
 * The orchestrator's way to its threads' pull requests, through whichever
 * extensions contribute to the point now: the first that knows a branch's
 * or a pull request's answers.
 */
export const layer = (registry: Registry["Service"]) => {
  const implementations = ExtensionPoint.contributions(point).pipe(
    Effect.map((all) => all.map((each) => each.implementation)),
    Effect.provideService(Registry, registry),
  );
  return Layer.succeed(PullRequestHost.PullRequestHost, {
    branch: (input) =>
      Effect.gen(function* () {
        for (const each of yield* implementations) {
          const found = yield* each.branch(input);
          if (found !== null) return found;
        }
        return null;
      }),
    read: (input) =>
      Effect.flatMap(implementations, (all) =>
        all.length === 0
          ? Effect.fail(none)
          : Effect.firstSuccessOf(all.map((each) => each.read(input))),
      ),
    watchRead: (input) =>
      Effect.flatMap(implementations, (all) => {
        const readers = all.flatMap((each) =>
          each.watchRead === undefined ? [] : [each.watchRead],
        );
        return readers.length === 0
          ? Effect.fail(none)
          : Effect.firstSuccessOf(readers.map((watchRead) => watchRead(input)));
      }),
    changes: ExtensionPoint.watch(point).pipe(
      Stream.provideService(Registry, registry),
      Stream.switchMap((all) =>
        Stream.mergeAll(
          all.map((each) => each.implementation.changes),
          {
            concurrency: "unbounded",
          },
        ),
      ),
    ),
  });
};
