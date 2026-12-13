/**
 * A shell that runs as itself inside a cached `vp run` task. On macOS, Vite+'s
 * file tracking cannot trace the system's protected programs, so below a cached
 * task it runs its own Oils for `/bin/sh` and `/bin/bash` and its own coreutils
 * for `env`, `cat` and the like; it leaves `/bin/dash` alone.
 */
export const SYSTEM_SHELL = process.platform === "darwin" ? "/bin/dash" : "/bin/sh";
