// The statistics follow pingdotgg/t3code's scripts/metrics/core/report.ts and
// scripts/metrics/server/report.ts at ecc3ba7 (MIT, Copyright (c) 2026 T3 Tools Inc.): medians
// over runs, a seeded bootstrap interval of the median difference, floors per metric and A/A noise.

export const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

const sorted = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b);

/** Nearest-rank percentile, so p99 of few samples is a value that was measured. */
export const percentile = (values: ReadonlyArray<number>, p: number) => {
  const ordered = sorted(values);
  return (
    ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil((p / 100) * ordered.length) - 1))] ??
    0
  );
};

export const median = (values: ReadonlyArray<number>) => {
  const ordered = sorted(values);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length === 0) return 0;
  return ordered.length % 2
    ? (ordered[middle] ?? 0)
    : ((ordered[middle - 1] ?? 0) + (ordered[middle] ?? 0)) / 2;
};

/** 95% bootstrap interval of median(b) - median(a), with a fixed seed so reruns agree. */
export const bootstrapMedianDifference = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) => {
  let seed = 0x5eed;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const resample = (values: ReadonlyArray<number>) =>
    median(Array.from(values, () => values[Math.floor(random() * values.length)] ?? 0));
  const differences = sorted(Array.from({ length: 2_000 }, () => resample(b) - resample(a)));
  return [differences[49] ?? 0, differences[1_949] ?? 0] as const;
};

export interface MachineState {
  /** The highest 1-minute load average read through the run. */
  readonly load1: number | null;
  /** Cores other node and agent processes kept busy over the run; Linux only. */
  readonly otherCpuCores: number | null;
  readonly minutes: number;
}

/** CPU seconds spent between two reads keyed by pid and start time; a process that exited is lost. */
export const competingBetween = (
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
) => [...after].reduce((total, [key, seconds]) => total + seconds - (before.get(key) ?? 0), 0);

export const HEAVY_LOAD_PER_CPU = 0.75;
export const HEAVY_OTHER_CPU_SHARE = 0.25;

export type Profile = "quick" | "full";

export interface BenchMeta {
  readonly profile: Profile;
  readonly scenarios: ReadonlyArray<string>;
  readonly checkout: string;
  readonly commit: string | null;
  readonly platform: string;
  readonly cpus: number;
  readonly node: string;
  readonly startedAt: string;
}

export interface Run {
  readonly machine: MachineState;
  readonly metrics: Readonly<Record<string, number>>;
  /** Scenarios this run could not measure on its checkout, and why. */
  readonly skipped: Readonly<Record<string, string>>;
}

export interface BenchFile {
  readonly meta: BenchMeta;
  readonly runs: ReadonlyArray<Run>;
}

/** One line per side whose runs shared the machine with heavy load, so its numbers are suspect. */
export const loadWarnings = (
  side: string,
  file: {
    readonly meta: { readonly cpus: number };
    readonly runs: ReadonlyArray<{ readonly machine: MachineState }>;
  },
) => {
  const { cpus } = file.meta;
  const loaded = file.runs.flatMap(({ machine }) =>
    (
      machine.otherCpuCores === null
        ? (machine.load1 ?? 0) >= cpus * HEAVY_LOAD_PER_CPU
        : machine.otherCpuCores >= cpus * HEAVY_OTHER_CPU_SHARE
    )
      ? [machine]
      : [],
  );
  if (loaded.length === 0) return [];
  const worstLoad = Math.max(...loaded.map(({ load1 }) => load1 ?? 0));
  const worstOther = Math.max(...loaded.map(({ otherCpuCores }) => otherCpuCores ?? 0));
  return [
    `${side} ran under heavy load in ${loaded.length} of ${file.runs.length} runs (load up to ${worstLoad} on ${cpus} CPUs, other node and agent processes up to ${worstOther} cores); rerun on a quieter machine before trusting a change`,
  ];
};

/**
 * How a metric is judged. `gated` counts once its change clears `floor` and the threshold;
 * `uncalibrated` counts only once a floors file from `noise` says it may; `informational` is
 * printed and never counted.
 */
export type Gate = "gated" | "uncalibrated" | "informational";

export interface NoiseRule {
  readonly pattern: RegExp;
  /** Absolute change a metric must clear on top of the relative threshold, in its own unit. */
  readonly floor: number;
  readonly gate: Gate;
}

const informational = (pattern: RegExp): NoiseRule => ({
  pattern,
  floor: 0,
  gate: "informational",
});

