import { type MachineState, median, percentile, round } from "./report.ts";

export const TARGET_HZ = 165;
export const BUDGET_MS = 1000 / TARGET_HZ;

export const FRAME_SCENARIOS = [
  "idle",
  "waiting",
  "scroll",
  "stream-burst",
  "stream-paced",
  "work-rows",
  "long-reply",
  "panels",
  "terminal",
  "browser",
  "side-chat",
  "typing",
  "pages",
  "inbox-open",
  "inbox-scroll",
  "inbox-select",
  "inbox-search",
  "inbox-filter",
  "inbox-sort",
  "inbox-diff",
  "automations-open",
  "automations-scroll",
  "automations-select",
  "automations-runs",
  "automations-new",
  "workflows-open",
  "workflows-select",
  "workflows-run",
  "workflows-setup",
] as const;

export type FrameScenarioName = (typeof FRAME_SCENARIOS)[number];

export interface RawFrameRecord {
  readonly type: "frame";
  readonly seq: number;
  readonly tMs: number;
  readonly epochMs: number;
  readonly outcome: "drawn" | "unchanged" | "skipped" | "other";
  readonly skipped?: string;
  readonly updateMs?: number;
  readonly encodeMs?: number;
  readonly cpuMs?: number;
  readonly presentMs?: number;
  readonly interFrameMs?: number;
  readonly inputToFrameMs?: number;
  readonly refreshHz?: number;
  readonly cache?: {
    readonly memoHits: number;
    readonly memoMisses: number;
    readonly paintHits: number;
    readonly paintMisses: number;
  };
  readonly stages?: Readonly<Record<string, number>>;
  readonly stageCalls?: Readonly<Record<string, number>>;
}

export interface RawPresentedRecord {
  readonly type: "presented";
  readonly seq: number;
  readonly tMs: number | null;
  readonly epochMs: number;
  readonly presented: boolean;
}

export type RawLogRecord = RawFrameRecord | RawPresentedRecord;

export interface ScenarioWindow {
  readonly name: FrameScenarioName;
  readonly startEpochMs: number;
  readonly endEpochMs: number;
}

export interface StageStats {
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly meanCalls: number;
}

export interface ScenarioSummary {
  readonly name: FrameScenarioName;
  readonly durationMs: number;
  readonly frames: number;
  readonly unchangedFrames: number;
  readonly skippedFrames: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly redrawP50Ms: number;
  readonly redrawP95Ms: number;
  readonly redrawP99Ms: number;
  readonly redrawMaxMs: number;
  readonly updateP95Ms: number;
  readonly encodeP95Ms: number;
  readonly droppedFrames: number;
  readonly droppedPct: number;
  readonly redrawOverBudgetFrames: number;
  readonly presentedCount: number;
  readonly presentDtP95Ms: number | null;
  readonly cache: {
    readonly memoHits: number;
    readonly memoMisses: number;
    readonly paintHits: number;
    readonly paintMisses: number;
  };
  readonly stages: Readonly<Record<string, StageStats>>;
}

export interface FrameBenchMeta {
  readonly targetHz: number;
  readonly budgetMs: number;
  readonly displayRefreshHz: number | null;
  readonly profile: string;
  readonly scenarios: ReadonlyArray<FrameScenarioName>;
  readonly commit: string | null;
  readonly dirty: boolean;
  readonly platform: string;
  readonly cpus: number;
  readonly node: string;
  readonly startedAt: string;
}

export interface FrameBenchRun {
  readonly machine: MachineState;
  readonly scenarios: Readonly<Record<string, ScenarioSummary>>;
  /** The requests each inbox scenario sent to GitHub. */
  readonly githubRequests?: Readonly<Record<string, number>>;
  readonly metrics: Readonly<Record<string, number>>;
}

export interface FrameBenchFile {
  readonly meta: FrameBenchMeta;
  readonly runs: ReadonlyArray<FrameBenchRun>;
}

