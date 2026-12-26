import type { Input, Session, Size } from "./host.ts";

/** A viewer this far behind skips to the next whole picture instead of catching up. */
const BEHIND_MOST = 30;
/** How long the encoder gets to answer before it is asked for a whole picture again. */
const ASK_AGAIN_MS = 2_500;

export interface Picture {
  readonly key: boolean;
  readonly data: string;
}

/** How to open the screen of a device, which its tools call `serial` for now. */
export interface Source {
  readonly serial: string;
  readonly open: (signal: AbortSignal) => Promise<Session>;
}

interface Viewer {
  readonly queued: Array<Picture>;
  /** Shows nothing until a whole picture comes. */
  waiting: boolean;
  wake: (() => void) | undefined;
}

interface Screen {
  readonly serial: string;
  readonly viewers: Set<Viewer>;
  readonly session: Promise<Session>;
  readonly stop: AbortController;
  /** Settles when the encoder is gone from the device. */
  readonly over: Promise<void>;
  size: Size | undefined;
  /** When a whole picture was last asked for, until it comes. */
  asked: number | undefined;
  ended: string | undefined;
  /** The watcher whose finger is down, and where. */
  finger:
    | { readonly watcher: string | undefined; readonly x: number; readonly y: number }
    | undefined;
}

/** One encoder per device, shared by everyone who watches it and stopped after the last one leaves. */
export const make = () => {
  const screens = new Map<string, Screen>();
  /** The encoders on their way out, so a new one waits for its device's last. */
  const leaving = new Map<string, Promise<void>>();

  /** Lifts a finger left down. Android would keep it pressed even after the encoder is gone. */
  const lift = async (screen: Screen) => {
    const { finger, size } = screen;
    if (finger === undefined || size === undefined) return;
    screen.finger = undefined;
    const session = await screen.session;
    session.input({ type: "touch", phase: "up", x: finger.x, y: finger.y }, size);
  };

  const ask = (screen: Screen, session: Session) => {
    if (screen.asked !== undefined && Date.now() - screen.asked < ASK_AGAIN_MS) return;
    screen.asked = Date.now();
    session.refresh();
  };

  const show = (screen: Screen, picture: Picture) => {
    if (picture.key) screen.asked = undefined;
    for (const viewer of screen.viewers) {
      if (viewer.queued.length >= BEHIND_MOST) {
        viewer.queued.length = 0;
        viewer.waiting = true;
      }
      if (viewer.waiting && !picture.key) continue;
      viewer.waiting = false;
      viewer.queued.push(picture);
      viewer.wake?.();
    }
  };

  const open = (id: string, { serial, open: start }: Source) => {
    const existing = screens.get(id);
    if (existing?.serial === serial) return existing;
    if (existing !== undefined) void shut(id, existing);
    const stop = new AbortController();
    const before = leaving.get(id);
    const session = (async () => {
      await before;
      stop.signal.throwIfAborted();
      return start(stop.signal);
    })();
    const over = session
      .then((running) =>
        running.run({
          size: (size) => {
            screen.size = size;
          },
          picture: (key, bytes) => show(screen, { key, data: bytes.toString("base64") }),
        }),
      )
      .then(
        () => "The device stopped.",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      .then((why) => {
        if (screens.get(id) === screen) screens.delete(id);
        screen.ended = why;
        for (const viewer of screen.viewers) viewer.wake?.();
      });
    const screen: Screen = {
      serial,
      viewers: new Set(),
      session,
      stop,
      over,
      size: undefined,
      asked: undefined,
      ended: undefined,
      finger: undefined,
    };
    screens.set(id, screen);
    return screen;
  };

  const shut = (id: string, screen: Screen) => {
    if (screens.get(id) === screen) screens.delete(id);
    screen.stop.abort();
    const gone = screen.over.finally(() => {
      if (leaving.get(id) === gone) leaving.delete(id);
    });
    leaving.set(id, gone);
    return gone;
  };

  /**
   * The screen of the device `id`. `return` leaves at once, even while `next` waits on a screen
   * that stays still, which a generator could not.
   */
  const watch = (id: string, source: Source, watcher?: string): AsyncIterableIterator<Picture> => {
    const running = screens.get(id);
    const screen = open(id, source);
    const viewer: Viewer = { queued: [], waiting: true, wake: undefined };
    // An encoder starts with a whole picture, so whoever starts it needn't ask for one.
    let coming = screen !== running;
    let left = false;
    screen.viewers.add(viewer);
    const over = { done: true, value: undefined } as const;
    const leave = async () => {
      if (left) return over;
      left = true;
      screen.viewers.delete(viewer);
      viewer.wake?.();
      if (
        screen.viewers.size === 0 ||
        (watcher !== undefined && screen.finger?.watcher === watcher)
      ) {
        await lift(screen).catch(() => {});
      }
      if (screen.viewers.size === 0) void shut(id, screen);
      return over;
    };
    const next = async (): Promise<IteratorResult<Picture>> => {
      const session = await screen.session.catch(async (error: unknown) => {
        if (left) return undefined;
        await leave();
        throw error;
      });
      while (true) {
        if (session === undefined || left) return over;
        const value = viewer.queued.shift();
        if (value !== undefined) {
          coming = false;
          return { value };
        }
        if (screen.ended !== undefined) {
          await leave();
          throw new Error(screen.ended);
        }
        // Asked only once this viewer is ready for it, so a slow one never costs the others.
        if (viewer.waiting && !coming) ask(screen, session);
        await new Promise<void>((resolve) => (viewer.wake = resolve));
        viewer.wake = undefined;
      }
    };
    return {
      next,
      return: leave,
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };

  const input = async (id: string, events: ReadonlyArray<Input>, watcher?: string) => {
    const screen = screens.get(id);
    const { size } = screen ?? {};
    if (screen === undefined || size === undefined) {
      throw new Error("Its screen isn't showing yet. Watch device.screen first.");
    }
    const session = await screen.session;
    for (const event of events) {
      if (event.type === "touch") {
        screen.finger = event.phase === "up" ? undefined : { watcher, x: event.x, y: event.y };
      }
      session.input(event, size);
    }
  };

  const close = async () => {
    await Promise.all(
      [...screens].map(async ([id, screen]) => {
        await lift(screen).catch(() => {});
        await shut(id, screen);
      }),
    );
    await Promise.all(leaving.values());
  };

  return { watch, input, close };
};
export type Screens = ReturnType<typeof make>;
