// Stand-in for T3 Code's apps/server/src/process/SpawnWorker.ts at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Spawns on the calling thread with Node's own child_process; there is no worker pool and no tree kill on Windows.

import * as NodeChildProcess from "node:child_process";
import type * as NodeEvents from "node:events";

type PipedChild = Omit<
  NodeChildProcess.ChildProcessWithoutNullStreams,
  keyof NodeEvents.EventEmitter
> &
  NodeEvents.EventEmitter & { readonly killsTree?: true };

export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
): PipedChild => NodeChildProcess.spawn(command, args, { ...options, stdio: "pipe" });
