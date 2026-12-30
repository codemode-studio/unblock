import { type Caller, fenced, type LinkOrigin } from "@unblock/contracts/caller";
import { readsSignedOut } from "@unblock/orchestration/host/pull-request-host";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@unblock/orchestration-contracts";

interface Stamped {
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Work from a link below full access reads every thread and changes only those that link started. */
export const mayChange = (caller: Caller, thread: Stamped) =>
  !fenced(caller) || thread.linkOrigin?.sessionId === caller.origin.link;

export const notStartedBy = (origin: LinkOrigin, threadId: string) =>
  `Thread ${threadId} wasn't started through ${origin.label}'s link, so work from that link can't change it.`;

type Links = Pick<
  OrchestrationV2ThreadShell,
  "linkedPullRequest" | "pullRequests" | "branchPullRequest" | "issues"
>;

const NO_LINKS = {
  linkedPullRequest: undefined,
  pullRequests: undefined,
  branchPullRequest: undefined,
  issues: undefined,
} satisfies Links;

/**
 * The thread as `caller` may read it. What this machine's accounts read about its pull requests and
 * issues stays off a limited link until a person here adopts the thread, whenever it was stored.
 */
export const asReadBy = <Thread extends Stamped & Links>(caller: Caller, thread: Thread): Thread =>
  fenced(caller) && readsSignedOut(thread) ? { ...thread, ...NO_LINKS } : thread;

export const projectionReadBy = (
  caller: Caller,
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection => ({
  ...projection,
  thread: asReadBy(caller, projection.thread),
});

/**
 * A thread's events in order, as `caller` may read them. A link's own event doesn't say where its
 * thread came from, so that is followed from `thread` and each event that holds the whole thread.
 */
export const eventsReadBy = (caller: Caller, thread: Stamped) => {
  let latest = thread;
  return (event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent | undefined => {
    if (event.type === "thread.pull-request-link-updated") {
      return fenced(caller) && readsSignedOut(latest) ? undefined : event;
    }
    if (!("lineage" in event.payload)) return event;
    latest = event.payload;
    return { ...event, payload: asReadBy(caller, event.payload) } as OrchestrationV2DomainEvent;
  };
};
