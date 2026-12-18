import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { SCRATCH } from "../git-isolation.ts";
import { RUN_MARKER, watchMachine } from "./machine.ts";
import type { ProbeInput, ProbeOutput } from "./probe.ts";
import {
  type BenchFile,
  compare,
  type Floors,
  loadWarnings,
  mismatch,
  noise,
  type Profile,
  type Run,
  summary,
} from "./report.ts";
import { indexes, inSequence, PROFILES, SCENARIOS } from "./scenarios.ts";
import { CHECKOUT_ENV } from "./target.ts";

const REPO = path.join(import.meta.dirname, "..", "..");
const RESULTS = path.join(SCRATCH, "bench");
const TMP = path.join(SCRATCH, "tmp");
const MARKER = "bench.json";
const COMMIT_FILE = ".bench-commit";
const UNPACKED_FILE = ".bench-unpacked";
const THREAD_VARIABLES = new Set([
  "UNBLOCK_THREAD_CREDENTIAL",
  "UNBLOCK_THREAD_HOME",
  "UNBLOCK_THREAD_SOCKET",
]);

const USAGE = `Usage: vp run bench <command>
  run [--quick] [--runs N] [--only <scenario>]... [--checkout <path>] [--out <file>]
                         measure a checkout and write one JSON file (default under .scratch/bench/)
  compare <before.json> <after.json> [--threshold 10] [--floors <file>]
                         compare two files; exits 1 when a gated metric got worse
  ab <checkoutA> <checkoutB> [--quick] [--rounds N] [--only <scenario>]... [--threshold 10] [--floors <file>]
                         alternate A and B (A B, then B A) on this machine, then compare
  noise [--quick] [--rounds N] [--checkout <path>] [--out <floors file>]
                         A/A on one checkout: learn this machine's noise floor per metric
  export <commit> [--to <dir>]
                         unpack a commit of this repository under .scratch/bench/src/ and install it, for ab
  wire [--out <file>]    measure what the kernel sends in upstream's budgeted situations, beside
                         the budgets read from refs/src/t3code (default under .scratch/bench/)
  frames <run|compare>   measure sustained desktop frame times in a real window against 165 Hz (6.06 ms)
Scenarios: ${SCENARIOS.join(", ")}. Keep the machine quiet while it runs.`;

class BenchError extends Error {}

const stamp = () =>
  new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replace(/\.\d+Z$/, "Z");

const readJson = <A>(file: string): A => {
  if (!fs.existsSync(file)) throw new BenchError(`There is no file at ${file}.`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as A;
};

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

const withoutThread = () =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      value === undefined || THREAD_VARIABLES.has(key) ? [] : [[key, value]],
    ),
  );

const checkoutOf = (given: string | undefined) => {
  const checkout = path.resolve(given ?? REPO);
  if (!fs.existsSync(path.join(checkout, "apps", "cli", "src", "main.ts"))) {
    throw new BenchError(`${checkout} is not a checkout of this repository.`);
  }
  if (!fs.existsSync(path.join(checkout, "node_modules"))) {
    throw new BenchError(`${checkout} has no node_modules. Run \`vp i\` there first.`);
  }
  return checkout;
};

