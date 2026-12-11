// Follows pingdotgg/t3code's scripts/metrics/core/run.ts at ecc3ba7 (MIT, Copyright (c) 2026 T3 Tools Inc.): the
// machine watcher that records the load and the CPU other node and agent processes used during a run.
import * as fs from "node:fs";
import * as os from "node:os";

import { competingBetween, type MachineState, round } from "./report.ts";

/** Set on every process a run starts, so the watcher never counts the run's own kernels as competition. */
export const RUN_MARKER = "UNBLOCK_BENCH_RUN";

const COMPETING = /^(node|claude|codex|vite|vp|pnpm|bun|cargo|rustc|tsc|tsgo)/;

const SAMPLE_MS = 5_000;

const load1 = () => {
  if (process.platform === "linux") {
    try {
      return Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
    } catch {
      return null;
    }
  }
  return process.platform === "win32" ? null : (os.loadavg()[0] ?? null);
};

const ownedBy = (pid: string, marker: string) => {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(`${RUN_MARKER}=${marker}\0`);
  } catch {
    return false;
  }
};

/** CPU seconds of competing processes keyed by pid and start time; Linux only. */
const competingCpuSeconds = (marker: string) => {
  if (process.platform !== "linux") return null;
  const cpu = new Map<string, number>();
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const open = stat.indexOf(" (");
    const close = stat.lastIndexOf(") ");
    if (open < 0 || close < 0 || !COMPETING.test(stat.slice(open + 2, close))) continue;
    if (ownedBy(entry, marker)) continue;
    const fields = stat.slice(close + 2).split(" ");
    cpu.set(`${entry}:${fields[19]}`, (Number(fields[11]) + Number(fields[12])) / 100);
  }
  return cpu;
};

/** Starts watching the machine for one run; `stop` says what competed with it. */
export const watchMachine = (marker: string) => {
  const startedAt = performance.now();
  const loads: number[] = [];
  let previous = competingCpuSeconds(marker);
  let competing: number | null = previous === null ? null : 0;
  const read = () => {
    const load = load1();
    if (load !== null && Number.isFinite(load)) loads.push(load);
    if (previous === null || competing === null) return;
    const next = competingCpuSeconds(marker);
    if (next === null) {
      competing = null;
      return;
    }
    competing += competingBetween(previous, next);
    previous = next;
  };
  read();
  const timer = setInterval(read, SAMPLE_MS);
  return {
    stop: (): MachineState => {
      clearInterval(timer);
      read();
      const elapsed = (performance.now() - startedAt) / 1_000;
      return {
        load1: loads.length > 0 ? round(Math.max(...loads), 2) : null,
        otherCpuCores: competing !== null && elapsed > 0 ? round(competing / elapsed, 2) : null,
        minutes: round(elapsed / 60, 1),
      };
    },
  };
};
