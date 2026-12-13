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

/** The arguments of the last Claude Code session a kernel started, or undefined when none did. */
export const lastSessionArguments = () => {
  const file = NodePath.join(folder, "session-args");
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
};

/** The prompt the last `claude -p` read on its standard input. */
export const lastPrompt = () => printed("prompt");

/** What every later `claude -p` prints as its structured output, or the default title again with undefined. */
export const replyFromClaude = (output: unknown) => {
  const file = NodePath.join(folder, "print-reply");
  if (output === undefined) NodeFS.rmSync(file, { force: true });
  else NodeFS.writeFileSync(file, JSON.stringify({ structured_output: output }));
};

/** Makes every later `claude -p` fail with `message` on its standard error, or answer again with undefined. */
export const failClaudePrints = (message: string | undefined) => {
  const file = NodePath.join(folder, "print-fail");
  if (message === undefined) NodeFS.rmSync(file, { force: true });
  else NodeFS.writeFileSync(file, `${message}\n`);
};

const unhold = (fifo: string) => {
  const unheld = NodeFS.openSync(fifo, "r+");
  NodeFS.writeSync(unheld, "go\n");
  NodeFS.closeSync(unheld);
  NodeFS.rmSync(fifo, { force: true });
};

/**
 * Holds the next `claude -p` once it has read its prompt, as a model that never answers does, and
 * with `child` has it start a program of its own that waits too. `pid` is the held program's once
 * it starts, and `ended` settles once it and every program it started have exited, which close
 * the pipe they hold open.
 */
export const holdClaudePrint = ({ child = false } = {}) => {
  const started = NodePath.join(folder, "print-started");
  const hold = NodePath.join(folder, "print-hold");
  const childHold = NodePath.join(folder, "print-child-hold");
  NodeChildProcess.execFileSync("mkfifo", [started, hold, ...(child ? [childHold] : [])]);
  let text = "";
  const stream = NodeFS.createReadStream(started, { encoding: "utf8" });
  const pid = new Promise<number>((resolve) =>
    stream.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(Number(text.trim().split("\n")[0]));
    }),
  );
  const ended = new Promise<void>((resolve) => stream.on("close", () => resolve()));
  const release = () => {
    unhold(hold);
    if (child) unhold(childHold);
    NodeFS.closeSync(NodeFS.openSync(started, "r+"));
    NodeFS.rmSync(started, { force: true });
  };
  return { pid, ended, release };
};
