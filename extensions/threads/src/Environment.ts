import type { Caller } from "@unblock/contracts/caller";
import { THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV } from "@unblock/contracts/kernel";
import { ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An extension that adds variables to the processes of a thread's agent. */
export const Descriptor = Schema.Struct({ title: Schema.String });
export type Descriptor = typeof Descriptor.Type;

export interface Session {
  /** The folder the thread works in: its worktree, or its project's folder. */
  readonly folder: string;
  /** The thread's agent, as its commands are called. */
  readonly caller: Caller;
}

export interface Implementation {
  /**
   * The variables the agent's processes get for one session, asked for as it
   * starts. They are never stored; a failure leaves this extension's out.
   */
  readonly variables: (session: Session) => Effect.Effect<Readonly<Record<string, string>>>;
}

export const point = ExtensionPoint.make<Descriptor, Implementation>("threads/environment");

const RESERVED = new Set([THREAD_CREDENTIAL_ENV, THREAD_SOCKET_ENV, "PATH", "PATH_SEPARATOR"]);

/**
 * What every contribution gives `session`, in the order they were made. A
 * variable two contributions set goes to neither, as a host two extensions
 * claim does, and the thread's own credential and PATH are never theirs.
 */
export const variablesFor = (
  contributions: ReadonlyArray<ExtensionPoint.Contribution<Descriptor, Implementation>>,
  session: Session,
) =>
  Effect.gen(function* () {
    const given = yield* Effect.forEach(
      contributions,
      (contribution) =>
        contribution.implementation
          .variables(session)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `${contribution.extensionId} gave a thread's agent no variables`,
                cause,
              ).pipe(Effect.as({})),
            ),
          ),
      { concurrency: "unbounded" },
    );
    const owners = new Map<string, number>();
    for (const variables of given) {
      for (const name of Object.keys(variables)) owners.set(name, (owners.get(name) ?? 0) + 1);
    }
    const merged: Record<string, string> = {};
    for (const variables of given) {
      for (const [name, value] of Object.entries(variables)) {
        if (!RESERVED.has(name) && owners.get(name) === 1) merged[name] = value;
      }
    }
    return merged;
  });
