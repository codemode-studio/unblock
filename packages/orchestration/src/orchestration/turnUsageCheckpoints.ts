// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/turnUsageCheckpoints.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type * as ProviderAdapter from "@unblock/provider-core/server/ProviderAdapter";
import * as Equal from "effect/Equal";

type TurnUpdate = Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_turn.updated" }>;
const CHECKPOINT_MS = 10_000;

// Only the root turn of one live attempt. Native children have independent
// lifetimes and can be handed off, so their snapshots never enter this buffer.
export function makeTurnUsageCheckpoints() {
  let previous: TurnUpdate["providerTurn"] | undefined;
  let pending: TurnUpdate | undefined;
  let deadline = Infinity;
  const finish = () => {
    const flush = pending;
    pending = undefined;
    previous = undefined;
    deadline = Infinity;
    return flush;
  };
  return {
    dueAt: () => (pending ? deadline : Infinity),
    takeDue(now: number) {
      if (!pending || now < deadline) return;
      const flush = pending;
      pending = undefined;
      deadline = now + CHECKPOINT_MS;
      return flush;
    },
    finish,
    offer(event: TurnUpdate, now: number, immediate: boolean) {
      const turn = event.providerTurn;
      if (
        !immediate &&
        turn.status === "running" &&
        turn.tokenUsage &&
        previous?.tokenUsage &&
        now < deadline &&
        Equal.equals(
          {
            ...turn,
            tokenUsage: previous.tokenUsage,
            // A weak ref can move with every reply. It waits with the counters.
            ...(turn.nativeTurnRef?.strength === "weak"
              ? { nativeTurnRef: previous.nativeTurnRef }
              : {}),
          },
          previous,
        )
      ) {
        pending = event;
        return { hold: true };
      }
      // A newer full snapshot supersedes the held counters. An ending turn
      // without counters inherits them from the persisted projection.
      const flush = turn.id !== pending?.providerTurn.id || !turn.tokenUsage ? pending : undefined;
      pending = undefined;
      previous = turn;
      deadline = now + CHECKPOINT_MS;
      return { flush, hold: false };
    },
  };
}
