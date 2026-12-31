import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Input } from "../src/host.ts";
import * as ServeSim from "../src/serve-sim.ts";
import { FakeServeSim, RECORD } from "./fake-serve-sim.ts";

let fake: FakeServeSim;
let stop: AbortController;
beforeEach(async () => {
  fake = await new FakeServeSim().start();
  stop = new AbortController();
});
afterEach(() => {
  stop.abort();
  fake.stop();
});

const open = async (more: Partial<ServeSim.Endpoint> = {}) => {
  const session = await ServeSim.open(
    { stream: `http://${fake.address}/stream`, input: `ws://${fake.address}/ws`, ...more },
    stop.signal,
  );
  const pictures: Array<{ key: boolean; text: string }> = [];
  const sizes: Array<unknown> = [];
  const over = session.run({
    size: (size) => sizes.push(size),
    picture: (key, bytes) => pictures.push({ key, text: bytes.toString("latin1") }),
  });
  over.catch(() => {});
  return { session, over, pictures, sizes };
};
const START = "\0\0\0\u0001";
const whole = (text: string) => {
  const sets = [RECORD.subarray(8, 30), RECORD.subarray(33, 37)].map((set) =>
    set.toString("latin1"),
  );
  return `${sets.map((set) => START + set).join("")}${START}${text}${START}rest`;
};

describe("a screen served as serve-sim does", () => {
  it("sends each whole picture with its parameters, and another one when asked", async () => {
    const { session, pictures, sizes, over } = await open({
      headers: { authorization: "Bearer a" },
    });
    await vi.waitFor(() => expect(pictures).toHaveLength(1));
    fake.next("next");
    await vi.waitFor(() => expect(pictures).toHaveLength(2));
    session.refresh();
    await vi.waitFor(() => expect(pictures).toHaveLength(3));
    expect(pictures).toEqual([
      { key: true, text: whole("whole2") },
      { key: false, text: `${START}next` },
      { key: true, text: whole("whole3") },
    ]);
    expect(sizes).toEqual([fake.size]);
    await vi.waitFor(() => expect(fake.watching.size).toBe(1));
    expect(fake.asked.map(({ headers }) => headers.authorization)).toEqual(
      Array(3).fill("Bearer a"),
    );
    stop.abort();
    await over;
    await vi.waitFor(() => expect(fake.watching.size).toBe(0));
  });

  it("ends when the device does, and says so when its screen can't be had", async () => {
    const { over, pictures } = await open();
    await vi.waitFor(() => expect(pictures).toHaveLength(1));
    fake.end();
    await over;
    fake.status = 409;
    await expect((await open()).over).rejects.toThrow("answered 409");
    await expect(open({ input: "ws://127.0.0.1:1/ws" })).rejects.toThrow("can't be reached");
  });

  it("keeps the order of what is typed, also around text that has no keys", async () => {
    const typed: Array<string> = [];
    const { session } = await open({
      write: async (text) => {
        await new Promise((resolve) => setImmediate(resolve));
        typed.push(`${text} after ${fake.sent.length}`);
      },
    });
    const events: ReadonlyArray<Input> = [
      { type: "text", text: "A" },
      { type: "text", text: "olá" },
      { type: "key", key: "enter" },
      { type: "key", key: "recents" },
      { type: "touch", phase: "down", x: 0.5, y: 0.99 },
      { type: "touch", phase: "up", x: 0.5, y: 0.6 },
    ];
    for (const event of events) session.input(event, { width: 1, height: 1 });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(9));
    expect(typed).toHaveLength(1);
    expect(fake.sent).toEqual([
      [6, { type: "down", usage: 0xe1 }],
      [6, { type: "down", usage: 4 }],
      [6, { type: "up", usage: 4 }],
      [6, { type: "up", usage: 0xe1 }],
      [6, { type: "down", usage: 0x28 }],
      [6, { type: "up", usage: 0x28 }],
      [4, { button: "app_switcher" }],
      [3, { type: "begin", x: 0.5, y: 0.99, edge: 3 }],
      [3, { type: "end", x: 0.5, y: 0.6, edge: 3 }],
    ]);
  });
});
