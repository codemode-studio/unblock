// Preloaded into a test's kernel, so that extensions added from Git start without what Node refuses,
// without the system's sandbox, or with rules macOS refuses.
import NodeChildProcess from "node:child_process";
import NodeFS from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import { TIGHTER } from "./tighter-rules.ts";

const { spawn } = NodeChildProcess;
const { existsSync } = NodeFS;

const changing = (change) => {
  NodeChildProcess.spawn = (program, args, options) =>
    spawn(
      program,
      args.some((each) => each.endsWith("isolated/child.ts")) ? args.flatMap(change) : args,
      options,
    );
};

switch (process.env.UNBLOCK_TEST_WITHOUT) {
  case "node":
    changing((each) => {
      if (each.startsWith("(version 1)")) return [each + TIGHTER];
      return /^--(?:permission|allow-fs-(?:read|write)=.*)$/s.test(each) ? [] : [each];
    });
    break;
  case "valid rules":
    changing((each) =>
      each.startsWith("(version 1)") ? ["(version 1) (allow nonsense)"] : [each],
    );
    break;
  case "system":
    NodeFS.existsSync = (path) => !/\/(?:bwrap|sandbox-exec)$/.test(path) && existsSync(path);
    break;
}
syncBuiltinESMExports();
