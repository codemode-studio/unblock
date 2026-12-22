// Stand-in for T3 Code's apps/server/src/process/windowsJob.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// No native dependency: job objects are a Windows call through ffi-rs, so no process is put in one.

export interface WindowsKillJob {
  readonly add: (pid: number) => boolean;
  readonly stop: () => void;
  readonly pids: () => ReadonlyArray<number>;
}

export function windowsKillJob(_pid: number): WindowsKillJob | undefined {
  return undefined;
}
