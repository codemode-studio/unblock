import { describe, expect, it } from "vite-plus/test";

import { backoff, nextRead } from "../src/schedule.ts";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

describe("how often a followed pull request is read", () => {
  it("reads an active one each minute, a quiet one every five, a closed one every fifteen, and stops", () => {
    expect({
      active: nextRead({ state: "open", updatedAt: ago(10), closedAt: null }, NOW),
      quiet: nextRead({ state: "open", updatedAt: ago(45), closedAt: null }, NOW),
      closed: nextRead({ state: "closed", updatedAt: ago(60), closedAt: ago(60) }, NOW),
      closedLongAgo: nextRead({ state: "closed", updatedAt: ago(1500), closedAt: ago(1500) }, NOW),
      merged: nextRead({ state: "merged", updatedAt: ago(1), closedAt: ago(1) }, NOW),
    }).toEqual({
      active: 60_000,
      quiet: 300_000,
      closed: 900_000,
      closedLongAgo: null,
      merged: null,
    });
  });

  it("waits longer after each failed read, up to fifteen minutes", () => {
    const waits = [backoff(undefined)];
    for (let i = 0; i < 5; i++) waits.push(backoff(waits.at(-1)));
    expect(waits).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  });
});
