import { describe, expect, it } from "vite-plus/test";

import { type BenchFile, compare, type Floors, mismatch, noise } from "./report.ts";

const file = (
  runs: ReadonlyArray<Record<string, number>>,
  meta: Partial<BenchFile["meta"]> = {},
): BenchFile => ({
  meta: {
    profile: "quick",
    scenarios: ["dispatch", "turn"],
    checkout: "/a",
    commit: null,
    platform: "linux-x64",
    cpus: 8,
    node: "v24",
    startedAt: "2026-12-11T00:00:00.000Z",
    ...meta,
  },
  runs: runs.map((metrics) => ({
    machine: { load1: 0.5, otherCpuCores: 0, minutes: 1 },
    metrics,
    skipped: {},
  })),
});

const series = (metric: string, values: ReadonlyArray<number>) =>
  values.map((value) => ({ [metric]: value }));

const verdicts = (before: BenchFile, after: BenchFile, floors?: Floors) =>
  Object.fromEntries(
    compare(before, after, { floors }).rows.map((row) => [row.metric, row.verdict]),
  );

describe("compare", () => {
  it("calls a gated metric worse only when its interval clears the threshold and the floor", () => {
    const before = file(series("turn.runMs.median", [50, 51, 49, 50, 52]));
    const slower = file(series("turn.runMs.median", [60, 61, 59, 62, 60]));
    const jitter = file(series("turn.runMs.median", [51, 49, 52, 50, 50]));
    const faster = file(series("turn.runMs.median", [40, 41, 39, 40, 42]));

    expect(compare(before, slower).regressed).toEqual(["turn.runMs.median"]);
    expect(verdicts(before, jitter)).toEqual({ "turn.runMs.median": "same" });
    expect(verdicts(before, faster)).toEqual({ "turn.runMs.median": "better" });
  });

  it("keeps a large relative change on a tiny metric under the floor", () => {
    const before = file(series("rpc.statusUs.median", [2, 2, 2]));
    const after = file(series("rpc.statusUs.median", [4, 4, 4]));
    expect(verdicts(before, after)).toEqual({ "rpc.statusUs.median": "same" });
  });

  it("calls a drop in throughput worse", () => {
    const before = file(series("streaming.deltasPerSec", [10_000, 10_100, 9_900]));
    const after = file(series("streaming.deltasPerSec", [7_000, 7_100, 6_900]));
    expect(compare(before, after).regressed).toEqual(["streaming.deltasPerSec"]);
  });

  it("calls more stored text for the paced answer worse", () => {
    const before = file(
      [1, 2, 3].map(() => ({
        "streaming.paced.eventRows": 6,
        "streaming.paced.eventBytes": 212_181,
      })),
    );
    const after = file(
      [1, 2, 3].map(() => ({
        "streaming.paced.eventRows": 28,
        "streaming.paced.eventBytes": 1_459_460,
      })),
    );
    expect(compare(before, after).regressed).toEqual([
      "streaming.paced.eventBytes",
      "streaming.paced.eventRows",
    ]);
  });

  it("gates nothing on one run a side, informational metrics, or uncalibrated ones without floors", () => {
    const one = compare(file([{ "turn.runMs.median": 50 }]), file([{ "turn.runMs.median": 90 }]));
    expect(one.rows.map((row) => [row.verdict, row.moved])).toEqual([["not gated", "worse"]]);

    const before = file(
      [1, 1.1, 1.2].map((cpu) => ({ "mcp.toolsBytes": 100, "idle.cpuPct": cpu })),
    );
    const after = file([9, 9.1, 9.2].map((cpu) => ({ "mcp.toolsBytes": 900, "idle.cpuPct": cpu })));
    expect(verdicts(before, after)).toEqual({
      "idle.cpuPct": "not gated",
      "mcp.toolsBytes": "not gated",
    });
    const calibrated = {
      platform: "linux-x64",
      floors: {
        "idle.cpuPct": { floor: 1, gate: true },
        "mcp.toolsBytes": { floor: 1, gate: true },
      },
    };
    expect(verdicts(before, after, calibrated)).toEqual({
      "idle.cpuPct": "worse",
      "mcp.toolsBytes": "not gated",
    });
  });

  it("shows a metric only one side measured without counting it", () => {
    const before = file([{ "turn.runMs.median": 50 }, { "turn.runMs.median": 50 }]);
    const after = file([
      { "turn.runMs.median": 50, "streaming.burstMs": 200 },
      { "turn.runMs.median": 50, "streaming.burstMs": 210 },
    ]);
    const compared = compare(before, after);
    expect(compared.rows.find((row) => row.metric === "streaming.burstMs")).toMatchObject({
      before: null,
      after: 205,
      verdict: "n/a",
    });
    expect(compared.regressed).toEqual([]);
  });
});

describe("mismatch", () => {
  it("refuses a quick run against a full one, and different scenario sets", () => {
    const quick = file([]);
    expect(mismatch(quick, file([], { profile: "full" }))).toContain(
      "compare quick runs only with quick runs",
    );
    expect(mismatch(quick, file([], { scenarios: ["dispatch"] }))).toContain("same scenarios");
    expect(mismatch(quick, file([], { scenarios: ["turn", "dispatch"] }))).toBeUndefined();
  });
});

describe("noise", () => {
  it("raises a floor to what an A/A pair moved and marks a metric too noisy to gate", () => {
    const a = file([
      { "turn.runMs.median": 50, "turn.runMs.p99": 60 },
      { "turn.runMs.median": 54, "turn.runMs.p99": 200 },
      { "turn.runMs.median": 52, "turn.runMs.p99": 70 },
    ]);
    const b = file([
      { "turn.runMs.median": 58, "turn.runMs.p99": 65 },
      { "turn.runMs.median": 56, "turn.runMs.p99": 62 },
      { "turn.runMs.median": 57, "turn.runMs.p99": 300 },
    ]);
    const { floors } = noise([[a, b]], "linux-x64");
    expect(floors.floors["turn.runMs.median"]).toEqual({ floor: 5, gate: true });
    expect(floors.floors["turn.runMs.p99"]?.gate).toBe(false);
    expect(compare(a, b, { floors }).regressed).toEqual([]);
  });
});
