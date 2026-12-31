import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Api } from "./api.ts";

/** Expo lists a session within seconds of making it. */
const LISTED_AFTER = 5 * 60_000;
/** No session outlives this, not even one that waited in Expo's queue. */
const RECORD_MOST = 24 * 60 * 60_000;

export interface Entry {
  readonly name: string;
  readonly project: string;
  readonly at: number;
}

/**
 * Every session asked of Expo, written down before it is, so that one left behind by a crash, a
 * lost answer or a failed stop is still found and stopped. Each bills the account while it runs.
 */
export const make = (path: string, now: () => number = Date.now) => {
  /** The ones in use, which `sweep` leaves alone. */
  const kept = new Set<string>();

  const read = (): ReadonlyArray<Entry> => {
    if (!NodeFS.existsSync(path)) return [];
    try {
      return JSON.parse(NodeFS.readFileSync(path, "utf8")) as ReadonlyArray<Entry>;
    } catch {
      throw new Error(`The record of Expo sessions at ${path} can't be read. Remove it.`);
    }
  };
  const write = (entries: ReadonlyArray<Entry>) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(`${path}.new`, JSON.stringify(entries));
    NodeFS.renameSync(`${path}.new`, path);
  };
  const forget = (name: string) => {
    kept.delete(name);
    write(read().filter((entry) => entry.name !== name));
  };

  return {
    keep: (name: string, project: string) => {
      write([...read(), { name, project, at: now() }]);
      kept.add(name);
    },
    /** It may still run: `sweep` stops it. */
    leave: (name: string) => void kept.delete(name),
    forget,
    /** Stops what was left behind. */
    sweep: async (api: Api) => {
      const left = read().filter(({ name }) => !kept.has(name));
      for (const project of new Set(left.map((entry) => entry.project))) {
        const active = await api.active(project).catch(() => undefined);
        for (const { name, at } of left.filter((entry) => entry.project === project)) {
          const running = active?.filter((session) => session.name === name) ?? [];
          const stopped = await Promise.allSettled(running.map(({ id }) => api.stop(id)));
          const isGone =
            active !== undefined &&
            stopped.every(({ status }) => status === "fulfilled") &&
            (running.length > 0 || now() - at > LISTED_AFTER);
          if (isGone || now() - at > RECORD_MOST) forget(name);
        }
      }
    },
  };
};
export type Ledger = ReturnType<typeof make>;