export const parseFrameLog = (content: string): RawLogRecord[] => {
  const records: RawLogRecord[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    records.push(JSON.parse(trimmed) as RawLogRecord);
  }
  return records;
};

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? 0 : values.reduce((total, v) => total + v, 0) / values.length;

export const summarizeScenario = (
  window: ScenarioWindow,
  records: ReadonlyArray<RawLogRecord>,
  budgetMs = BUDGET_MS,
): ScenarioSummary => {
  const frames = records.filter(
    (record): record is RawFrameRecord =>
      record.type === "frame" &&
      record.epochMs >= window.startEpochMs &&
      record.epochMs <= window.endEpochMs,
  );
  const drawn = frames.filter((frame) => frame.outcome === "drawn");
  const unchangedFrames = frames.filter((frame) => frame.outcome === "unchanged").length;
  const skippedFrames = frames.filter((frame) => frame.outcome === "skipped").length;

  const cpuValues = drawn.map(
    (frame) => frame.cpuMs ?? (frame.updateMs ?? 0) + (frame.encodeMs ?? 0),
  );
  const redrawValues = drawn.map(
    (frame) =>
      frame.stages?.redraw ??
      (frame.cpuMs ?? (frame.updateMs ?? 0) + (frame.encodeMs ?? 0)) + (frame.presentMs ?? 0),
  );
  const updateValues = drawn.map((frame) => frame.updateMs ?? 0);
  const encodeValues = drawn.map((frame) => frame.encodeMs ?? 0);

  const overBudget = cpuValues.filter((ms) => ms > budgetMs).length;
  const redrawOverBudgetFrames = redrawValues.filter((ms) => ms > budgetMs).length;
  const droppedFrames = overBudget + skippedFrames;
  const attempts = drawn.length + skippedFrames;
  const droppedPct = attempts === 0 ? 0 : (droppedFrames / attempts) * 100;

  const drawnSeqs = new Set(drawn.map((frame) => frame.seq));
  const presentedTimes = records
    .filter(
      (record): record is RawPresentedRecord =>
        record.type === "presented" &&
        record.presented &&
        record.tMs !== null &&
        drawnSeqs.has(record.seq),
    )
    .map((record) => record.tMs as number);
  const presentDts: number[] = [];
  for (let i = 1; i < presentedTimes.length; i++) {
    const dt = (presentedTimes[i] ?? 0) - (presentedTimes[i - 1] ?? 0);
    if (dt > 0 && dt < 250) presentDts.push(dt);
  }

  let memoHits = 0;
  let memoMisses = 0;
  let paintHits = 0;
  let paintMisses = 0;
  const stageNames = new Set<string>();
  for (const frame of drawn) {
    if (frame.cache) {
      memoHits += frame.cache.memoHits;
      memoMisses += frame.cache.memoMisses;
      paintHits += frame.cache.paintHits;
      paintMisses += frame.cache.paintMisses;
    }
    if (frame.stages) {
      for (const name of Object.keys(frame.stages)) stageNames.add(name);
    }
  }

  const stages: Record<string, StageStats> = {};
  for (const name of [...stageNames].toSorted()) {
    const values = drawn.map((frame) => frame.stages?.[name] ?? 0);
    const calls = drawn.map((frame) => frame.stageCalls?.[name] ?? 0);
    stages[name] = {
      p50Ms: round(percentile(values, 50), 3),
      p95Ms: round(percentile(values, 95), 3),
      maxMs: round(values.length === 0 ? 0 : Math.max(...values), 3),
      meanMs: round(mean(values), 3),
      meanCalls: round(mean(calls), 2),
    };
  }

  return {
    name: window.name,
    durationMs: round(Math.max(0, window.endEpochMs - window.startEpochMs), 1),
    frames: drawn.length,
    unchangedFrames,
    skippedFrames,
    p50Ms: round(percentile(cpuValues, 50), 3),
    p95Ms: round(percentile(cpuValues, 95), 3),
    p99Ms: round(percentile(cpuValues, 99), 3),
    maxMs: round(cpuValues.length === 0 ? 0 : Math.max(...cpuValues), 3),
    meanMs: round(mean(cpuValues), 3),
    redrawP50Ms: round(percentile(redrawValues, 50), 3),
    redrawP95Ms: round(percentile(redrawValues, 95), 3),
    redrawP99Ms: round(percentile(redrawValues, 99), 3),
    redrawMaxMs: round(redrawValues.length === 0 ? 0 : Math.max(...redrawValues), 3),
    updateP95Ms: round(percentile(updateValues, 95), 3),
    encodeP95Ms: round(percentile(encodeValues, 95), 3),
    droppedFrames,
    droppedPct: round(droppedPct, 2),
    redrawOverBudgetFrames,
    presentedCount: presentedTimes.length,
    presentDtP95Ms: presentDts.length > 0 ? round(percentile(presentDts, 95), 3) : null,
    cache: { memoHits, memoMisses, paintHits, paintMisses },
    stages,
  };
};

