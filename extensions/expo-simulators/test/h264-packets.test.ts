import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as H264Packets from "../src/h264-packets.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const KEY = Buffer.from([0x65, 1]);
const receiver = () => {
  const shown: Array<string> = [];
  const lost = vi.fn();
  const packets = H264Packets.make({
    picture: (key, bytes) => void shown.push(`${key ? "whole" : "next"} ${bytes.toString("hex")}`),
    lost,
  });
  const take = (sequence: number, picture: number, payload: Buffer, last = true) =>
    packets.take({ sequence, timestamp: picture * 3_000, last, payload });
  return { shown, lost, take };
};

describe("H.264 in RTP packets", () => {
  it("puts packets that came out of order, across the end of the numbers, back in order", () => {
    const { shown, lost, take } = receiver();
    take(65_535, 1, KEY);
    take(1, 2, Buffer.from([0x7c, 0x41, 3]));
    take(0, 2, Buffer.from([0x7c, 0x81, 2]), false);
    take(0, 2, Buffer.from([0x7c, 0x81, 2]), false);
    expect(shown).toEqual(["whole 000000016501", "next 00000001610203"]);
    expect(lost).not.toHaveBeenCalled();
  });

  it("shows nothing after a lost packet until the next whole picture, which has its parameters", () => {
    const { shown, lost, take } = receiver();
    take(1, 1, Buffer.from([0x78, 0, 2, 0x67, 9, 0, 2, 0x68, 8]), false);
    take(2, 1, KEY);
    take(4, 3, Buffer.from([0x61, 3]));
    expect(shown).toHaveLength(1);
    vi.advanceTimersByTime(300);
    expect(lost).toHaveBeenCalledOnce();
    take(5, 4, Buffer.from([0x61, 4]));
    expect(shown).toHaveLength(1);
    take(6, 5, KEY);
    take(7, 6, Buffer.from([0x61, 5]));
    expect(shown.slice(1)).toEqual([
      "whole 000000016709000000016808000000016501",
      "next 000000016105",
    ]);
  });
});
