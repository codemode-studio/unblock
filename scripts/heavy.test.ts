import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

let folder: string;
let heavy: string;
let jobs: Array<ChildProcessWithoutNullStreams>;

const freeMemory = (mb: number) => {
  const file = path.join(folder, "free");
  fs.writeFileSync(`${file}.new`, `#!/bin/sh\necho "Mem: 0 0 0 0 0 ${mb}"\n`, { mode: 0o755 });
  fs.renameSync(`${file}.new`, file);
};

/** A job that says when it runs and runs until told to finish. */
const start = (kind: string, script = "echo running; read -r _") => {
  const child = spawn(heavy, [kind, "bash", "-c", script], {
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: folder,
      PATH: `${folder}${path.delimiter}${process.env.PATH ?? ""}`,
    },
    stdio: "pipe",
  });
  jobs.push(child);
  const exit = once(child, "exit");
  let printed = "";
  const hopes: Array<{ readonly text: string; readonly heard: () => void }> = [];
  const hear = (chunk: string) => {
    printed += chunk;
    for (const { text, heard } of hopes) if (printed.includes(text)) heard();
  };
  child.stdout.setEncoding("utf8").on("data", hear);
  child.stderr.setEncoding("utf8").on("data", hear);
  const says = (text: string) =>
    new Promise<void>((heard) => {
      hopes.push({ text, heard });
    });
  const running = says("running\n");
  const waiting = says("Waiting for");
  return {
    running,
    waits: async () => {
      await waiting;
      expect(printed).not.toContain("running\n");
    },
    finish: async () => {
      child.stdin.end("\n");
      const [code] = await exit;
      return code as number;
    },
  };
};

describe.skipIf(process.platform !== "linux")("the queue for heavy jobs", () => {
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-"));
    heavy = path.join(folder, "heavy");
    fs.copyFileSync(path.join(import.meta.dirname, "heavy"), heavy);
    jobs = [];
    freeMemory(64_000);
  });

  afterEach(() => {
    for (const job of jobs) {
      job.stdin.destroy();
      job.kill();
    }
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("runs two suites beside two Rust builds, and a third of either once one ends", async () => {
    const [suite, rust] = [start("suite"), start("rust")];
    const others = [start("suite"), start("rust")];
    await Promise.all([suite, rust, ...others].map(({ running }) => running));
    const [nextSuite, nextRust] = [start("suite"), start("rust")];
    await Promise.all([nextSuite.waits(), nextRust.waits()]);
    await rust.finish();
    await nextRust.running;
    await nextSuite.waits();
    await suite.finish();
    await nextSuite.running;
  });

  it("lets a job that runs alone go before the suites that came after it", async () => {
    const suite = start("suite");
    await suite.running;
    const alone = start("alone");
    await alone.waits();
    const later = start("suite");
    await later.waits();
    await suite.finish();
    await alone.running;
    await later.waits();
    await alone.finish();
    await later.running;
  });

  it("holds a second job back while memory is short, but never the only one", async () => {
    freeMemory(100);
    const first = start("suite");
    await first.running;
    const second = start("suite");
    await second.waits();
    freeMemory(64_000);
    await second.running;
  });

  it("frees its place when the command leaves a process behind, and exits as it did", async () => {
    const leaves = start(
      "rust",
      'sleep 60 >/dev/null 2>&1 & echo $! > "$XDG_RUNTIME_DIR/pid"; echo running; read -r _; exit 3',
    );
    await leaves.running;
    expect(await leaves.finish()).toBe(3);
    const next = start("rust");
    await next.running;
    process.kill(Number(fs.readFileSync(path.join(folder, "pid"), "utf8")));
  });

  it("runs a job that queues again at once, in the place it already has", async () => {
    const job = start("rust", `"${heavy}" rust echo running; read -r _`);
    await job.running;
    expect(await job.finish()).toBe(0);
  });

  it("still exits as the command did when the script is edited during the job", async () => {
    const job = start("suite", "echo running; read -r _; exit 3");
    await job.running;
    fs.writeFileSync(heavy, "exit 9\n".repeat(1_000));
    expect(await job.finish()).toBe(3);
  });
});
