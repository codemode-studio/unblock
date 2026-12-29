import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as Provider from "./provider.ts";
import * as PullRequestReads from "./pull-request-reads.ts";

const KEPT_MS = 60 * 60 * 1_000;

export interface Host {
  readonly implementation: Pick<Provider.Implementation, "currentNames">;
}

/**
 * What code hosts call repositories now. A renamed or moved one still answers to the name a
 * checkout's remote has, except in searches, which find nothing under it.
 */
export const make = (accounts: PullRequestReads.Accounts) => {
  const kept = new Map<string, { readonly name: string; readonly at: number }>();

  const current = Effect.fnUntraced(function* (
    host: Host,
    account: Provider.Account,
    repositories: ReadonlyArray<string>,
    fresh = false,
  ) {
    const reader = `${account.host}/${account.login}`;
    const keyOf = (repository: string) => `${reader}\n${repository.toLowerCase()}`;
    const ask = host.implementation.currentNames;
    const now = yield* Clock.currentTimeMillis;
    const due = repositories.filter((repository) => {
      const known = kept.get(keyOf(repository));
      return fresh || known === undefined || now - known.at >= KEPT_MS;
    });
    if (
      ask !== undefined &&
      due.length > 0 &&
      (yield* PullRequestReads.take(accounts, reader, 1, true)) === undefined
    ) {
      yield* ask(account, due).pipe(
        Effect.map((names) => {
          for (const repository of due) {
            kept.set(keyOf(repository), { name: names.get(repository) ?? repository, at: now });
          }
        }),
        Effect.catch((error) =>
          Effect.logDebug(`Could not ask what repositories are called now: ${error.reason}`),
        ),
      );
    }
    return (repository: string) => kept.get(keyOf(repository))?.name ?? repository;
  });

  return {
    current,
    /** What a command knows of the names of `repository`, as its checkout's remote calls it. */
    of: (host: Host, account: Provider.Account, repository: string) => ({
      currentName: Effect.map(current(host, account, [repository]), (nameOf) => nameOf(repository)),
      /** Whether `name` is this repository, under this name or one it had or has now. */
      isNamed: (name: string) =>
        name.toLowerCase() === repository.toLowerCase()
          ? Effect.succeed(true)
          : Effect.map(
              current(host, account, [repository, name]),
              (nameOf) => nameOf(repository).toLowerCase() === nameOf(name).toLowerCase(),
            ),
    }),
  };
};