const commitOf = (checkout: string) => {
  const file = path.join(checkout, COMMIT_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Stops every kernel whose home is under `folder` with `un stop`, and says which. */
const stopKernelsIn = (folder: string, checkout: string) => {
  if (!fs.existsSync(folder)) return;
  const main = fs.existsSync(path.join(checkout, "apps", "cli", "src", "main.ts"))
    ? path.join(checkout, "apps", "cli", "src", "main.ts")
    : path.join(REPO, "apps", "cli", "src", "main.ts");
  for (const entry of fs.readdirSync(folder)) {
    const home = path.join(folder, entry, "home");
    if (!fs.existsSync(home)) continue;
    const stopped = spawnSync(process.execPath, [main, "stop"], {
      env: { ...withoutThread(), UNBLOCK_HOME: home },
      encoding: "utf8",
    });
    if (stopped.status !== 0) {
      throw new BenchError(`Could not stop the kernel on ${home}: ${stopped.stderr.trim()}`);
    }
    if (stopped.stdout.startsWith("Stopped")) console.error(`  ${stopped.stdout.trim()}`);
  }
};

/** Kernels and folders an interrupted run left behind, found by their homes under .scratch/tmp/bench-*. */
const recoverLeftovers = () => {
  if (!fs.existsSync(TMP)) return;
  for (const entry of fs.readdirSync(TMP).filter((name) => name.startsWith("bench-"))) {
    const folder = path.join(TMP, entry);
    const marker = path.join(folder, MARKER);
    if (!fs.statSync(folder).isDirectory()) continue;
    if (!fs.existsSync(marker) && !/^bench-[0-9a-f]{8}$/.test(entry)) continue;
    const owner = fs.existsSync(marker)
      ? readJson<{ readonly owner: number; readonly checkout: string }>(marker)
      : { owner: 0, checkout: REPO };
    if (owner.owner !== process.pid && owner.owner !== 0 && isAlive(owner.owner)) continue;
    console.error(`A bench run left ${folder}; stopping its kernels and removing it.`);
    stopKernelsIn(folder, owner.checkout);
    fs.rmSync(folder, { recursive: true, force: true });
  }
};

const runOnce = async (
  checkout: string,
  profile: Profile,
  scenarios: ReadonlyArray<string>,
): Promise<Run> => {
  const id = crypto.randomBytes(4).toString("hex");
  const folder = path.join(TMP, `bench-${id}`);
  fs.mkdirSync(folder, { recursive: true });
  writeJson(path.join(folder, MARKER), { owner: process.pid, checkout });
  const out = path.join(folder, "probe.json");
  const input: ProbeInput = { checkout, profile, scenarios, work: folder, out };
  const watcher = watchMachine(id);
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          path.join(import.meta.dirname, "target.ts"),
          path.join(import.meta.dirname, "probe.ts"),
          JSON.stringify(input),
        ],
        {
          env: { ...withoutThread(), [CHECKOUT_ENV]: checkout, [RUN_MARKER]: id },
          stdio: ["ignore", "inherit", "inherit"],
        },
      );
      child.once("error", reject);
      child.once("close", resolve);
    });
    const machine = watcher.stop();
    if (!fs.existsSync(out))
      throw new BenchError(`The probe exited with ${status} and measured nothing.`);
    const probed = readJson<ProbeOutput>(out);
    return { machine, metrics: probed.metrics, skipped: probed.skipped };
  } finally {
    watcher.stop();
    stopKernelsIn(folder, checkout);
    fs.rmSync(folder, { recursive: true, force: true });
  }
};

const fileFor = (
  checkout: string,
  profile: Profile,
  scenarios: ReadonlyArray<string>,
): BenchFile => ({
  meta: {
    profile,
    scenarios,
    checkout,
    commit: commitOf(checkout),
    platform: `${process.platform}-${process.arch}`,
    cpus: os.availableParallelism(),
    node: process.version,
    startedAt: new Date().toISOString(),
  },
  runs: [],
});

const printSkipped = (file: BenchFile, side = "") => {
  const skipped = new Map<string, string>();
  for (const run of file.runs)
    for (const [name, reason] of Object.entries(run.skipped)) skipped.set(name, reason);
  for (const [name, reason] of skipped) console.log(`${side}skipped ${name}: ${reason}`);
};

const scenariosOf = (only: ReadonlyArray<string>) => {
  const unknown = only.filter((name) => !SCENARIOS.includes(name));
  if (unknown.length > 0) {
    throw new BenchError(
      `Unknown scenario: ${unknown.join(", ")}. The scenarios are ${SCENARIOS.join(", ")}.`,
    );
  }
  return only.length === 0 ? SCENARIOS : only;
};

const positive = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new BenchError(`${name} takes a whole number above 0.`);
  return parsed;
};

const run = async (args: string[]) => {
  const { values } = parseArgs({
    args,
    options: {
      quick: { type: "boolean", default: false },
      runs: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      checkout: { type: "string" },
      out: { type: "string" },
    },
  });
  const profile: Profile = values.quick ? "quick" : "full";
  const checkout = checkoutOf(values.checkout);
  const scenarios = scenariosOf(values.only);
  const runs = positive(values.runs, "--runs") ?? PROFILES[profile].runs;
  const out = path.resolve(values.out ?? path.join(RESULTS, `${profile}-${stamp()}.json`));
  recoverLeftovers();
  const started = performance.now();
  const measured: Run[] = [];
  const file = { ...fileFor(checkout, profile, scenarios), runs: measured };
  await inSequence(indexes(runs), async (index) => {
    console.error(`run ${index + 1}/${runs}`);
    measured.push(await runOnce(checkout, profile, scenarios));
    writeJson(out, file);
  });
  console.log(summary(file));
  printSkipped(file);
  for (const warning of loadWarnings("this run", file)) console.log(`warning: ${warning}`);
  console.log(`${out} (${Math.round((performance.now() - started) / 1_000)} s)`);
};

const floorsOf = (file: string | undefined) =>
  file === undefined ? undefined : readJson<Floors>(path.resolve(file));

