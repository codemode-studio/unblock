// Stand-in for T3 Code's apps/server/src/process/SpawnWorker.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Spawns on the calling thread with Node's own child_process; there is no worker pool and no tree kill on Windows.

import * as NodeChildProcess from "node:child_process";

export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
) => NodeChildProcess.spawn(command, args, { ...options, stdio: "pipe" });
