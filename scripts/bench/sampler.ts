import * as fs from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { LOOP_FILE_ENV } from "./scenarios.ts";

const file = process.env[LOOP_FILE_ENV];
const isKernel = process.argv.includes("serve") && !process.argv.includes("--detach");

if (file !== undefined && file !== "" && isKernel) {
  const resolution = 10;
  const histogram = monitorEventLoopDelay({ resolution });
  histogram.enable();
  const timer = setInterval(() => {
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        at: Date.now(),
        p99Ms: Math.max(0, histogram.percentile(99) / 1e6 - resolution),
        maxMs: Math.max(0, histogram.max / 1e6 - resolution),
        count: histogram.count,
      })}\n`,
    );
    histogram.reset();
  }, 1_000);
  timer.unref();
}
