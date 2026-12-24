import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const APP = NodeFS.realpathSync(NodeURL.fileURLToPath(new URL("../../../..", import.meta.url)));
const CHILD = NodePath.join(APP, "apps/cli/src/isolated/child.ts");
/** Unblock's own code, which an extension imports. */
const CODE = ["apps/cli", "extensions", "node_modules", "packages", "package.json"].map((name) =>
  NodePath.join(APP, name),
);
const LIBRARIES = ["/usr/lib", "/usr/lib64", "/lib", "/lib64"];

/**
 * The first Node whose permission model holds on its own. Before 25 it leaves
 * the network open, 25.0 still connects to the kernel's socket, and until this
 * release `node:sqlite` writes any file.
 */
const NODE_ALONE = [26, 15, 1] as const;

const holdsAlone = () => {
  const version = process.versions.node.split(".").map(Number);
  for (const [index, wanted] of NODE_ALONE.entries()) {
    const part = version[index] ?? 0;
    if (part !== wanted) return part > wanted;
  }
  return true;
};

const bubblewrap = () =>
  (process.env.PATH ?? "")
    .split(NodePath.delimiter)
    .filter(NodePath.isAbsolute)
    .map((folder) => NodePath.join(folder, "bwrap"))
    .find((file) => NodeFS.existsSync(file));

/** Why this machine cannot isolate an extension, or undefined when it can. */
export const unavailable = () => {
  if (holdsAlone() || bubblewrap() !== undefined) return undefined;
  const node = `Node ${NODE_ALONE.join(".")} or later`;
  return `An extension added from Git runs in a sandbox, which needs ${
    process.platform === "linux" ? `bubblewrap or ${node}` : node
  }. This is Node ${process.versions.node}.`;
};

const inBubblewrap = (
  bwrap: string,
  node: string,
  folders: { readonly files: string; readonly data: string },
  env: Readonly<Record<string, string>>,
) => [
  bwrap,
  "--unshare-all",
  "--die-with-parent",
  "--new-session",
  "--clearenv",
  ...Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
  ...LIBRARIES.flatMap((folder) => {
    const info = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
    if (info === undefined) return [];
    return info.isSymbolicLink()
      ? ["--symlink", NodeFS.readlinkSync(folder), folder]
      : ["--ro-bind", folder, folder];
  }),
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  ...[node, ...CODE, folders.files].flatMap((path) => ["--ro-bind", path, path]),
  "--bind",
  folders.data,
  folders.data,
  "--remount-ro",
  "/",
  "--chdir",
  folders.files,
  "--",
];

/** Kills what it runs once the pipe the kernel holds on descriptor 3 closes without a word. */
const WITH_KERNEL = `(read -r _ <&3 || kill -9 $$) </dev/null >/dev/null 2>&1 & exec "$@" 3<&-`;

/**
 * Starts the process an isolated extension runs in. It reads `files` and
 * Unblock's own code, writes `data`, and has nothing else but its stdio.
 */
export const start = (folders: { readonly files: string; readonly data: string }) => {
  const node = NodeFS.realpathSync(process.execPath);
  const env = { TZ: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const bwrap = bubblewrap();
  const command = [
    node,
    "--permission",
    ...[...CODE, folders.files, folders.data].map((path) => `--allow-fs-read=${path}`),
    `--allow-fs-write=${folders.data}`,
    "--max-old-space-size=512",
    "--no-warnings",
    CHILD,
  ];
  const [program = "", ...args] =
    bwrap === undefined
      ? ["/bin/sh", "-c", WITH_KERNEL, "sh", ...command]
      : [...inBubblewrap(bwrap, node, folders, env), ...command];
  const child = NodeChildProcess.spawn(program, args, {
    cwd: folders.files,
    detached: true,
    env,
    stdio: ["pipe", "pipe", "pipe", ...(bwrap === undefined ? (["pipe"] as const) : [])],
  });
  const alive = child.stdio[3];
  alive?.on("error", () => {});
  child.stdin?.on("error", () => {});
  const ended = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(`It could not start: ${error.message}`));
    child.once("exit", () => {
      if (alive !== null && alive !== undefined && "end" in alive) alive.end("\n");
    });
    child.once("close", (code, signal) =>
      resolve(signal === null ? `It exited with code ${code}.` : `It was ended by ${signal}.`),
    );
  });
  return {
    child,
    ended,
    kill: () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    },
  };
};
