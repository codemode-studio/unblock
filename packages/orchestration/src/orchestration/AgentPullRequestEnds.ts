// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/AgentPullRequestEnds.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { ThreadId } from "@unblock/orchestration-contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** A merge or close command an agent ran, with the pull requests it names. */
export interface AgentPullRequestEnd {
  readonly named: ReadonlySet<number> | "any";
  readonly succeeded: boolean;
}

/**
 * Each thread's merge and close commands, by item. One stays while it runs and, if it succeeded,
 * until the read at its end is done. That read ends the watch without a wake, so a goal must not
 * pause for the watch meanwhile.
 */
export class AgentPullRequestEnds extends Context.Service<
  AgentPullRequestEnds,
  { readonly byThread: Map<ThreadId, Map<string, AgentPullRequestEnd>> }
>()("un/orchestration-v2/AgentPullRequestEnds") {}

export const layer = Layer.sync(AgentPullRequestEnds, () => ({ byThread: new Map() }));

export const endsPullRequest = ({ named }: AgentPullRequestEnd, number: number) =>
  named === "any" || named.has(number);
