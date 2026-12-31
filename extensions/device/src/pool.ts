import * as NodeTimers from "node:timers/promises";

import type { Action, Found, Host, Session, Snapshot } from "./host.ts";

const LOOK_EVERY = 30_000;
const COPY = /#(\d+)$/;

/** A device a pool can give. */
export type Model = Pick<Found, "id" | "name" | "platform" | "kind">;

/** A device a pool gave, until it is given back. */
export interface Held {
  /** What the pool calls it while it is held. */
  readonly serial: string;
  readonly screen: (signal: AbortSignal) => Promise<Session>;
  readonly snapshot: () => Promise<Snapshot>;
  readonly act: (action: Action) => Promise<void>;
  readonly screenshot: () => Promise<Buffer>;
  readonly end: () => Promise<void>;
  /** Settles when the pool took it back by itself. */
  readonly taken: Promise<void>;
}

export interface Options {
  readonly title: string;
  readonly models: () => Promise<ReadonlyArray<Model>>;
  /** How many devices may be held at once. */
  readonly most: () => number;
  /** Takes a device, and leaves none behind when it fails or `signal` ends it. */
  readonly open: (model: Model, signal: AbortSignal, thread?: string) => Promise<Held>;
}

interface Slot {
  readonly model: Model;
  readonly stop: AbortController;
  readonly opening: Promise<void>;
  readonly held: Held | undefined;
}

const copyOf = ({ id }: Model, number: number) => (number === 1 ? id : `${id}#${number}`);

/** Devices that run elsewhere and are held only while someone uses them. */
export const make = ({ title, models, most, open }: Options): Host => {
  const slots = new Map<string, Slot>();
  const watchers = new Map<string, number>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const find = (serial: string) => {
    const [id, slot] = [...slots].find(([, { held }]) => held?.serial === serial) ?? [];
    return id === undefined || slot?.held === undefined ? undefined : { id, held: slot.held };
  };
  const using = (serial: string) => {
    const found = find(serial);
    if (found === undefined) throw new Error(`${title} took this device back.`);
    return found.held;
  };

  const list = async (): Promise<ReadonlyArray<Found>> => {
    const offered = await models().catch((error: unknown) => {
      if (slots.size === 0) throw error;
      return [];
    });
    const inUse = [...slots].map(([id, { model, held }]): Found => {
      const [, copy] = COPY.exec(id) ?? [];
      return {
        ...model,
        id,
        name: copy === undefined ? model.name : `${model.name} (${copy})`,
        serial: held?.serial ?? id,
        state: held === undefined ? "starting" : "on",
      };
    });
    const free = offered.flatMap((model): ReadonlyArray<Found> => {
      let number = 1;
      while (slots.has(copyOf(model, number))) number++;
      if (number > 1 && slots.size >= most()) return [];
      const name = number === 1 ? model.name : `${model.name} (${number})`;
      return [{ ...model, id: copyOf(model, number), name, serial: undefined, state: "off" }];
    });
    return [...inUse, ...free];
  };

  const start = async (id: string, thread?: string) => {
    const known = slots.get(id);
    if (known !== undefined) return known.opening;
    const model = (await models()).find((each) => each.id === id.replace(COPY, ""));
    if (model === undefined) throw new Error(`${title} doesn't have this device any more.`);
    const again = slots.get(id);
    if (again !== undefined) return again.opening;
    if (slots.size >= most()) {
      throw new Error(
        `${title} gives ${most()} ${most() === 1 ? "device" : "devices"} at once. Turn one off, or allow more in Settings, under Devices.`,
      );
    }
    const stop = new AbortController();
    const drop = () => {
      if (slots.get(id)?.stop !== stop) return;
      slots.delete(id);
      changed();
    };
    const opening = open(model, stop.signal, thread).then(
      async (held) => {
        if (stop.signal.aborted) {
          await held.end().finally(drop);
          return;
        }
        slots.set(id, { model, stop, opening, held });
        void held.taken.then(drop);
        changed();
      },
      (error: unknown) => {
        drop();
        if (!stop.signal.aborted) throw error;
      },
    );
    slots.set(id, { model, stop, opening, held: undefined });
    changed();
    return opening;
  };

  const stop = async (id: string) => {
    const slot = slots.get(id);
    if (slot === undefined) return;
    slot.stop.abort();
    if (slot.held === undefined) return slot.opening.catch(() => {});
    slots.delete(id);
    changed();
    await slot.held.end();
  };

  return {
    list,
    start,
    stop,
    screen: async (serial, signal) => {
      const { screen } = using(serial);
      watchers.set(serial, (watchers.get(serial) ?? 0) + 1);
      signal.addEventListener(
        "abort",
        () => {
          const left = (watchers.get(serial) ?? 1) - 1;
          if (left > 0) watchers.set(serial, left);
          else watchers.delete(serial);
        },
        { once: true },
      );
      return screen(signal);
    },
    snapshot: async (serial) => using(serial).snapshot(),
    act: async (serial, action) => using(serial).act(action),
    screenshot: async (serial) => using(serial).screenshot(),
    // Whoever still watches it keeps it.
    release: async (serial) => {
      const found = find(serial);
      if (found !== undefined && !watchers.has(serial)) await stop(found.id);
    },
    follow: async (listener, signal) => {
      listeners.add(listener);
      let before = "";
      while (!signal.aborted) {
        const now = JSON.stringify(await list().catch(String));
        if (now !== before) listener();
        before = now;
        await NodeTimers.setTimeout(LOOK_EVERY, undefined, { signal }).catch(() => {});
      }
      listeners.delete(listener);
    },
    close: async () => {
      await Promise.allSettled([...slots.keys()].map(stop));
    },
  };
};
