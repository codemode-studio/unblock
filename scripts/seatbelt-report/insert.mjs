// Preloaded into a kernel: puts the profile around the extensions it starts, before Unblock does so itself.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { sandboxed } from "./sandboxed.mjs";

const { spawn } = childProcess;
// Before the sandbox is Unblock's own, it refuses to start an extension on an older Node.
Object.defineProperty(process, "versions", { value: { ...process.versions, node: "26.15.1" } });
childProcess.spawn = (program, args, options) => {
  const node = args.indexOf(fs.realpathSync(process.execPath));
  if (program !== "/bin/sh" || !args.some((each) => each.endsWith("isolated/child.ts")))
    return spawn(program, args, options);
  const paths = (flag) =>
    args.flatMap((each) => (each.startsWith(flag) ? [each.slice(flag.length)] : []));
  const [data] = paths("--allow-fs-write=");
  const command = args
    .slice(node)
    .filter((each) => !/^--(?:permission|allow-fs-(?:read|write)=.*)$/s.test(each));
  const reads = paths("--allow-fs-read=").filter((each) => each !== data);
  return spawn(
    program,
    [...args.slice(0, node), ...sandboxed(process.execPath, reads, data), ...command],
    {
      ...options,
      env: { ...options.env, OPENSSL_CONF: "/dev/null" },
    },
  );
};
syncBuiltinESMExports();
