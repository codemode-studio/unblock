import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { fileLogger, LOG_CAP_BYTES } from "../src/log-file.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const logFile = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "log-file-"));
  folders.push(folder);
  return NodePath.join(folder, "kernel.log");
};

const logLines = (file: string, count: number) =>
  Effect.runPromise(
    Effect.forEach(
      Array.from({ length: count }, (_, n) => n),
      (n) => Effect.logInfo(`Line ${String(n).padStart(6, "0")} ${"x".repeat(60)}`),
      { discard: true },
    ).pipe(Effect.provide(Logger.layer([fileLogger(file)]))),
  );

const numbersIn = (file: string) =>
  NodeFS.existsSync(file)
    ? [...NodeFS.readFileSync(file, "utf8").matchAll(/message="Line (\d+)/g)].map((match) =>
        Number(match[1]),
      )
    : [];

describe("the kernel's log file", () => {
  it("has every line on disk, once and in order, when the logger closes", async () => {
    const file = logFile();
    await logLines(file, 5_000);
    expect(numbersIn(file)).toEqual(Array.from({ length: 5_000 }, (_, n) => n));
  });

  it("moves to .1 past its cap and empties in place, so a process appending to it follows", async () => {
    const file = logFile();
    const stderr = NodeFS.openSync(file, "a");
    const count = Math.ceil((LOG_CAP_BYTES * 1.5) / 120);
    await logLines(file, count);
    NodeFS.writeSync(stderr, "Written by another process\n");
    NodeFS.closeSync(stderr);

    const rotated = numbersIn(`${file}.1`);
    const current = numbersIn(file);
    expect({
      currentUnderCap: NodeFS.statSync(file).size < LOG_CAP_BYTES,
      rotatedUnderCap: NodeFS.statSync(`${file}.1`).size <= LOG_CAP_BYTES + 64 * 1024,
      contiguous: [...rotated, ...current].every(
        (number, index, all) => index === 0 || number === all[index - 1]! + 1,
      ),
      last: current.at(-1),
      appendedLast: NodeFS.readFileSync(file, "utf8").endsWith("Written by another process\n"),
    }).toEqual({
      currentUnderCap: true,
      rotatedUnderCap: true,
      contiguous: true,
      last: count - 1,
      appendedLast: true,
    });
  });
});
