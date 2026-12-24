// Preloaded into a test's kernel, so that extensions added from Git start with one lock fewer:
// without what Node refuses, or without the system's sandbox.
import NodeChildProcess from "node:child_process";
import NodeFS from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { spawn } = NodeChildProcess;
const { existsSync } = NodeFS;

if (process.env.UNBLOCK_TEST_WITHOUT === "node") {
  NodeChildProcess.spawn = (program, args, options) =>
    spawn(
      program,
      args.some((each) => each.endsWith("isolated/child.ts"))
        ? args.filter((each) => !/^--(?:permission|allow-fs-(?:read|write)=.*)$/s.test(each))
        : args,
      options,
    );
} else {
  NodeFS.existsSync = (path) => !/\/(?:bwrap|sandbox-exec)$/.test(path) && existsSync(path);
}
syncBuiltinESMExports();