export const flattenMetrics = (
  scenarios: Readonly<Record<string, ScenarioSummary>>,
): Record<string, number> => {
  const metrics: Record<string, number> = {};
  for (const [name, s] of Object.entries(scenarios)) {
    metrics[`${name}.p50Ms`] = s.p50Ms;
    metrics[`${name}.p95Ms`] = s.p95Ms;
    metrics[`${name}.p99Ms`] = s.p99Ms;
    metrics[`${name}.maxMs`] = s.maxMs;
    metrics[`${name}.redrawP95Ms`] = s.redrawP95Ms;
    metrics[`${name}.droppedFrames`] = s.droppedFrames;
    metrics[`${name}.droppedPct`] = s.droppedPct;
    metrics[`${name}.frames`] = s.frames;
  }
  return metrics;
};

const fmtMs = (value: number) => `${round(value, 2).toFixed(2)} ms`;

export const formatRunSummary = (file: FrameBenchFile): string => {
  const lines: string[] = [];
  const hz = file.meta.displayRefreshHz
    ? `${round(file.meta.displayRefreshHz, 2)} Hz`
    : "unknown Hz";
  lines.push(
    `Target: ${file.meta.targetHz} Hz (${round(file.meta.budgetMs, 2)} ms budget) | Display: ${hz} | Runs: ${file.runs.length}`,
  );
  lines.push("");
  lines.push("| scenario | frames | p50 | p95 | p99 | max | redraw p95 | dropped (>6.06ms) |");
  lines.push("| :-- | --: | --: | --: | --: | --: | --: | --: |");
  for (const scenario of file.meta.scenarios) {
    const samples = file.runs
      .map((run) => run.scenarios[scenario])
      .filter((s): s is ScenarioSummary => s !== undefined);
    if (samples.length === 0) continue;
    const frames = Math.round(median(samples.map((s) => s.frames)));
    const p50 = median(samples.map((s) => s.p50Ms));
    const p95 = median(samples.map((s) => s.p95Ms));
    const p99 = median(samples.map((s) => s.p99Ms));
    const max = median(samples.map((s) => s.maxMs));
    const redrawP95 = median(samples.map((s) => s.redrawP95Ms));
    const dropped = Math.round(median(samples.map((s) => s.droppedFrames)));
    const droppedPct = round(median(samples.map((s) => s.droppedPct)), 1);
    lines.push(
      `| ${scenario} | ${frames} | ${fmtMs(p50)} | ${fmtMs(p95)} | ${fmtMs(p99)} | ${fmtMs(max)} | ${fmtMs(redrawP95)} | ${dropped} (${droppedPct}%) |`,
    );
  }
  const latest = file.runs.at(-1);
  if (latest) {
    lines.push("");
    lines.push("Stage breakdown (p95 ms, last run):");
    lines.push(
      "| scenario | view | commit | layout | text | atlas | paint | apply | upload | encode | present | memo H/M | paint H/M |",
    );
    lines.push("| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |");
    for (const scenario of file.meta.scenarios) {
      const s = latest.scenarios[scenario];
      if (!s) continue;
      const st = (key: string) => round(s.stages[key]?.p95Ms ?? 0, 2).toFixed(2);
      lines.push(
        `| ${scenario} | ${st("view")} | ${st("commit")} | ${st("layout")} | ${st("text")} | ${st("glyphAtlas")} | ${st("paint")} | ${st("apply")} | ${st("upload")} | ${st("encode")} | ${st("present")} | ${s.cache.memoHits}/${s.cache.memoMisses} | ${s.cache.paintHits}/${s.cache.paintMisses} |`,
      );
    }
  }
  if (latest?.githubRequests && Object.keys(latest.githubRequests).length > 0) {
    lines.push("", "GitHub requests (last run):");
    for (const [scenario, count] of Object.entries(latest.githubRequests)) {
      lines.push(`- ${scenario}: ${count}`);
    }
  }
  return lines.join("\n");
};

