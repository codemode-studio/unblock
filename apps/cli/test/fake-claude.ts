import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterAll } from "vite-plus/test";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const PROGRAM = NodeURL.fileURLToPath(new URL("./fixtures/fake-claude", import.meta.url));

NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "fake-claude-"));
const broken = NodePath.join(folder, "broken");
const held = NodePath.join(folder, "held");

process.env.PATH = `${PROGRAM}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.FAKE_CLAUDE_STATE = folder;
process.env.CLAUDE_CONFIG_DIR = NodePath.join(folder, "home");

afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));

export const breakClaude = (isBroken: boolean) =>
  isBroken ? NodeFS.writeFileSync(broken, "") : NodeFS.rmSync(broken, { force: true });

/** Holds every claude call until it is released, as a program that is slow to answer does. */
export const holdClaude = () => {
  NodeChildProcess.execFileSync("mkfifo", [held]);
  return () => {
    const fifo = NodeFS.openSync(held, "r+");
    NodeFS.writeSync(fifo, "go\n");
    NodeFS.closeSync(fifo);
    NodeFS.rmSync(held);
  };
};

const printed = (name: string) =>
  NodeFS.readFileSync(NodePath.join(folder, `print-${name}`), "utf8");

/** What the last `claude -p` was given: its arguments, environment and folder. */
export const lastPrint = () => ({
  args: printed("args").split("\n").slice(0, -1),
  env: printed("env"),
  cwd: printed("cwd").trim(),
});

/** The environment of the last Claude Code session a kernel started, or undefined when none did. */
export const lastSessionEnvironment = () => {
  const file = NodePath.join(folder, "session-env");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
};
