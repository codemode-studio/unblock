import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Worker } from "node:worker_threads";

import { ExtensionId, ExtensionSource } from "@unblock/contracts/extension";
import type * as Kernel from "@unblock/kernel";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Bundled from "./bundled.ts";

export const STALL_LIMIT_ENV = "UNBLOCK_STALL_LIMIT";
export const DEFAULT_STALL_LIMIT_SECONDS = 30;

const MISSED_POLLS = 6;
const INSPECTOR_DEADLINE_MS = 1_500;
const TERMINATE_LIMIT = "1 second";
const SAB_BYTES = 4_096;
const PAYLOAD_OFFSET = 16;
const MAX_PAYLOAD = SAB_BYTES - PAYLOAD_OFFSET;

export const StallReport = Schema.Struct({
  extension: Schema.optional(ExtensionId),
  source: Schema.optional(ExtensionSource),
  stage: Schema.optional(Schema.String),
  seconds: Schema.Number,
  at: Schema.String,
});
export type StallReport = typeof StallReport.Type;

const decodeStallReport = Schema.decodeUnknownOption(Schema.fromJsonString(StallReport));

/** Seconds before a frozen main thread is stopped; 0 disables the watchdog. */
export const stallLimitSeconds = (raw = process.env[STALL_LIMIT_ENV]): number => {
  if (raw === undefined || raw.trim() === "") return DEFAULT_STALL_LIMIT_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_STALL_LIMIT_SECONDS;
  return parsed;
};

