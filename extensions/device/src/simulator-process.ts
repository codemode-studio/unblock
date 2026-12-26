import * as NodeChildProcess from "node:child_process";
import { createRequire } from "node:module";
import * as NodeTimers from "node:timers/promises";

import type { Action, Input, Size, Snapshot } from "./host.ts";

export type Request =
  | { readonly do: "watch" }
  | { readonly do: "input"; readonly event: Input; readonly size: Size }
  | {
      readonly do: "ask";
      readonly id: number;
      readonly for: { readonly do: "snapshot" } | Exclude<Action, { readonly do: "open" }>;
    };

export type Event =
  | { readonly size: Size }
  | { readonly picture: Uint8Array; readonly key: boolean }
  | { readonly ended: string }
  | { readonly id: number; readonly result?: unknown; readonly error?: string };

/** The part of serve-sim's native module this uses. Places go from 0 to 1 across the screen. */
interface Native {
  readonly SimCapture: new (udid: string, mostBits: number | null) => Capture;
  readonly SimHID: new (udid: string, foldHelper: string) => Hid;
  readonly axDescribe: (udid: string, discovery: "agent") => Promise<string>;
}
interface Capture {
  readonly start: () => Promise<void>;
  readonly subscribe: (
    codec: number,
    on: (data: Uint8Array, width: number, height: number, flags: number) => Promise<void>,
  ) => Promise<() => Promise<void> | void>;
  readonly contentChangeCount: () => number;
}
interface Hid {
  readonly isFoldable: () => Promise<boolean>;
  readonly touch: (
    phase: "begin" | "move" | "end",
    x: number,
    y: number,
    width: number,
    height: number,
    edge: number,
  ) => Promise<unknown>;
  readonly scroll: (
    dx: number,
    dy: number,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => Promise<void>;
  readonly key: (phase: "down" | "up", usage: number) => Promise<void>;
  readonly button: (name: "home" | "app_switcher") => Promise<unknown>;
}

const H264 = 1;
const IS_HEADER = 1;
const IS_KEY = 2;
/** The simulator ignores a new touch source for about this long. */
const SETTLE_MS = 1_500;
const KEY_MS = 8;
/** How long a tapped field gets to take text. The first one after a start is slow to. */
const FOCUS_MS = [400, 1_500, 4_000];
/** A screen that hasn't changed for this long is done moving, and one that never rests isn't waited for. */
const STILL_MS = 250;
const MOVING_MOST_MS = 1_500;
const EDGES = { none: 0, bottom: 3 };
const PHASES = { down: "begin", move: "move", up: "end" } as const;
/** A drag from this low on the screen is the swipe that goes home. */
const BOTTOM = 0.985;

const START = Buffer.from([0, 0, 0, 1]);

/** The H.264 units of `data`, which has each one's length before it, as a stream has them. */
const units = (data: Buffer) => {
  const parts: Array<Buffer> = [];
  for (let at = 0; at + 4 <= data.length;) {
    const length = data.readUInt32BE(at);
    parts.push(START, data.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return Buffer.concat(parts);
};

/** The two parameter sets of an `avcC` record, as a stream has them. */
const parameters = (record: Buffer) => {
  const first = 8 + record.readUInt16BE(6);
  const second = first + 3 + record.readUInt16BE(first + 1);
  return Buffer.concat([
    START,
    record.subarray(8, first),
    START,
    record.subarray(first + 3, second),
  ]);
};

/** Each chunk says its length and kind in this many bytes first. */
const ENVELOPE = 5;

const [udid = "", module = ""] = process.argv.slice(2);
const native = createRequire(import.meta.url)(module) as Native;
const simctl = `${process.env.DEVELOPER_DIR}/usr/bin/simctl`;

/** Waits until the message left this process, so a slow reader slows the encoder down. */
const tell = (event: Event) =>
  new Promise<void>((resolve) => process.send?.(event, undefined, undefined, () => resolve()));
const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

const capture = new native.SimCapture(udid, null);
const hid = new native.SimHID(udid, "");
const capturing = capture.start();
const ready = hid
  .isFoldable()
  .then(() => NodeTimers.setTimeout(SETTLE_MS))
  // Whatever held the screen before may have ended with its finger down.
  .then(() => hid.touch("end", 0.5, 0.5, 1, 1, EDGES.none));
ready.catch(() => {});

let watching: Promise<() => Promise<void> | void> | undefined;
let following: Promise<void> = Promise.resolve();
/** Starts the pictures, or starts them anew with a whole one. */
const watch = async () => {
  await capturing;
  await (
    await watching
  )?.();
  let header: Buffer = Buffer.alloc(0);
  let known: Size | undefined;
  watching = capture.subscribe(H264, async (data, width, height, flags) => {
    const body = Buffer.from(data).subarray(ENVELOPE);
    if ((flags & IS_HEADER) !== 0) {
      header = parameters(body);
      return;
    }
    if (known?.width !== width || known.height !== height) {
      known = { width, height };
      await tell({ size: known });
    }
    const key = (flags & IS_KEY) !== 0;
    await tell({ key, picture: key ? Buffer.concat([header, units(body)]) : units(body) });
  });
  await watching;
};

const LEFT_SHIFT = 0xe1;
const COMMAND = 0xe3;
const [A, V] = [0x04, 0x19];
const USAGES = {
  enter: 0x28,
  escape: 0x29,
  backspace: 0x2a,
  tab: 0x2b,
  delete: 0x4c,
  right: 0x4f,
  left: 0x50,
  down: 0x51,
  up: 0x52,
};
/** The characters of a US keyboard from `usage` on, plain and with Shift. */
const ROWS = [
  [0x04, "abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ"],
  [0x1e, "1234567890", "!@#$%^&*()"],
  [0x2c, " -=[]\\", " _+{}|"],
  [0x33, ";'`,./", ':"~<>?'],
] as const;
const CHARACTERS = new Map<string, { readonly usage: number; readonly shift: boolean }>(
  ROWS.flatMap(([usage, plain, shifted]) => [
    ...[...shifted].map(
      (character, at) => [character, { usage: usage + at, shift: true }] as const,
    ),
    ...[...plain].map((character, at) => [character, { usage: usage + at, shift: false }] as const),
  ]),
);

const press = async (usage: number, held?: number) => {
  if (held !== undefined) await hid.key("down", held);
  await hid.key("down", usage);
  await NodeTimers.setTimeout(KEY_MS);
  await hid.key("up", usage);
  if (held !== undefined) await hid.key("up", held);
  await NodeTimers.setTimeout(KEY_MS);
};

const paste = async (text: string) => {
  await new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.execFile(simctl, ["pbcopy", udid], (error) =>
      error === null ? resolve() : reject(error),
    );
    child.stdin?.end(text);
  });
  await press(V, COMMAND);
};

/** Types as a person would, and pastes what a US keyboard has no key for. */
const type = async (text: string) => {
  if ([...text].every((character) => CHARACTERS.has(character))) {
    for (const character of text) {
      const { usage, shift } = CHARACTERS.get(character)!;
      await press(usage, shift ? LEFT_SHIFT : undefined);
    }
  } else await paste(text);
};

/** Puts exactly `text` in the focused field. Typed, the simulator would correct and capitalize it. */
const write = async (text: string) => {
  for (const [at, line] of text.split("\n").entries()) {
    if (at > 0) await press(USAGES.enter);
    if (line !== "") await paste(line);
  }
};

let finger: { readonly x: number; readonly y: number; readonly edge: number } | undefined;
const lift = async () => {
  if (finger === undefined) return;
  const { x, y, edge } = finger;
  finger = undefined;
  await hid.touch("end", x, y, 1, 1, edge);
};

const input = async (event: Input, { width, height }: Size) => {
  await ready;
  switch (event.type) {
    case "touch": {
      const { phase, x, y } = event;
      const edge = phase === "down" ? (y > BOTTOM ? EDGES.bottom : EDGES.none) : finger?.edge;
      if (edge === undefined) return;
      finger = phase === "up" ? undefined : { x, y, edge };
      await hid.touch(PHASES[phase], x, y, width, height, edge);
      return;
    }
    case "scroll":
      return hid.scroll(-event.dx * width, -event.dy * height, event.x, event.y, width, height);
    case "text":
      return type(event.text);
    case "key":
      if (event.key === "home") await hid.button("home");
      else if (event.key === "recents") await hid.button("app_switcher");
      else if (event.key !== "back") await press(USAGES[event.key]);
  }
};

interface Element {
  readonly type?: string;
  readonly AXLabel?: string | null;
  readonly AXValue?: string | null;
  readonly frame?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly children?: ReadonlyArray<Element>;
}

const isEditable = ({ type: kind = "" }: Element) => /text ?(field|area|view)/i.test(kind);
const read = async () =>
  JSON.parse(await native.axDescribe(udid, "agent")) as ReadonlyArray<Element>;
const fieldsIn = (elements: ReadonlyArray<Element>): ReadonlyArray<string> =>
  elements.flatMap((each) => [
    ...(isEditable(each) ? [each.AXValue ?? ""] : []),
    ...fieldsIn(each.children ?? []),
  ]);

/** Where each element of the latest snapshot is, by its ref. */
let places = new Map<string, { readonly x: number; readonly y: number }>();

const snapshot = async (): Promise<Snapshot> => {
  const seen = await read();
  const [root] = seen;
  const { width, height } = root?.frame ?? {};
  if (!width || !height) throw new Error("The screen has nothing to read yet. Try again shortly.");
  places = new Map();
  const elements: Array<Snapshot["elements"][number]> = [];
  const visit = (element: Element) => {
    const { type: kind, AXLabel, AXValue, frame, children = [] } = element;
    if (frame !== undefined && (AXLabel?.trim() || AXValue?.trim() || isEditable(element))) {
      const ref = `e${elements.length + 1}`;
      places.set(ref, {
        x: (frame.x + frame.width / 2) / width,
        y: (frame.y + frame.height / 2) / height,
      });
      elements.push({
        ref,
        role: (kind ?? "element").toLowerCase(),
        ...(AXLabel?.trim() ? { label: AXLabel } : {}),
        ...(AXValue?.trim() ? { value: AXValue } : {}),
      });
    }
    children.forEach(visit);
  };
  for (const top of seen) (top === root ? (top.children ?? []) : [top]).forEach(visit);
  return { ...(root?.AXLabel?.trim() ? { app: root.AXLabel } : {}), elements };
};

const still = async () => {
  await capturing;
  let count = capture.contentChangeCount();
  let since = Date.now();
  for (const until = Date.now() + MOVING_MOST_MS; Date.now() < until;) {
    await NodeTimers.setTimeout(50);
    const now = capture.contentChangeCount();
    if (now !== count) [count, since] = [now, Date.now()];
    else if (Date.now() - since >= STILL_MS) return;
  }
};

const tap = async (ref: string) => {
  const place = places.get(ref);
  if (place === undefined) throw new Error(`Nothing has the ref ${ref}. Take a new snapshot.`);
  if (place.x < 0 || place.x > 1 || place.y < 0 || place.y > 1) {
    throw new Error(`${ref} is off the screen. Scroll to it, then take a new snapshot.`);
  }
  await hid.touch("begin", place.x, place.y, 1, 1, EDGES.none);
  await NodeTimers.setTimeout(50);
  await hid.touch("end", place.x, place.y, 1, 1, EDGES.none);
};

/** Taps once: by a second time, something else may be there. */
const fill = async (ref: string, text: string) => {
  const before = fieldsIn(await read());
  await tap(ref);
  for (const wait of FOCUS_MS) {
    await NodeTimers.setTimeout(wait);
    await press(A, COMMAND);
    if (text === "") return press(USAGES.backspace);
    await write(text);
    await still();
    const after = fieldsIn(await read());
    if (after.includes(text) || JSON.stringify(after) !== JSON.stringify(before)) return;
  }
  throw new Error(`${ref} didn't take the text. Take a new snapshot to see what is there.`);
};

const SWIPE = { down: [0.7, 0.3], up: [0.3, 0.7] } as const;
const SWIPE_STEPS = 30;

const act = async (action: Exclude<Action, { readonly do: "open" }>) => {
  await ready;
  switch (action.do) {
    case "tap":
      await tap(action.ref);
      break;
    case "fill":
      await fill(action.ref, action.text);
      break;
    case "type":
      await write(action.text);
      break;
    case "scroll": {
      const [from, to] = SWIPE[action.direction];
      await hid.touch("begin", 0.5, from, 1, 1, EDGES.none);
      for (let step = 1; step <= SWIPE_STEPS; step++) {
        await NodeTimers.setTimeout(KEY_MS);
        const y = from + ((to - from) * step) / SWIPE_STEPS;
        await hid.touch("move", 0.5, y, 1, 1, EDGES.none);
      }
      await hid.touch("end", 0.5, to, 1, 1, EDGES.none);
      break;
    }
    case "home":
      await hid.button("home");
      break;
    case "back":
      throw new Error("iOS has no back button. Tap the one on the screen.");
  }
  await still();
};

let queue: Promise<unknown> = Promise.resolve();
/** One thing at a time, so what is typed and touched keeps its order. */
const inTurn = <A>(run: () => Promise<A>) => {
  const turn = queue.then(run);
  queue = turn.catch(() => {});
  return turn;
};

process.on("message", (request: Request) => {
  switch (request.do) {
    case "watch":
      following = following.then(watch).catch((error: unknown) => tell({ ended: said(error) }));
      return;
    case "input":
      void inTurn(() => input(request.event, request.size)).catch(() => {});
      return;
    case "ask": {
      const { id, for: wanted } = request;
      void inTurn<unknown>(() => (wanted.do === "snapshot" ? snapshot() : act(wanted))).then(
        (result) => tell({ id, result }),
        (error: unknown) => tell({ id, error: said(error) }),
      );
    }
  }
});
process.on("disconnect", () => {
  void inTurn(lift)
    .catch(() => {})
    .finally(() => process.exit());
});