const threshold = (value: string | undefined) => {
  const parsed = Number(value ?? "10");
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new BenchError("--threshold takes a percentage.");
  return parsed;
};

const report = (
  before: BenchFile,
  after: BenchFile,
  options: { threshold: number; floors?: Floors | undefined },
) => {
  const refused = mismatch(before, after);
  if (refused !== undefined) throw new BenchError(`Cannot compare: ${refused}.`);
  const compared = compare(before, after, options);
  console.log(compared.table);
  printSkipped(before, "before: ");
  printSkipped(after, "after: ");
  for (const warning of [...loadWarnings("before", before), ...loadWarnings("after", after)]) {
    console.log(`warning: ${warning}`);
  }
  console.log(
    compared.regressed.length > 0
      ? `worse: ${compared.regressed.join(", ")}`
      : `nothing gated got worse${compared.improved.length > 0 ? `; better: ${compared.improved.join(", ")}` : ""}`,
  );
  if (compared.regressed.length > 0) process.exitCode = 1;
};

const compareFiles = (args: string[]) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { threshold: { type: "string" }, floors: { type: "string" } },
  });
  const [before, after] = positionals;
  if (before === undefined || after === undefined) throw new BenchError(USAGE);
  report(readJson<BenchFile>(path.resolve(before)), readJson<BenchFile>(path.resolve(after)), {
    threshold: threshold(values.threshold),
    floors: floorsOf(values.floors),
  });
};

/** Runs A and B alternately (A B, then B A), saving each side after each of its runs. */
const alternate = async (
  checkouts: readonly [string, string],
  profile: Profile,
  scenarios: ReadonlyArray<string>,
  rounds: number,
  dir: string,
) => {
  const files: [BenchFile, BenchFile] = [
    fileFor(checkouts[0], profile, scenarios),
    fileFor(checkouts[1], profile, scenarios),
  ];
  const names = ["a.json", "b.json"] as const;
  try {
    const order = indexes(rounds).flatMap((round) =>
      round % 2 === 0 ? ([0, 1] as const) : ([1, 0] as const),
    );
    await inSequence(order, async (side, index) => {
      console.error(`round ${Math.floor(index / 2) + 1}/${rounds}: ${side === 0 ? "A" : "B"}`);
      const measured = await runOnce(checkouts[side], profile, scenarios);
      files[side] = { ...files[side], runs: [...files[side].runs, measured] };
      writeJson(path.join(dir, names[side]), files[side]);
    });
  } catch (error) {
    console.error(
      `ab stopped early; ${dir} keeps ${files[0].runs.length} A and ${files[1].runs.length} B runs`,
    );
    throw error;
  }
  return files;
};

const ab = async (args: string[]) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      quick: { type: "boolean", default: false },
      rounds: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      threshold: { type: "string" },
      floors: { type: "string" },
    },
  });
  const [a, b] = positionals;
  if (a === undefined || b === undefined) throw new BenchError(USAGE);
  const profile: Profile = values.quick ? "quick" : "full";
  const rounds = positive(values.rounds, "--rounds") ?? PROFILES[profile].runs;
  if (a === "" || b === "")
    throw new BenchError("ab needs two checkout paths; one given is empty.");
  const checkouts = [checkoutOf(a), checkoutOf(b)] as const;
  if (checkouts[0] === checkouts[1]) {
    throw new BenchError(
      `Both paths are ${checkouts[0]}. To measure one checkout against itself, use \`noise\`.`,
    );
  }
  const scenarios = scenariosOf(values.only);
  const options = { threshold: threshold(values.threshold), floors: floorsOf(values.floors) };
  recoverLeftovers();
  const dir = path.join(RESULTS, `ab-${stamp()}`);
  const started = performance.now();
  const [before, after] = await alternate(checkouts, profile, scenarios, rounds, dir);
  report(before, after, options);
  console.log(`${dir} (${Math.round((performance.now() - started) / 1_000)} s)`);
};

