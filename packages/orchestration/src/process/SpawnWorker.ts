// Stand-in for T3 Code's apps/server/src/process/SpawnWorker.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Spawns on the calling thread with Node's own child_process; there is no worker pool and no tree kill on Windows.

import * as NodeChildProcess from "node:child_process";

export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
) => NodeChildProcess.spawn(command, args, { ...options, stdio: "pipe" });