/** First match wins. Re-derive from A/A runs with `vp run bench noise`. */
export const NOISE_RULES: ReadonlyArray<NoiseRule> = [
  informational(/Count$/),
  informational(/^mcp\.toolsBytes$/),
  informational(/^fleet\.setupMs$/),
  informational(/^fleet\.(search|find)(Ms|Bytes)$/),
  informational(/^startup\.cold/),
  informational(/^streaming\.(paced\.)?dbBytes$/),
  informational(/^streaming\.(eventRows|eventBytes)$/),
  { pattern: /^streaming\.paced\.eventRows$/, floor: 0, gate: "gated" },
  { pattern: /^idle\.cpuPct$/, floor: 2, gate: "uncalibrated" },
  { pattern: /^idle\.loopDelayP99Ms$/, floor: 5, gate: "uncalibrated" },
  { pattern: /^idle\.rssMB$/, floor: 100, gate: "gated" },
  { pattern: /Bytes$/, floor: 512, gate: "gated" },
  { pattern: /PerSec$/, floor: 2_000, gate: "gated" },
  { pattern: /\.p99$/, floor: 0, gate: "uncalibrated" },
  { pattern: /^startup\./, floor: 300, gate: "gated" },
  { pattern: /^cli\.runMs$/, floor: 50, gate: "gated" },
  { pattern: /^threads\.createWorktreeMs$/, floor: 50, gate: "gated" },
  { pattern: /^extensions\.loadMs$/, floor: 20, gate: "gated" },
  { pattern: /^streaming\.burstMs$/, floor: 40, gate: "gated" },
  { pattern: /^stream\.itemUs$/, floor: 100, gate: "gated" },
  { pattern: /^store\.putUs\.median$/, floor: 150, gate: "gated" },
  { pattern: /^remote\.statusUs\.median$/, floor: 60, gate: "gated" },
  { pattern: /^rpc\./, floor: 30, gate: "gated" },
  { pattern: /Us(\.median)?$/, floor: 5, gate: "gated" },
  { pattern: /Ms(\.median)?$/, floor: 5, gate: "gated" },
  { pattern: /./, floor: 0, gate: "uncalibrated" },
];

export const noiseRule = (metric: string): NoiseRule =>
  NOISE_RULES.find((rule) => rule.pattern.test(metric)) ?? {
    pattern: /./,
    floor: 0,
    gate: "gated",
  };

/** Per-metric floors from `noise`, which `compare --floors` uses before the defaults. */
export interface Floors {
  readonly platform: string;
  readonly floors: Readonly<Record<string, { readonly floor: number; readonly gate: boolean }>>;
}

/** Throughput, where a drop is the regression. */
export const higherIsBetter = (metric: string) => metric.endsWith("PerSec");

/** Why two files cannot be compared at all. */
export const mismatch = (before: BenchFile, after: BenchFile) => {
  if (before.meta.profile !== after.meta.profile) {
    return `before is a ${before.meta.profile} run and after a ${after.meta.profile} one; compare quick runs only with quick runs`;
  }
  const scenarios = (file: BenchFile) => file.meta.scenarios.toSorted().join(",");
  if (scenarios(before) !== scenarios(after)) {
    return `before ran ${scenarios(before)} and after ${scenarios(after)}; compare runs of the same scenarios`;
  }
  return undefined;
};

/** Every metric's values across a file's runs. */
export const seriesOf = (file: BenchFile) => {
  const values = new Map<string, number[]>();
  for (const run of file.runs) {
    for (const [metric, value] of Object.entries(run.metrics)) {
      values.set(metric, [...(values.get(metric) ?? []), value]);
    }
  }
  return values;
};

const shown = (value: number) => {
  const magnitude = Math.abs(value);
  return String(round(value, magnitude >= 100 ? 0 : magnitude >= 10 ? 1 : 2));
};

export type Verdict = "better" | "same" | "worse" | "not gated" | "n/a";

export interface Row {
  readonly metric: string;
  readonly before: number | null;
  readonly after: number | null;
  readonly verdict: Verdict;
  /** For a metric that is not gated: which way it would have gone. */
  readonly moved: "better" | "worse" | "";
}

/**
 * Two files side by side by median. A gated metric is worse when the 95% bootstrap interval of
 * the median difference clears both the threshold (percent of the before median) and its floor;
 * with fewer than two runs a side there is no interval, so nothing is gated.
 */
