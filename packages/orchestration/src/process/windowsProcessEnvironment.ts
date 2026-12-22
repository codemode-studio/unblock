// Stand-in for T3 Code's apps/server/src/process/windowsProcessEnvironment.ts at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// No native dependency: reading another process's environment is a Windows call through ffi-rs, so none is read.

import * as Context from "effect/Context";

export interface WindowsProcessEnvironment {
  readonly parentPid: number;
  readonly value: string | null;
  readonly commandLine: string;
}

interface Binding {
  readonly read: (
    pids: ReadonlyArray<number>,
    variable: string,
  ) => ReadonlyMap<number, WindowsProcessEnvironment> | null;
}

export const NativeBinding = Context.Reference<Binding | null>(
  "un/process/windowsProcessEnvironment/NativeBinding",
  { defaultValue: () => null },
);

export const readNativeWindowsProcessEnvironments = (
  loaded: Binding,
  pids: ReadonlyArray<number>,
  variable: string,
) => loaded.read(pids, variable);
