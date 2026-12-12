// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/windowsSystem.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

// Effect-free so the standalone service launcher can use it.

/** Windows system tools are run by absolute path, independent of PATH and the working directory. */
export const windowsSystem32Path = (env: NodeJS.ProcessEnv, executable: string) =>
  `${env.SystemRoot || env.SYSTEMROOT || env.windir || String.raw`C:\Windows`}\\System32\\${executable}`;

export const windowsPowerShellPath = (env: NodeJS.ProcessEnv) =>
  windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\powershell.exe`);
