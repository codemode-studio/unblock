import { PullRequestMergeMethod } from "@unblock/orchestration-contracts";
import { Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Accounts from "./accounts.ts";

export const Preferred = Setting.make("source-control.mergeMethod", {
  title: "Preferred merge method",
  description:
    "Picking a merge method in a pull request saves it here. Used where the repository has no default of its own.",
  sync: true,
  schema: Schema.NullOr(PullRequestMergeMethod),
  default: null,
  ui: { page: "source-control", scopes: ["user", "space"], hidden: true },
});

export const RepositoryDefaults = Setting.make("source-control.projectMergeMethods", {
  title: "Merge method for a repository",
  description:
    'The method preselected in one repository, keyed by its identity, such as {"github.com/donnes/monodrive": "rebase"}.',
  sync: true,
  schema: Schema.Record(Schema.String, PullRequestMergeMethod),
  default: {},
  mergesKeys: true,
  ui: { page: "source-control", scopes: ["user", "space", "project"], hidden: true },
});

/**
 * The method to merge with when none is named: the repository's default, the user's last
 * choice, squash, or the first one, each only when `allowed` has it.
 */
export const preselected = Effect.fnUntraced(function* (
  repository: string,
  allowed: ReadonlyArray<PullRequestMergeMethod>,
) {
  const shared = yield* Accounts.inspectLayer(RepositoryDefaults, "user");
  const space = yield* Accounts.inspectLayer(RepositoryDefaults, "space");
  const preferred = yield* Setting.get(Preferred).pipe(Effect.orElseSucceed(() => null));
  const wishes = [space[repository] ?? shared[repository], preferred, "squash" as const];
  return wishes.find((wish) => wish != null && allowed.includes(wish)) ?? allowed[0];
});
