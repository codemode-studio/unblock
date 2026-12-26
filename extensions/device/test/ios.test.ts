import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { Host, Input, Session, Size } from "../src/host.ts";
import * as Ios from "../src/ios.ts";
import { FakeXcode, HEADER } from "./fake-xcode.ts";

let fake: FakeXcode;
let ios: Host;

beforeEach(() => {
  fake = new FakeXcode();
  ios = Ios.make(fake)!;
});
afterEach(async () => {
  await ios.close();
  fake.remove();
});

const SIZE: Size = { width: 1206, height: 2622 };
/** Watches the iPhone, and answers its pictures and how to leave. */
const watching = async () => {
  const stop = new AbortController();
  const session: Session = await ios.screen("A", stop.signal);
  const pictures: Array<{ key: boolean; text: string }> = [];
  let wake: (() => void) | undefined;
  const over = session.run({
    size: (size) => expect(size).toEqual(SIZE),
    picture: (key, bytes) => {
      pictures.push({ key, text: bytes.toString("latin1") });
      wake?.();
    },
  });
  over.catch(() => {});
  return {
    session,
    over,
    pictures,
    until: async (count: number) => {
      while (pictures.length < count) await new Promise<void>((resolve) => (wake = resolve));
    },
    /** Leaves once everything sent before has reached the simulator. */
    leave: async () => {
      stop.abort();
      await over;
    },
  };
};
const START = "\0\0\0\u0001";

describe("iOS Simulators", () => {
  it("lists phones and tablets, tells two of one name apart, and turns them on and off", async () => {
    const states = async () => (await ios.list()).map(({ id, name, state }) => [id, name, state]);
    expect(await states()).toEqual([
      ["A", "iPhone 18 Pro", "on"],
      ["B", "iPad Air (iOS 27.0)", "off"],
      ["C", "iPad Air (iOS 26.5)", "off"],
    ]);
    await Promise.all([ios.start("B"), ios.start("B")]);
    await ios.stop("A", "A");
    expect((await states()).map(([id, , state]) => [id, state])).toEqual([
      ["B", "on"],
      ["A", "off"],
      ["C", "off"],
    ]);
    expect(fake.log.filter(([what]) => what === "bootstatus")).toHaveLength(1);
  });

  it("sends each whole picture with its parameters, as a stream has them, and again when asked", async () => {
    const { session, pictures, until, leave } = await watching();
    await until(2);
    session.refresh();
    await until(4);
    await leave();
    const record = Buffer.from(HEADER, "hex");
    const [sps, pps] = [record.subarray(13, 35), record.subarray(38, 42)].map((set) =>
      set.toString("latin1"),
    );
    const whole = (text: string) => `${START}${sps}${START}${pps}${START}${text}${START}rest`;
    expect(pictures).toEqual([
      { key: true, text: whole("whole1") },
      { key: false, text: `${START}next1` },
      { key: true, text: whole("whole2") },
      { key: false, text: `${START}next2` },
    ]);
    expect(fake.log).toContainEqual(["left", 1]);
  });

  it("draws from one encoder at a time, however fast it is asked for whole pictures", async () => {
    const { session, until, leave } = await watching();
    session.refresh();
    session.refresh();
    await until(6);
    await leave();
    expect(fake.log.filter(([what]) => what === "left")).toEqual([
      ["left", 1],
      ["left", 2],
    ]);
  });

  it("types with keys, pastes what has none, and lifts a finger left down when it ends", async () => {
    const { session, until, leave } = await watching();
    await until(1);
    const events: ReadonlyArray<Input> = [
      { type: "text", text: "a?" },
      { type: "text", text: "olá" },
      { type: "key", key: "enter" },
      { type: "key", key: "home" },
      { type: "touch", phase: "down", x: 0.5, y: 0.99 },
      { type: "touch", phase: "move", x: 0.5, y: 0.6 },
    ];
    for (const event of events) session.input(event, SIZE);
    await leave();
    const [settled, ...rest] = fake.log;
    expect(settled).toEqual(["touch", "end", 0.5, 0.5, 0]);
    expect(rest).toEqual([
      ["key", "4"],
      ["key", "e1"],
      ["key", "38"],
      ["copied", "olá"],
      ["key", "e3"],
      ["key", "19"],
      ["key", "28"],
      ["button", "home"],
      ["touch", "begin", 0.5, 0.99, 3],
      ["touch", "move", 0.5, 0.6, 3],
      ["touch", "end", 0.5, 0.6, 3],
    ]);
  });

  it("says why when its helper dies, and works again after", async () => {
    fake.write("crash", "");
    const { over } = await watching();
    await expect(over).rejects.toThrow("The simulator's helper stopped.");
    expect((await ios.snapshot("A")).app).toBe("Settings");
  });

  it("lets an agent read, tap what is on the screen and fill a field that is slow to take text, tapping it once", async () => {
    const { elements } = await ios.snapshot("A");
    expect(elements).toEqual([
      { ref: "e1", role: "button", label: "General" },
      { ref: "e2", role: "textfield" },
      { ref: "e3", role: "button", label: "Developer" },
    ]);
    await ios.act("A", { do: "tap", ref: "e1" });
    await ios.act("A", { do: "fill", ref: "e2", text: "wifi" });
    await expect(ios.act("A", { do: "tap", ref: "e3" })).rejects.toThrow("off the screen");
    await expect(ios.act("A", { do: "tap", ref: "e9" })).rejects.toThrow("Take a new snapshot");
    await expect(ios.act("A", { do: "back" })).rejects.toThrow("no back button");
    await expect(ios.act("A", { do: "open", app: "com.none.app" })).rejects.toThrow("installed");
    const pasted = [
      ["key", "e3"],
      ["key", "4"],
      ["copied", "wifi"],
      ["key", "e3"],
      ["key", "19"],
    ];
    expect(fake.log.slice(1, -1)).toEqual([
      ["touch", "begin", 0.5, 0.5, 0],
      ["touch", "end", 0.5, 0.5, 0],
      ["touch", "begin", 0.5, 0.9, 0],
      ["touch", "end", 0.5, 0.9, 0],
      ...pasted,
      ...pasted,
    ]);
    expect((await ios.snapshot("A")).elements[1]).toMatchObject({ value: "wifi" });
    expect((await ios.screenshot("A")).toString()).toBe("a picture");
  });

  it("says so when Device Hub has the simulator's input", async () => {
    fake.write("hub", "");
    await expect(ios.act("A", { do: "home" })).rejects.toThrow("Quit Device Hub");
  });
});