/** The previous kernel's stall report, if one was left behind. */
export const readStallReport = (file: string): StallReport | undefined => {
  try {
    return Option.getOrUndefined(decodeStallReport(NodeFS.readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
};

export const removeStallReport = (file: string) => NodeFS.rmSync(file, { force: true });

const stagePhrase = (stage: string | undefined): string => {
  if (stage === "import") return " while importing";
  if (stage === "activate") return " while activating";
  if (stage === "unload") return " while unloading";
  return "";
};

export const stallDisableReason = (report: StallReport): string =>
  `Turned off because it blocked the kernel for ${report.seconds} seconds${stagePhrase(report.stage)}. Fix it, then turn it on again.`;

interface WorkerData {
  readonly sab: SharedArrayBuffer;
  readonly limitSeconds: number;
  readonly pollMs: number;
  readonly missedPolls: number;
  readonly inspectorDeadlineMs: number;
  readonly reportFile: string;
  readonly logFile: string | undefined;
  readonly spaceExtensionsDir: string;
  readonly builtinExtensionsDir: string;
  readonly bundleDir: string | undefined;
}

const watchdogInWorker = () => {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const inspector = process.getBuiltinModule("node:inspector");
  const { workerData } = process.getBuiltinModule("node:worker_threads");

  const data: WorkerData = workerData;
  const ctrl = new Int32Array(data.sab, 0, 4);
  const payloadBytes = new Uint8Array(data.sab, 16);
  const decoder = new TextDecoder();
  const extensionIdPattern = /^[a-z][a-z0-9-]*$/;

  type StageEntry = { readonly stage: string; readonly id: string };
  type Blame = {
    readonly extension: string;
    readonly source: "space" | "builtin";
    readonly stage?: string;
  };

  const readStages = (): ReadonlyArray<StageEntry> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const s1 = Atomics.load(ctrl, 1);
      if ((s1 & 1) === 1) continue;
      const len = Atomics.load(ctrl, 2);
      const copy = new Uint8Array(len);
      copy.set(payloadBytes.subarray(0, len));
      const s2 = Atomics.load(ctrl, 1);
      if (s1 === s2) {
        if (len === 0) return [];
        try {
          const parsed: unknown = JSON.parse(decoder.decode(copy));
          if (!Array.isArray(parsed)) return [];
          const out: Array<StageEntry> = [];
          for (const item of parsed) {
            if (
              typeof item === "object" &&
              item !== null &&
              "stage" in item &&
              typeof item.stage === "string" &&
              "id" in item &&
              typeof item.id === "string"
            ) {
              out.push({ stage: item.stage, id: item.id });
            }
          }
          return out;
        } catch {
          return [];
        }
      }
    }
    return [];
  };

  const sourceOf = (id: string): "space" | "builtin" | undefined => {
    if (fs.existsSync(path.join(data.spaceExtensionsDir, id))) return "space";
    if (fs.existsSync(path.join(data.builtinExtensionsDir, id))) return "builtin";
    return undefined;
  };

  const bundles = new Map<string, ReadonlyArray<string>>();
  /** The file a line of the bundle came from, which the bundler names above its code. */
  const sourceAt = (file: string, line: number) => {
    if (path.dirname(file) !== data.bundleDir) return file;
    try {
      const lines = bundles.get(file) ?? fs.readFileSync(file, "utf8").split("\n");
      bundles.set(file, lines);
      const named = lines
        .slice(0, line)
        .findLast((each) => /^\/\/ \S+\/\S+\.[cm]?[jt]s$/.test(each));
      if (named === undefined) return file;
      return path.join(path.dirname(data.builtinExtensionsDir), named.slice(3));
    } catch {
      return file;
    }
  };

  const blameFromUrl = (
    urlStr: string,
    line: number,
  ): { readonly extension: string; readonly source: "space" | "builtin" } | undefined => {
    if (!urlStr) return undefined;
    let filePath = urlStr;
    if (filePath.startsWith("file://")) {
      try {
        filePath = decodeURIComponent(new URL(filePath).pathname);
      } catch {
        return undefined;
      }
    }
    filePath = sourceAt(filePath, line);
    const sources: ReadonlyArray<readonly ["space" | "builtin", string]> = [
      ["space", data.spaceExtensionsDir],
      ["builtin", data.builtinExtensionsDir],
    ];
    for (const [source, dir] of sources) {
      if (!dir) continue;
      const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      if (!filePath.startsWith(prefix)) continue;
      const id = filePath.slice(prefix.length).split(path.sep)[0];
      if (id !== undefined && extensionIdPattern.test(id)) return { extension: id, source };
    }
    return undefined;
  };

  const writeReportAtomically = (report: Record<string, unknown>) => {
    try {
      fs.mkdirSync(path.dirname(data.reportFile), { recursive: true, mode: 0o700 });
      const tmp = `${data.reportFile}.${process.pid}.tmp`;
      const fd = fs.openSync(tmp, "w", 0o600);
      try {
        fs.writeSync(fd, `${JSON.stringify(report)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, data.reportFile);
    } catch {}
  };

  const writeErrorLog = (at: string, blame: Blame | undefined) => {
    const who =
      blame === undefined
        ? "an unknown source"
        : blame.stage === undefined
          ? `${blame.source} extension ${blame.extension}`
          : `${blame.source} extension ${blame.extension} (${blame.stage})`;
    const message = `The kernel stopped answering for ${data.limitSeconds} seconds (${who}); stopping pid ${process.pid}.`;
    const fields = [
      `timestamp=${at}`,
      "level=ERROR",
      `message=${JSON.stringify(message)}`,
      ...(blame === undefined ? [] : [`extension=${blame.extension}`, `source=${blame.source}`]),
      ...(blame?.stage === undefined ? [] : [`stage=${blame.stage}`]),
    ];
    const line = `${fields.join(" ")}\n`;
    try {
      if (data.logFile !== undefined && data.logFile !== "") {
        const fd = fs.openSync(data.logFile, "a", 0o600);
        try {
          fs.writeSync(fd, line);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      } else {
        fs.writeSync(2, line);
      }
    } catch {}
  };

  const finishAndKill = (blame: Blame | undefined) => {
    const at = new Date().toISOString();
    const report: Record<string, unknown> = {
      ...(blame === undefined ? {} : { extension: blame.extension, source: blame.source }),
      ...(blame?.stage === undefined ? {} : { stage: blame.stage }),
      seconds: data.limitSeconds,
      at,
    };
    writeReportAtomically(report);
    writeErrorLog(at, blame);
    // `process.abort()` throws ERR_WORKER_UNSUPPORTED_OPERATION in workers and `SIGTERM` queues on the frozen loop.
    process.kill(process.pid, "SIGKILL");
  };

  const soleStage = (stages: ReadonlyArray<StageEntry>): Blame | undefined => {
    const entry = stages[stages.length - 1];
    if (entry === undefined || stages.some(({ id }) => id !== entry.id)) return undefined;
    if (!extensionIdPattern.test(entry.id)) return undefined;
    const source = sourceOf(entry.id);
    return source === undefined ? undefined : { extension: entry.id, source, stage: entry.stage };
  };

  const inspectAndKill = (stages: ReadonlyArray<StageEntry>) => {
    const scripts = new Map<string, string>();
    let done = false;
    let session: InstanceType<typeof inspector.Session> | undefined;
    const settle = (blame: Blame | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      try {
        session?.disconnect();
      } catch {}
      finishAndKill(blame ?? soleStage(stages));
    };
    const deadline = setTimeout(() => settle(undefined), data.inspectorDeadlineMs);
    try {
      session = new inspector.Session();
      session.on("Debugger.scriptParsed", (event) => {
        if (event.params.scriptId) scripts.set(event.params.scriptId, event.params.url);
      });
      session.connectToMainThread();
      session.post("Debugger.enable", (enableError) => {
        if (enableError !== null) return settle(undefined);
        session?.once("Debugger.paused", (paused) => {
          const onStack = paused.params.callFrames.flatMap((frame) => {
            const { scriptId, lineNumber } = frame.location;
            const found = blameFromUrl(frame.url || scripts.get(scriptId) || "", lineNumber);
            return found === undefined ? [] : [found];
          });
          const found = onStack.find(({ source }) => source === "space") ?? onStack[0];
          const stage = stages.find((entry) => entry.id === found?.extension)?.stage;
          settle(found === undefined || stage === undefined ? found : { ...found, stage });
        });
        session?.post("Debugger.pause", (pauseError) => {
          if (pauseError !== null) settle(undefined);
        });
      });
    } catch {
      settle(undefined);
    }
  };

  let lastBeat = Atomics.load(ctrl, 0);
  let missed = 0;
  let triggered = false;

  setInterval(() => {
    if (triggered) return;
    const beat = Atomics.load(ctrl, 0);
    if (beat !== lastBeat) {
      lastBeat = beat;
      missed = 0;
      return;
    }
    missed += 1;
    if (missed <= data.missedPolls) return;
    triggered = true;
    inspectAndKill(readStages());
  }, data.pollMs);
};

/** Run from its text, the worker loads no module of ours, so never Node's TypeScript stripper, which doubles a worker's memory. */
const workerSource = `(${String(watchdogInWorker)})();`;

const realPathOf = (target: string): string => {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    const parent = NodePath.dirname(target);
    return parent === target
      ? target
      : NodePath.join(realPathOf(parent), NodePath.basename(target));
  }
};

export interface WatchdogHandle {
  readonly stage: (stage: Kernel.ExtensionHost.ExtensionStage, id: ExtensionId) => () => void;
}

/**
 * Starts the kernel stall watchdog on a worker thread and returns its cold-path
 * stage marker, or `undefined` when `UNBLOCK_STALL_LIMIT=0`.
 */
export const start = (options: {
  readonly reportFile: string;
  readonly logFile: string | undefined;
  readonly spaceExtensionsDir: string;
  readonly builtinExtensionsDir: string;
  readonly limitSeconds?: number;
}) =>
  Effect.suspend(() => {
    const limitSeconds = options.limitSeconds ?? stallLimitSeconds();
    if (limitSeconds === 0) return Effect.succeed<WatchdogHandle | undefined>(undefined);

    const pollMs = Math.max(50, Math.ceil((limitSeconds * 1_000) / MISSED_POLLS));
    const beatMs = Math.max(25, Math.floor(pollMs / 2));

    return Effect.acquireRelease(
      Effect.sync(() => {
        const sab = new SharedArrayBuffer(SAB_BYTES);
        const ctrl = new Int32Array(sab, 0, 4);
        const payload = new Uint8Array(sab, PAYLOAD_OFFSET);
        const encoder = new TextEncoder();
        const inFlight: Array<{
          readonly stage: Kernel.ExtensionHost.ExtensionStage;
          readonly id: ExtensionId;
        }> = [];

        const publishStages = () => {
          const encoded = encoder.encode(JSON.stringify(inFlight));
          const len = Math.min(encoded.byteLength, MAX_PAYLOAD);
          Atomics.add(ctrl, 1, 1);
          payload.set(encoded.subarray(0, len), 0);
          Atomics.store(ctrl, 2, len);
          Atomics.add(ctrl, 1, 1);
        };

        const heartbeat = setInterval(() => {
          Atomics.add(ctrl, 0, 1);
        }, beatMs);
        heartbeat.unref();

        const workerData: WorkerData = {
          sab,
          limitSeconds,
          pollMs,
          missedPolls: MISSED_POLLS,
          inspectorDeadlineMs: INSPECTOR_DEADLINE_MS,
          reportFile: options.reportFile,
          logFile: options.logFile,
          spaceExtensionsDir: realPathOf(options.spaceExtensionsDir),
          builtinExtensionsDir: realPathOf(options.builtinExtensionsDir),
          bundleDir: Bundled.folder,
        };
        const worker = new Worker(workerSource, { eval: true, workerData });
        worker.unref();

        const handle: WatchdogHandle = {
          stage: (stage, id) => {
            const entry = { stage, id };
            inFlight.push(entry);
            publishStages();
            let left = false;
            return () => {
              if (left) return;
              left = true;
              const index = inFlight.lastIndexOf(entry);
              if (index !== -1) inFlight.splice(index, 1);
              publishStages();
            };
          },
        };
        return { heartbeat, worker, handle };
      }),
      ({ heartbeat, worker }) =>
        Effect.sync(() => clearInterval(heartbeat)).pipe(
          Effect.andThen(
            Effect.promise(() => worker.terminate()).pipe(Effect.timeoutOption(TERMINATE_LIMIT)),
          ),
        ),
    ).pipe(Effect.map(({ handle }) => handle));
  });
