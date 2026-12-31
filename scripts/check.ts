import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { tryAcquireExclusive } from "../apps/cli/src/file-lock.ts";
import { changedSince, cliTests, DESKTOP_FILES, TEAR_FILES, touches } from "./affected.ts";

const USAGE = `Usage: vp run check [path...] [--plan]
Checks what differs from origin/main: format, lint and types, then only the tests it can break.
  path     check these files and folders alone, in a clean copy without anyone else's edits
  --plan   print what would run
It takes its own turns in scripts/heavy. vp run check:all runs every test.`;

const ROOT = path.join(import.meta.dirname, "..");
const COPIES = path.join(ROOT, ".scratch/check");
const LIKELY = 6;
const MAC = process.platform === "darwin";

// `vp run` puts this checkout's tools first, and a copy's tests must not load a second Vitest.
process.env.PATH = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter((folder) => folder !== path.join(ROOT, "node_modules/.bin"))
  .join(path.delimiter);

class CheckError extends Error {}

interface Step {
  readonly name: string;
  readonly command: ReadonlyArray<string>;
  /** What it waits its turn as in scripts/heavy. */
  readonly kind?: "suite" | "rust";
}

const say = (line: string) => process.stdout.write(`${line}\n`);

const stepsFor = (root: string, base: string, changed: ReadonlyArray<string>) => {
  const cli = cliTests(root, base, changed, LIKELY).map((file) => path.relative("apps/cli", file));
  const suites: Array<Step> = [
    {
      name: "Package tests",
      kind: "suite",
      command: [
        "vp",
        "run",
        "--cache",
        "--parallel",
        "--concurrency-limit",
        "2",
        "--filter",
        "!@unblock/cli",
        "--filter",
        "!@unblock/monorepo",
        "test",
      ],
    },
  ];
  if (cli.length > 0) {
    suites.push({
      name: `CLI tests (${cli.map((file) => path.basename(file, ".test.ts")).join(", ")})`,
      kind: "suite",
      command: ["vp", "run", "--cache", "@unblock/cli#test", ...cli],
    });
  }
  const tear: Step = { name: "Tear", command: ["vp", "run", "tear"] };
  const desktop: Step = {
    name: "Desktop app",
    kind: "rust",
    command: ["vp", "run", "check:desktop"],
  };
  return {
    first: [
      { name: "Format and lint", command: ["vp", "check"] },
      { name: "Types", command: ["vp", "run", "--cache", "typecheck"] },
      { name: "Ported files", command: ["vp", "run", "port", "verify"] },
    ] satisfies ReadonlyArray<Step>,
    lanes: [
      suites,
      touches(changed, TEAR_FILES) ? [tear] : [],
      touches(changed, DESKTOP_FILES) ? [desktop] : [],
    ],
  };
};

/** Whether every command of a `vp run` would replay, so it needs no turn. */
const replays = ([, , ...task]: ReadonlyArray<string>, cwd: string) => {
  const { plan }: { plan: Record<string, { steps: Array<{ cache?: { status: string } }> }> } =
    JSON.parse(
      execFileSync("vp", ["run", "--dry-run", "--json", ...task], {
        cwd,
        encoding: "utf8",
        maxBuffer: 1 << 28,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  return Object.values(plan).every(({ steps }) =>
    steps.every(({ cache }) => cache?.status === "hit"),
  );
};

const seconds = (from: number, to: number) => `${((to - from) / 1000).toFixed(1)}s`;

const run = async (step: Step, root: string, env: NodeJS.ProcessEnv) => {
  const queued = step.kind !== undefined && !MAC && !replays(step.command, root);
  const [program = "", ...args] = queued
    ? [path.join(ROOT, "scripts/heavy"), step.kind, ...step.command]
    : step.command;
  const log = path.join(
    root,
    ".scratch",
    `check-${step.name.replace(/\W.*/, "").toLowerCase()}.log`,
  );
  const spawned = Date.now();
  let started: number | undefined;
  let printed = "";
  const child = spawn(program, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const hear = (chunk: string) => {
    printed += chunk;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("Waiting for")) say(`  ${step.name}: ${line.toLowerCase()}`);
      else if (line !== "") started ??= Date.now();
    }
  };
  child.stdout.setEncoding("utf8").on("data", hear);
  child.stderr.setEncoding("utf8").on("data", hear);
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve(status ?? 1));
  });
  fs.writeFileSync(log, printed);
  const from = (queued && started) || spawned;
  const waited = from - spawned > 2_000 ? `, after waiting ${seconds(spawned, from)}` : "";
  say(`${code === 0 ? "✓" : "✗"} ${step.name}  ${seconds(from, Date.now())}${waited}`);
  if (code !== 0) say(`${printed.trimEnd().split("\n").slice(-60).join("\n")}\nAll of it: ${log}`);
  return code === 0;
};

const inOrder = async (steps: ReadonlyArray<Step>, root: string, env: NodeJS.ProcessEnv) => {
  let passed = true;
  for (const step of steps) passed = (await run(step, root, env)) && passed;
  return passed;
};

const lockCopy = (slot: string) => tryAcquireExclusive(path.join(COPIES, `${slot}.lock.db`));

