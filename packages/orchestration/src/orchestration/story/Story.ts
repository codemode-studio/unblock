// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/story/Story.ts
// at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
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
  shell: Step.shell,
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
  openSessionError: ProviderOps.openSessionError,
  interruptError: ProviderOps.interruptError,
  forkError: ProviderOps.forkError,
};
