import { type Caller, fenced, type LinkOrigin } from "@unblock/contracts/caller";
import type { OrchestrationV2LinkOrigin } from "@unblock/orchestration-contracts";

interface Stamped {
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Work from a link below full access reads every thread and changes only those that link started. */
export const mayChange = (caller: Caller, thread: Stamped) =>
  !fenced(caller) || thread.linkOrigin?.sessionId === caller.origin.link;

/**
 * This machine asking another for `caller`, at no more than its level. It keeps what holds the
 * caller to this machine: its link, or the limited device that asked.
 */
export const askingFor = (caller: Caller): Caller => ({
  who: "kernel",
  level: caller.level,
  ...(caller.origin === undefined ? {} : { origin: caller.origin }),
  ...(caller.askedFrom === undefined ? {} : { askedFrom: caller.askedFrom }),
});

export const notStartedBy = (origin: LinkOrigin, threadId: string) =>
  `Thread ${threadId} wasn't started through ${origin.label}'s link, so work from that link can't change it.`;