const claim = () => {
  for (let slot = 1; ; slot++) {
    const lock = lockCopy(String(slot));
    if (lock !== "busy") return { copy: path.join(COPIES, String(slot)), lock };
  }
};

/** Deletes the gigabytes that finished and killed checks built, in every copy no check is using. */
const clearIdleCopies = () => {
  for (const slot of fs.readdirSync(COPIES).filter((name) => /^\d+$/.test(name))) {
    const lock = lockCopy(slot);
    if (lock === "busy") continue;
    for (const made of [".scratch/target", ".scratch/tmp"]) {
      fs.rmSync(path.join(COPIES, slot, made), { recursive: true, force: true });
    }
    lock.close();
  }
};

const DELETE_UNTOUCHED_FOR_A_DAY = `
for built in incremental/* build/unblock-app/*; do
  [ -n "$(find "$built" -maxdepth 1 -mmin -1440 -print -quit)" ] || rm -rf "$built"
done`;

/** Deletes what this checkout's builds of the app left over a day ago, unless Cargo is building. */
const clearOldBuilds = () => {
  const debug = path.join(ROOT, ".scratch/target/app/debug");
  if (MAC || !fs.existsSync(debug)) return;
  spawnSync("flock", ["--nonblock", ".cargo-lock", "bash", "-c", DELETE_UNTOUCHED_FOR_A_DAY], {
    cwd: debug,
  });
};

/** Cargo's builds of what the desktop app depends on, which take minutes to make again. */
const shareCargoBuilds = (copy: string) => {
  const builds = ".scratch/target/app/debug/build";
  const from = path.join(ROOT, builds);
  if (fs.existsSync(path.join(copy, builds)) || !fs.existsSync(from)) return;
  fs.mkdirSync(path.join(copy, builds), { recursive: true });
  const dependencies = fs.readdirSync(from).filter((name) => name !== "unblock-app");
  const clone = MAC ? ["-Rpc"] : ["-a", "--reflink=auto"];
  execFileSync("cp", [...clone, ...dependencies, path.join(copy, builds)], { cwd: from });
};

/** HEAD with only `changed` on top. It is kept between runs, so installs and results are too. */
const cleanCopy = (copy: string, changed: ReadonlyArray<string>) => {
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-C", copy, ...args], { stdio: ["ignore", "ignore", "inherit"] });
  if (!fs.existsSync(path.join(copy, ".git"))) {
    fs.rmSync(copy, { recursive: true, force: true });
    execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", ROOT, copy]);
  }
  git("fetch", "--quiet", ROOT, "HEAD");
  git("reset", "--quiet", "--hard", "FETCH_HEAD");
  git("clean", "-fdq");
  for (const file of changed) {
    fs.rmSync(path.join(copy, file), { force: true });
    if (!fs.existsSync(path.join(ROOT, file))) continue;
    fs.cpSync(path.join(ROOT, file), path.join(copy, file), { verbatimSymlinks: true });
  }
  execFileSync("vp", ["i", "--frozen-lockfile"], {
    cwd: copy,
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (touches(changed, DESKTOP_FILES)) shareCargoBuilds(copy);
};

const main = async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      plan: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return say(USAGE);
  const base = execFileSync("git", ["-C", ROOT, "merge-base", "origin/main", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const paths = positionals.map((file) => path.relative(ROOT, path.resolve(file)));
  for (const file of paths) {
    if (changedSince(ROOT, base, [file]).length > 0) continue;
    throw new CheckError(`${file} doesn't differ from origin/main.`);
  }
  const changed = changedSince(ROOT, base, paths);
  if (changed.length === 0) return say("Nothing differs from origin/main.");
  const files = `${changed.length} changed ${changed.length === 1 ? "file" : "files"}`;

  const claimed = paths.length > 0 && !values.plan ? claim() : undefined;
  const root = claimed?.copy ?? ROOT;
  if (claimed) {
    say(`Checking ${files} alone, in ${path.relative(ROOT, root)}.`);
    cleanCopy(root, changed);
  } else {
    say(`Checking ${files}, everyone's in this checkout. Name yours to check them alone.`);
  }

  const { first, lanes } = stepsFor(root, base, changed);
  if (values.plan)
    return say(
      [first, ...lanes]
        .flat()
        .map(({ name }) => `- ${name}`)
        .join("\n"),
    );
  const env = { ...process.env, PORT_REFS: path.join(ROOT, "refs/src") };
  const early = await Promise.all(first.map((step) => run(step, root, env)));
  const passed =
    early.every(Boolean) &&
    (await Promise.all(lanes.map((steps) => inOrder(steps, root, env)))).every(Boolean);
  if (claimed) {
    claimed.lock.close();
    clearIdleCopies();
    clearOldBuilds();
  }
  if (!passed) process.exitCode = 1;
  else if (touches(changed, DESKTOP_FILES)) {
    say("No window was opened. vp run verify:desktop <journey> drives the part you changed.");
  }
};

try {
  await main();
} catch (error) {
  if (!(error instanceof CheckError)) throw error;
  console.error(error.message);
  process.exitCode = 64;
}
