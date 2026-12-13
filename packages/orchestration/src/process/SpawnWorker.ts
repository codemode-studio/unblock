// Stand-in for T3 Code's apps/server/src/process/SpawnWorker.ts at commit fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// Spawns on the calling thread with Node's own child_process; there is no worker pool and no tree kill on Windows.

import * as NodeChildProcess from "node:child_process";

export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
) => NodeChildProcess.spawn(command, args, { ...options, stdio: "pipe" });
