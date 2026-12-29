// Stand-in for T3 Code's apps/server/src/process/providerProcesses.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Upstream's identifies processes through the ACP package's process tree controller, which is not ported; this reads /proc on Linux and ps elsewhere.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
type ProcessIdentity = typeof ProcessIdentity.Type;
/** A kernel in a container may run as PID 1. A child never does, so no signal reaches PID 1. */
const OwnerIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
const OwnershipRecord = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  hostname: Schema.String,
  stateDir: Schema.String,
  owner: OwnerIdentity,
  processes: Schema.Array(Schema.Struct({ ...ProcessIdentity.fields, pgid: Schema.Int })),
});
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(OwnershipRecord));

const readRecord = (recordPath: string) => {
  try {
    return decodeRecord(NodeFS.readFileSync(recordPath, "utf8"));
  } catch {
    return undefined;
  }
};

interface Observed extends ProcessIdentity {
  readonly ppid: number;
  readonly pgid: number;
}

const bootId = (() => {
  try {
    return NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return undefined;
  }
})();

/** A live process's identity: its start time tells a reused PID apart. A zombie has none. */
const identity = (pid: number): Observed | undefined => {
  try {
    if (bootId !== undefined) {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[19] === undefined) return undefined;
      return {
        pid,
        ppid: Number(fields[1]),
        pgid: Number(fields[2]),
        startTime: `${bootId}:${fields[19]}`,
      };
    }
    const row = NodeChildProcess.execFileSync(
      "ps",
      ["-o", "stat=,ppid=,pgid=,lstart=", "-p", `${pid}`],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
    ).trim();
    const [stat, ppid, pgid, ...started] = row.split(/\s+/);
    if (stat === undefined || stat.startsWith("Z") || started.length === 0) return undefined;
    return { pid, ppid: Number(ppid), pgid: Number(pgid), startTime: started.join(" ") };
  } catch {
    return undefined;
  }
};

const matches = (expected: typeof OwnerIdentity.Type) =>
  identity(expected.pid)?.startTime === expected.startTime;

export const ProviderProcesses = Context.Reference<{
  readonly register?: (pid: number) => () => void;
  readonly hasOtherLiveOwner: boolean;
}>("un/process/ProviderProcesses", { defaultValue: () => ({ hasOtherLiveOwner: false }) });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = NodePath.join(stateDir, "provider-processes");
  const hostname = NodeOS.hostname();
  const owner = identity(process.pid);
  if (owner === undefined) return yield* Effect.die(new Error("Cannot identify provider owner"));
  NodeFS.mkdirSync(directory, { recursive: true });

  const writeRecord = (processes: (typeof OwnershipRecord.Type)["processes"]) => {
    const instanceId = NodeCrypto.randomUUID();
    const recordPath = NodePath.join(directory, `${instanceId}.json`);
    const pendingPath = `${recordPath}.pending`;
    NodeFS.writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        instanceId,
        hostname,
        stateDir,
        owner: { pid: owner.pid, startTime: owner.startTime },
        processes,
      } satisfies typeof OwnershipRecord.Type),
    );
    NodeFS.renameSync(pendingPath, recordPath);
    return () => NodeFS.rmSync(recordPath, { force: true });
  };
  const forgetOwner = writeRecord([]);
  yield* Effect.addFinalizer(() => Effect.sync(forgetOwner));
  let hasOtherLiveOwner = false;

  for (const file of NodeFS.readdirSync(directory)) {
    if (!file.endsWith(".json")) continue;
    const recordPath = NodePath.join(directory, file);
    const record = readRecord(recordPath);
    if (record === undefined) continue;
    if (record.stateDir !== stateDir) continue;
    if (matches(record.owner)) {
      if (record.owner.pid !== process.pid) hasOtherLiveOwner = true;
      continue;
    }
    // A hostname can change under a live kernel, so it only limits cleanup: an owner in another
    // container looks dead from here.
    if (record.hostname !== hostname) continue;
    let survived = false;
    for (const survivor of record.processes) {
      if (survivor.pid === process.pid || !matches(survivor)) continue;
      try {
        process.kill(survivor.pgid === survivor.pid ? -survivor.pid : survivor.pid, "SIGKILL");
      } catch {}
      for (let attempt = 0; matches(survivor) && !survived; attempt++) {
        survived = attempt === 100;
        if (!survived) yield* Effect.sleep("10 millis");
      }
    }
    if (survived) {
      yield* Effect.logWarning("Could not stop a provider left by a previous kernel", { file });
      continue;
    }
    NodeFS.rmSync(recordPath, { force: true });
  }

  return {
    hasOtherLiveOwner,
    register: (pid: number) => {
      const provider = identity(pid);
      if (provider === undefined || provider.ppid !== process.pid) {
        throw new Error("Cannot identify spawned provider");
      }
      return writeRecord([{ pid, startTime: provider.startTime, pgid: provider.pgid }]);
    },
  };
});

export const layer = Layer.effect(ProviderProcesses, make);
