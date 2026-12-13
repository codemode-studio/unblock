import * as fs from "node:fs";

import type { Profile } from "./report.ts";
import {
  IN_PROCESS_SCENARIOS,
  inSequence,
  KERNEL_SCENARIOS,
  type Measured,
  PROFILES,
} from "./scenarios.ts";

export interface ProbeInput {
  readonly checkout: string;
  readonly profile: Profile;
  readonly scenarios: ReadonlyArray<string>;
  readonly work: string;
  readonly out: string;
}

export interface ProbeOutput {
  readonly metrics: Record<string, number>;
  readonly skipped: Record<string, string>;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

const input = JSON.parse(process.argv[2] ?? "{}") as ProbeInput;
const { sizes } = PROFILES[input.profile];
const output: ProbeOutput = { metrics: {}, skipped: {} };
const record = (measured: Measured) => Object.assign(output.metrics, measured);
const save = () => fs.writeFileSync(input.out, `${JSON.stringify(output)}\n`);

const inProcess = IN_PROCESS_SCENARIOS.filter((name) => input.scenarios.includes(name));
if (inProcess.length > 0) {
  try {
    const { IN_PROCESS } = await import("./in-process.ts");
    await inSequence(inProcess, async (name) => {
      console.error(`  ${name}`);
      try {
        record(await IN_PROCESS[name](sizes, input.work));
      } catch (error) {
        output.skipped[name] = describe(error);
      }
      save();
    });
  } catch (error) {
    for (const name of inProcess) output.skipped[name] = `cannot load: ${describe(error)}`;
  }
}

const onKernel = KERNEL_SCENARIOS.filter((name) => input.scenarios.includes(name));
if (onKernel.length > 0) {
  try {
    const { runOnKernel } = await import("./kernel.ts");
    await runOnKernel({
      checkout: input.checkout,
      work: input.work,
      sizes,
      scenarios: onKernel,
      record: (measured) => {
        record(measured);
        save();
      },
      skip: (name, reason) => {
        output.skipped[name] = reason;
        save();
      },
    });
  } catch (error) {
    for (const name of onKernel) {
      if (!Object.keys(output.metrics).some((metric) => metric.startsWith(`${name}.`))) {
        output.skipped[name] ??= describe(error);
      }
    }
  }
}
save();
process.exit(0);