const noiseRun = async (args: string[]) => {
  const { values } = parseArgs({
    args,
    options: {
      quick: { type: "boolean", default: false },
      rounds: { type: "string" },
      checkout: { type: "string" },
      out: { type: "string" },
    },
  });
  const profile: Profile = values.quick ? "quick" : "full";
  const rounds = positive(values.rounds, "--rounds") ?? PROFILES[profile].runs;
  const checkout = checkoutOf(values.checkout);
  const out = path.resolve(values.out ?? path.join(RESULTS, "floors.json"));
  recoverLeftovers();
  const dir = path.join(RESULTS, `noise-${stamp()}`);
  const started = performance.now();
  const pair = await alternate([checkout, checkout], profile, SCENARIOS, rounds, dir);
  const found = noise([pair], `${process.platform}-${process.arch}`);
  console.log(found.table);
  console.log("");
  console.log("With the default floors, this A/A pair compares as:");
  const compared = compare(pair[0], pair[1]);
  console.log(compared.table);
  console.log(
    compared.regressed.length > 0
      ? `A/A reported worse: ${compared.regressed.join(", ")}; the floors file raises those floors`
      : "A/A reported nothing worse",
  );
  for (const warning of [...loadWarnings("A", pair[0]), ...loadWarnings("B", pair[1])]) {
    console.log(`warning: ${warning}`);
  }
  writeJson(out, found.floors);
  console.log(`${out}; runs in ${dir} (${Math.round((performance.now() - started) / 1_000)} s)`);
};

const git = (...gitArgs: string[]) =>
  spawnSync("git", ["-C", REPO, ...gitArgs], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "buffer",
    maxBuffer: 1024 * 1024 * 1024,
  });

const exportCommit = (args: string[]) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { to: { type: "string" } },
  });
  const [commit] = positionals;
  if (commit === undefined) throw new BenchError(USAGE);
  const resolved = git("rev-parse", "--verify", `${commit}^{commit}`);
  if (resolved.status !== 0) throw new BenchError(`${commit} is not a commit of this repository.`);
  const sha = resolved.stdout.toString().trim();
  const dir = path.resolve(values.to ?? path.join(RESULTS, "src", sha.slice(0, 12)));
  if (fs.existsSync(path.join(dir, COMMIT_FILE)) && fs.existsSync(path.join(dir, "node_modules"))) {
    console.log(dir);
    return;
  }
  const started = performance.now();
  const unpackedFile = path.join(dir, UNPACKED_FILE);
  const alreadyUnpacked =
    fs.existsSync(unpackedFile) && fs.readFileSync(unpackedFile, "utf8").trim() === sha;
  if (!alreadyUnpacked) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
      throw new BenchError(`${dir} exists and is not an export of ${sha}. Choose another --to.`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const archive = git("archive", "--format=tar", sha);
    if (archive.status !== 0)
      throw new BenchError(`git archive failed: ${archive.stderr.toString().trim()}`);
    const unpacked = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout });
    if (unpacked.status !== 0)
      throw new BenchError(`tar failed: ${unpacked.stderr.toString().trim()}`);
    fs.writeFileSync(unpackedFile, `${sha}\n`);
  }
  let installed = spawnSync("vp", ["i", "--frozen-lockfile", "--offline"], {
    cwd: dir,
    env: withoutThread(),
    stdio: "inherit",
  });
  if (installed.status !== 0) {
    console.error("`vp i --frozen-lockfile --offline` failed; retrying with network access...");
    installed = spawnSync("vp", ["i", "--frozen-lockfile"], {
      cwd: dir,
      env: withoutThread(),
      stdio: "inherit",
    });
  }
  if (installed.status !== 0) {
    throw new BenchError(
      `\`vp i --frozen-lockfile\` failed in ${dir} (exit ${installed.status ?? "unknown"}).`,
    );
  }
  fs.writeFileSync(path.join(dir, COMMIT_FILE), `${sha}\n`);
  console.error(`exported ${sha} in ${Math.round((performance.now() - started) / 1_000)} s`);
  console.log(dir);
};

const wire = async (args: string[]) => {
  const { values } = parseArgs({ args, options: { out: { type: "string" } } });
  const out = path.resolve(values.out ?? path.join(RESULTS, `wire-${stamp()}.md`));
  recoverLeftovers();
  const folder = path.join(TMP, `bench-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(folder, { recursive: true });
  writeJson(path.join(folder, MARKER), { owner: process.pid, checkout: REPO });
  const started = performance.now();
  try {
    const { runWire } = await import("./wire.ts");
    const written = await runWire({ checkout: REPO, work: folder });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, written);
    console.log(written);
  } finally {
    stopKernelsIn(folder, REPO);
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log(`${out} (${Math.round((performance.now() - started) / 1_000)} s)`);
};

const main = async () => {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "run":
      return run(rest);
    case "compare":
      return compareFiles(rest);
    case "ab":
      return ab(rest);
    case "noise":
      return noiseRun(rest);
    case "export":
      return exportCommit(rest);
    case "wire":
      return wire(rest);
    case "frames": {
      const { runFramesCli } = await import("./frames.ts");
      return runFramesCli(rest);
    }
    default:
      throw new BenchError(USAGE);
  }
};

try {
  await main();
} catch (error) {
  if (!(error instanceof BenchError)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}
