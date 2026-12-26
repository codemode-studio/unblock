import { type Caller, fenced, type LinkOrigin } from "@unblock/contracts/caller";
import type { OrchestrationV2LinkOrigin } from "@unblock/orchestration-contracts";

interface Stamped {
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Work from a link below full access reads every thread and changes only those that link started. */
export const mayChange = (caller: Caller, thread: Stamped) =>
  !fenced(caller) || thread.linkOrigin?.sessionId === caller.origin.link;

export const notStartedBy = (origin: LinkOrigin, threadId: string) =>
  `Thread ${threadId} wasn't started through ${origin.label}'s link, so work from that link can't change it.`;