export const compare = (
  before: BenchFile,
  after: BenchFile,
  options: { readonly threshold?: number; readonly floors?: Floors | undefined } = {},
) => {
  const threshold = options.threshold ?? 10;
  const a = seriesOf(before);
  const b = seriesOf(after);
  const rows: Row[] = [];
  for (const metric of [...new Set([...a.keys(), ...b.keys()])].toSorted()) {
    const x = a.get(metric);
    const y = b.get(metric);
    if (x === undefined || y === undefined) {
      rows.push({
        metric,
        before: x === undefined ? null : median(x),
        after: y === undefined ? null : median(y),
        verdict: "n/a",
        moved: "",
      });
      continue;
    }
    const rule = noiseRule(metric);
    const calibrated = options.floors?.floors[metric];
    const mx = median(x);
    const my = median(y);
    const limit = Math.max(calibrated?.floor ?? rule.floor, (Math.abs(mx) * threshold) / 100);
    const repeated = x.length > 1 && y.length > 1;
    const [low, high] = repeated ? bootstrapMedianDifference(x, y) : [my - mx, my - mx];
    const up = low > limit;
    const down = high < -limit;
    const moved = up || down ? (up !== higherIsBetter(metric) ? "worse" : "better") : "";
    const gated =
      repeated && rule.gate !== "informational" && (calibrated?.gate ?? rule.gate === "gated");
    rows.push({
      metric,
      before: mx,
      after: my,
      verdict: gated ? (moved === "" ? "same" : moved) : "not gated",
      moved,
    });
  }
  const regressed = rows.filter((row) => row.verdict === "worse").map((row) => row.metric);
  const improved = rows.filter((row) => row.verdict === "better").map((row) => row.metric);
  const change = (row: Row) => {
    if (row.before === null || row.after === null) return "n/a";
    if (row.before === 0) return row.after === 0 ? "0%" : "new";
    const percent = ((row.after - row.before) / Math.abs(row.before)) * 100;
    return `${percent > 0 ? "+" : ""}${Math.round(percent)}%`;
  };
  const table = [
    "| metric | before | after | change | verdict |",
    "| :-- | --: | --: | --: | :-- |",
    ...rows.map(
      (row) =>
        `| ${row.metric} | ${row.before === null ? "–" : shown(row.before)} | ${row.after === null ? "–" : shown(row.after)} | ${change(row)} | ${row.verdict === "not gated" && row.moved !== "" ? `not gated (${row.moved})` : row.verdict} |`,
    ),
  ].join("\n");
  return { rows, table, regressed, improved };
};

/** Two significant digits, rounded up, so a derived floor never sits under what was seen. */
const ceilSignificant = (value: number) => {
  if (value <= 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(value)) - 1);
  return round(Math.ceil(value / step) * step, 6);
};

/** An A/A interval wider than this share of a metric's median makes it too noisy to gate on. */
export const NOISY_SHARE = 0.5;

/**
 * Each metric's spread over A/A pairs (one checkout against itself) as `compare` sees it. The
 * floor is half the widest interval or the largest A/A median difference, whichever is larger;
 * a metric whose interval is wider than half its median is marked too noisy to gate.
 */
export const noise = (pairs: ReadonlyArray<readonly [BenchFile, BenchFile]>, platform: string) => {
  const found = new Map<string, { medians: number[]; halfWidth: number; aaDifference: number }>();
  for (const [before, after] of pairs) {
    const a = seriesOf(before);
    const b = seriesOf(after);
    for (const [metric, x] of a) {
      const y = b.get(metric);
      if (y === undefined) continue;
      const [low, high] = bootstrapMedianDifference(x, y);
      const entry = found.get(metric) ?? { medians: [], halfWidth: 0, aaDifference: 0 };
      entry.medians.push(median([...x, ...y]));
      entry.halfWidth = Math.max(entry.halfWidth, (high - low) / 2);
      entry.aaDifference = Math.max(entry.aaDifference, Math.abs(median(y) - median(x)));
      found.set(metric, entry);
    }
  }
  const rows = [...found]
    .toSorted(([x], [y]) => x.localeCompare(y))
    .map(([metric, entry]) => {
      const middle = median(entry.medians);
      const rule = noiseRule(metric);
      return {
        metric,
        median: middle,
        halfWidth: entry.halfWidth,
        aaDifference: entry.aaDifference,
        defaultFloor: rule.floor,
        floor: Math.max(
          rule.floor,
          ceilSignificant(Math.max(entry.halfWidth / 2, entry.aaDifference)),
        ),
        gate: rule.gate !== "informational" && entry.halfWidth <= Math.abs(middle) * NOISY_SHARE,
      };
    });
  const floors: Floors = {
    platform,
    floors: Object.fromEntries(
      rows.map((row) => [row.metric, { floor: row.floor, gate: row.gate }]),
    ),
  };
  const table = [
    "| metric | median | ± A/A interval | A/A diff | default floor | floor | gate |",
    "| :-- | --: | --: | --: | --: | --: | :-: |",
    ...rows.map(
      (row) =>
        `| ${row.metric} | ${shown(row.median)} | ${shown(row.halfWidth)} | ${shown(row.aaDifference)} | ${row.defaultFloor} | ${row.floor} | ${row.gate ? "yes" : "no, too noisy"} |`,
    ),
  ].join("\n");
  return { rows, floors, table };
};

/** A file's metrics by median, with the range its runs covered. */
export const summary = (file: BenchFile) =>
  [
    "| metric | median | spread |",
    "| :-- | --: | --: |",
    ...[...seriesOf(file)]
      .toSorted(([x], [y]) => x.localeCompare(y))
      .map(([metric, values]) => {
        const middle = median(values);
        const low = Math.min(...values);
        const high = Math.max(...values);
        const spread =
          values.length < 2
            ? "–"
            : middle === 0
              ? `${shown(low)}–${shown(high)}`
              : `±${Math.round(((high - low) / 2 / Math.abs(middle)) * 100)}%`;
        return `| ${metric} | ${shown(middle)} | ${spread} |`;
      }),
  ].join("\n");
