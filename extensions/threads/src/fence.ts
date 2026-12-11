import { type Caller, fenced, type LinkOrigin } from "@unblock/contracts/caller";
import type { OrchestrationV2LinkOrigin } from "@unblock/orchestration-contracts";

interface Stamped {
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Work from a link below full access sees and changes only the threads that link started. */
export const sees = (caller: Caller, thread: Stamped) =>
  !fenced(caller) || thread.linkOrigin?.sessionId === caller.origin.link;

export const notStartedBy = (origin: LinkOrigin, threadId: string) =>
  `Thread ${threadId} wasn't started through ${origin.label}'s link, so work from that link can't see or change it.`;
