import { type Caller, linkConnection } from "@unblock/contracts/caller";

/** An agent that did nothing with a device for this long no longer holds it. */
export const CLAIM_MOST = 10 * 60_000;
/** How long a person's touch keeps agents off a device. */
export const PERSON_HOLDS = 3_000;
/** How long an agent counts as in control after it acted: it reads and thinks between two steps. */
export const AGENT_ACTS = 30_000;

/**
 * A person at this machine, or at a paired device or a linked machine's window with full access;
 * never on a thread's behalf. A device can hold anything its owner is signed in to.
 */
export const isPerson = (caller: Caller) =>
  linkConnection(caller) ||
  ((caller.who ?? "person") === "person" &&
    caller.thread === undefined &&
    (caller.device === undefined || caller.level === "full-access"));

/** The thread of an agent that asks itself, not of an extension that says it asks for one. */
export const agentThread = ({ who, thread, extension }: Caller) =>
  who === "agent" && extension === undefined ? thread : undefined;

interface Use {
  holder?: { readonly thread: string; at: number };
  touchedAt?: number;
  actedAt?: number;
}

/**
 * Who may use each device on this machine. Only agents claim one, for their thread, and a claim
 * lapses by itself, so nothing stays locked by a thread that is gone or a link that dropped. A
 * thread that came over a link has that link in its id, so two machines' threads never mix.
 */
export const make = (now: () => number) => {
  const uses = new Map<string, Use>();
  const useOf = (deviceId: string) => {
    const use = uses.get(deviceId) ?? {};
    uses.set(deviceId, use);
    return use;
  };
  const holderOf = (deviceId: string) => {
    const holder = uses.get(deviceId)?.holder;
    return holder !== undefined && now() - holder.at < CLAIM_MOST ? holder : undefined;
  };
  const recent = (at: number | undefined, most: number) => at !== undefined && now() - at < most;

  return {
    /** Why `caller` can't claim the device, or undefined once it has. */
    claim: (deviceId: string, name: string, caller: Caller): string | undefined => {
      const thread = agentThread(caller);
      if (thread === undefined) return "Only a thread's agent opens a device. Use device.start.";
      const holder = holderOf(deviceId);
      if (holder !== undefined && holder.thread !== thread) {
        return `Another thread's agent is using ${name}. Use a different device, or ask the person to stop that agent.`;
      }
      useOf(deviceId).holder = { thread, at: now() };
      return undefined;
    },
    /** Whether the device was `caller`'s to give up. */
    release: (deviceId: string, caller: Caller) => {
      const holder = holderOf(deviceId);
      if (holder === undefined || holder.thread !== agentThread(caller)) return false;
      delete useOf(deviceId).holder;
      return true;
    },
    /** Whether `caller` may see the device's screen: a person any, an agent only what it claimed. */
    sees: (deviceId: string, caller: Caller) =>
      isPerson(caller) ||
      (agentThread(caller) !== undefined && holderOf(deviceId)?.thread === agentThread(caller)),
    /** Why `caller` can't act on the device now, or undefined, which counts as acting. */
    act: (deviceId: string, name: string, caller: Caller): string | undefined => {
      if (isPerson(caller)) return undefined;
      const holder = holderOf(deviceId);
      if (holder === undefined || holder.thread !== agentThread(caller)) {
        return `Open ${name} with device.open first.`;
      }
      const use = useOf(deviceId);
      if (recent(use.touchedAt, PERSON_HOLDS)) {
        return `The person is using ${name}. Wait a few seconds, then take a new snapshot.`;
      }
      holder.at = use.actedAt = now();
      return undefined;
    },
    touched: (deviceId: string) => {
      useOf(deviceId).touchedAt = now();
    },
    /** Whether an agent has the device's controls: it acted lately, and no person touched it since. */
    agentActing: (deviceId: string) => {
      const { actedAt = 0, touchedAt = 0 } = uses.get(deviceId) ?? {};
      return actedAt > touchedAt && recent(actedAt, AGENT_ACTS) && holderOf(deviceId) !== undefined;
    },
    /** A device that was turned off is nobody's. */
    forget: (deviceId: string) => uses.delete(deviceId),
  };
};
export type Claims = ReturnType<typeof make>;
