// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/story/Story.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as ProviderOps from "./ProviderOps.ts";
import { ProviderEvents } from "./ProviderEvents.ts";
import * as Runner from "./Runner.ts";
import * as Step from "./Step.ts";

export { Thread } from "./ThreadCommands.ts";
export type { StoryOptions, StoryRunner } from "./Runner.ts";
export type { Steps } from "./Step.ts";
export type { StoryProviderConfig } from "./StubAdapter.ts";

export const Story = {
  make: Runner.make,
  when: Step.when,
  rejected: Step.rejected,
  call: Step.call,
  tag: Step.tag,
  succeed: Step.succeed,
  fail: Step.fail,
  emit: Step.emit,
  projection: Step.projection,
  events: Step.events,
  runs: Step.runs,
  absent: Step.absent,
  browserFocus: Step.browserFocus,
  resumeQueuedRuns: Step.resumeQueuedRuns,
  advance: Step.advance,
  reconcile: Step.reconcile,
  runningTurn: Step.runningTurn,
  turnStarts: Step.turnStarts,
  turnInterrupts: Step.turnInterrupts,
};

/** The provider boundary: operation tokens matching any instance, error builders, and events. */
export const Provider = {
  ...Step.anyProvider,
  ...ProviderEvents,
  steerError: ProviderOps.steerError,
  steerDeclined: ProviderOps.steerDeclined,
  startError: ProviderOps.startError,
  interruptError: ProviderOps.interruptError,
  forkError: ProviderOps.forkError,
};
