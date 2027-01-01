export interface Entry {
  readonly at: string;
  readonly what: string;
}

const KEPT = 30;

/** What was done to each device lately, latest first, by a person or an agent. */
export const make = (now: () => number) => {
  const entries = new Map<string, ReadonlyArray<Entry>>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    of: (deviceId: string) => entries.get(deviceId),
    note: (deviceId: string, what: string) => {
      const entry = { at: new Date(now()).toISOString(), what };
      entries.set(deviceId, [entry, ...(entries.get(deviceId) ?? [])].slice(0, KEPT));
      for (const listener of listeners.get(deviceId) ?? []) listener();
    },
    follow: (deviceId: string, listener: () => void) => {
      const all = listeners.get(deviceId) ?? new Set();
      listeners.set(deviceId, all.add(listener));
      return () => {
        all.delete(listener);
        if (all.size === 0) listeners.delete(deviceId);
      };
    },
    forget: (deviceId: string) => entries.delete(deviceId),
  };
};
