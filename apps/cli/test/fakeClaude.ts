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
