import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

export interface Foreground {
  readonly group: number;
  readonly name: string | null;
}

type Found = ReadonlyMap<number, Foreground>;

const parse = (listing: string, shells: ReadonlyArray<number>): Found => {
  const rows = [...listing.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/gm)].map(
    ([, pid, group, foreground, command = ""]) => ({
      pid: Number(pid),
      group: Number(group),
      foreground: Number(foreground),
      name: NodePath.basename(command),
    }),
  );
  return new Map(
    shells.flatMap((shell): Array<[number, Foreground]> => {
      const group = rows.find(({ pid }) => pid === shell)?.foreground;
      if (!group) return [];
      const members = rows.filter((row) => row.group === group);
      const shown = members.find(({ pid }) => pid === group) ?? members[0];
      return [[shell, { group, name: shown?.name ?? null }]];
    }),
  );
};

const fromPs = (shells: ReadonlyArray<number>) =>
  Effect.callback<Found>((resume) => {
    const child = NodeChildProcess.execFile(
      "/bin/ps",
      ["-axo", "pid=,pgid=,tpgid=,comm="],
      { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resume(Effect.succeed(error ? new Map() : parse(stdout, shells))),
    );
    return Effect.sync(() => child.kill());
  });

const procFile = (pid: number, file: string) =>
  NodeFSP.readFile(`/proc/${pid}/${file}`, "utf8").catch(() => undefined);

const fromProc = async (shell: number): Promise<Array<[number, Foreground]>> => {
  const stat = await procFile(shell, "stat");
  const group = Number(stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[5]);
  if (!(group > 0)) return [];
  const name = await procFile(group, "comm");
  return [[shell, { group, name: name?.trimEnd() ?? null }]];
};

/** The process group that holds each shell's terminal, by the shell's PID. Leaves out a shell it cannot tell. */
export const read = (shells: ReadonlyArray<number>): Effect.Effect<Found> => {
  if (shells.length === 0) return Effect.succeed(new Map());
  if (process.platform === "darwin") return fromPs(shells);
  return Effect.promise(async () => new Map((await Promise.all(shells.map(fromProc))).flat()));
};
