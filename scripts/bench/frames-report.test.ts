import { describe, expect, it } from "vite-plus/test";

import {
  BUDGET_MS,
  compareFrameFiles,
  flattenMetrics,
  type FrameBenchFile,
  parseFrameLog,
  summarizeScenario,
} from "./frames-report.ts";

const benchFile = (p95Ms: number, droppedFrames: number): FrameBenchFile => {
  const scenario = {
    name: "scroll" as const,
    durationMs: 1000,
    frames: 100,
    unchangedFrames: 0,
    skippedFrames: 0,
    p50Ms: p95Ms * 0.5,
    p95Ms,
    p99Ms: p95Ms * 1.1,
    maxMs: p95Ms * 1.2,
    meanMs: p95Ms * 0.6,
    redrawP50Ms: p95Ms * 0.55,
    redrawP95Ms: p95Ms * 1.05,
    redrawP99Ms: p95Ms * 1.15,
    redrawMaxMs: p95Ms * 1.25,
    updateP95Ms: p95Ms * 0.7,
    encodeP95Ms: p95Ms * 0.3,
    droppedFrames,
    droppedPct: droppedFrames,
    redrawOverBudgetFrames: droppedFrames,
    presentedCount: 100,
    presentDtP95Ms: 6.06,
    cache: { memoHits: 50, memoMisses: 50, paintHits: 100, paintMisses: 20 },
    stages: {},
  };
  return {
    meta: {
      targetHz: 165,
      budgetMs: BUDGET_MS,
      displayRefreshHz: 165,
      profile: "perf",
      scenarios: ["scroll"],
      commit: "abc",
      dirty: false,
      platform: "linux-x64",
      cpus: 8,
      node: "v22",
      startedAt: "2026-01-01T00:00:00Z",
    },
    runs: [
      {
        machine: { load1: 0.5, otherCpuCores: 0.1, minutes: 0.1 },
        scenarios: { scroll: scenario },
        metrics: flattenMetrics({ scroll: scenario }),
      },
    ],
  };
};

describe("frames-report", () => {
  it("computes percentiles, dropped frames against 6.06 ms budget, and stage breakdowns", () => {
    const lines = [
      JSON.stringify({
        type: "frame",
        seq: 1,
        tMs: 10,
        epochMs: 900,
        outcome: "drawn",
        updateMs: 9.0,
        encodeMs: 1.0,
        cpuMs: 10.0,
      }),
      JSON.stringify({
        type: "frame",
        seq: 2,
        tMs: 20,
        epochMs: 1050,
        outcome: "drawn",
        updateMs: 1.2,
        encodeMs: 0.8,
        cpuMs: 2.0,
        presentMs: 0.2,
        cache: { memoHits: 1, memoMisses: 0, paintHits: 10, paintMisses: 2 },
        stages: { redraw: 2.2, view: 0.5, layout: 0.4, paint: 0.3, encode: 0.8 },
        stageCalls: { view: 1, layout: 1, paint: 1, encode: 1 },
      }),
      JSON.stringify({
        type: "frame",
        seq: 3,
        tMs: 26,
        epochMs: 1100,
        outcome: "drawn",
        updateMs: 5.5,
        encodeMs: 2.0,
        cpuMs: 7.5,
        presentMs: 0.3,
        cache: { memoHits: 0, memoMisses: 1, paintHits: 8, paintMisses: 4 },
        stages: { redraw: 7.8, view: 2.1, layout: 2.4, paint: 1.0, encode: 2.0 },
        stageCalls: { view: 1, layout: 2, paint: 1, encode: 1 },
      }),
      JSON.stringify({
        type: "frame",
        seq: 4,
        tMs: 32,
        epochMs: 1150,
        outcome: "skipped",
        skipped: "timeout",
      }),
      JSON.stringify({
        type: "frame",
        seq: 5,
        tMs: 38,
        epochMs: 1200,
        outcome: "unchanged",
      }),
      JSON.stringify({
        type: "presented",
        seq: 2,
        tMs: 25,
        epochMs: 1055,
        presented: true,
      }),
      JSON.stringify({
        type: "presented",
        seq: 3,
        tMs: 31.1,
        epochMs: 1106,
        presented: true,
      }),
    ].join("\n");

    const records = parseFrameLog(lines);
    const summary = summarizeScenario(
      { name: "scroll", startEpochMs: 1000, endEpochMs: 1500 },
      records,
    );

    expect(summary.frames).toBe(2);
    expect(summary.unchangedFrames).toBe(1);
    expect(summary.skippedFrames).toBe(1);
    expect(summary.p50Ms).toBe(2.0);
    expect(summary.p95Ms).toBe(7.5);
    expect(summary.p99Ms).toBe(7.5);
    expect(summary.droppedFrames).toBe(2);
    expect(summary.droppedPct).toBeCloseTo(66.67, 1);
    expect(summary.presentDtP95Ms).toBeCloseTo(6.1, 2);
    expect(summary.cache).toEqual({ memoHits: 1, memoMisses: 1, paintHits: 18, paintMisses: 6 });
    expect(summary.stages.layout?.p95Ms).toBe(2.4);
    expect(summary.stages.layout?.meanCalls).toBe(1.5);
  });

  it("compares two benchmark files and flags regressions and improvements", () => {
    const improved = compareFrameFiles(benchFile(10.0, 40), benchFile(3.0, 2));
    expect(improved.regressed).toEqual([]);
    expect(improved.improved).toContain("scroll.p95Ms");
    expect(improved.improved).toContain("scroll.droppedFrames");

    const regressed = compareFrameFiles(benchFile(3.0, 2), benchFile(9.0, 35));
    expect(regressed.regressed).toContain("scroll.p95Ms");
    expect(regressed.regressed).toContain("scroll.droppedFrames");
  });
});