export interface FrameCompareRow {
  readonly metric: string;
  readonly before: number | null;
  readonly after: number | null;
  readonly changePct: number | null;
  readonly verdict: "better" | "worse" | "same" | "n/a";
}

const shownValue = (v: number | null) => (v === null ? "–" : String(round(v, 2)));

const fmtChange = (row: FrameCompareRow) => {
  if (row.before === null || row.after === null) return "n/a";
  if (row.changePct === null) return "new";
  return `${row.changePct > 0 ? "+" : ""}${row.changePct}%`;
};

const seriesOfFrameFile = (file: FrameBenchFile) => {
  const map = new Map<string, number[]>();
  for (const run of file.runs) {
    for (const [metric, value] of Object.entries(run.metrics)) {
      map.set(metric, [...(map.get(metric) ?? []), value]);
    }
  }
  return map;
};

export const compareFrameFiles = (
  before: FrameBenchFile,
  after: FrameBenchFile,
  options: { readonly threshold?: number; readonly floorMs?: number } = {},
) => {
  const threshold = options.threshold ?? 10;
  const floorMs = options.floorMs ?? 0.25;
  const a = seriesOfFrameFile(before);
  const b = seriesOfFrameFile(after);
  const rows: FrameCompareRow[] = [];
  for (const metric of [...new Set([...a.keys(), ...b.keys()])].toSorted()) {
    const xs = a.get(metric);
    const ys = b.get(metric);
    if (xs === undefined || ys === undefined) {
      rows.push({
        metric,
        before: xs ? round(median(xs), 3) : null,
        after: ys ? round(median(ys), 3) : null,
        changePct: null,
        verdict: "n/a",
      });
      continue;
    }
    const mx = median(xs);
    const my = median(ys);
    const diff = my - mx;
    const changePct = mx === 0 ? (my === 0 ? 0 : null) : round((diff / Math.abs(mx)) * 100, 1);
    const isInformational = metric.endsWith(".frames");
    const floor = metric.endsWith("Ms")
      ? floorMs
      : metric.endsWith("droppedFrames")
        ? 1
        : metric.endsWith("droppedPct")
          ? 1
          : 0;
    const limit = Math.max(floor, (Math.abs(mx) * threshold) / 100);
    let verdict: FrameCompareRow["verdict"] = "same";
    if (!isInformational) {
      if (diff > limit) verdict = "worse";
      else if (diff < -limit) verdict = "better";
    }
    rows.push({
      metric,
      before: round(mx, 3),
      after: round(my, 3),
      changePct,
      verdict,
    });
  }
  const regressed = rows.filter((row) => row.verdict === "worse").map((row) => row.metric);
  const improved = rows.filter((row) => row.verdict === "better").map((row) => row.metric);
  const table = [
    "| metric | before | after | change | verdict |",
    "| :-- | --: | --: | --: | :-- |",
    ...rows.map(
      (row) =>
        `| ${row.metric} | ${shownValue(row.before)} | ${shownValue(row.after)} | ${fmtChange(row)} | ${row.verdict} |`,
    ),
  ].join("\n");
  return { rows, table, regressed, improved };
};
