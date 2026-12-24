import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { inSeatbelt, type Reach, SANDBOX_EXEC } from "./seatbelt.ts";

const APP = NodeFS.realpathSync(NodeURL.fileURLToPath(new URL("../../../..", import.meta.url)));
const CHILD = NodePath.join(APP, "apps/cli/src/isolated/child.ts");
/** Unblock's own code, which an extension imports, and the libraries a download's Node came with. */
const CODE = ["apps/cli", "extensions", "node_modules", "packages", "package.json", "lib"]
  .map((name) => NodePath.join(APP, name))
  .filter((path) => NodeFS.existsSync(path));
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

/** What holds an isolated extension: the system's own sandbox, started by `program`, or Node alone. */
export type Hold = { readonly by: "system"; readonly program: string } | { readonly by: "node" };

/** What can hold an isolated extension here, or undefined when nothing does and it can't load. */
export const hold = (): Hold | undefined => {
  const program =
    process.platform === "darwin"
      ? [SANDBOX_EXEC].find((file) => NodeFS.existsSync(file))
      : bubblewrap();
  if (program !== undefined) return { by: "system", program };
  return holdsAlone() ? { by: "node" } : undefined;
};

/** Why this machine cannot isolate an extension, when nothing here can hold one. */
export const unavailable = () => {
  const sandbox = process.platform === "darwin" ? SANDBOX_EXEC : "bubblewrap";
  return `An extension added from Git runs in a sandbox, which needs ${sandbox} or Node ${NODE_ALONE.join(".")} or later. This is Node ${process.versions.node}.`;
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

/** The links beside `library` that lead to it, as `libuv.1.dylib` does to `libuv.1.0.0.dylib`. */
const linksTo = (library: string) => {
  const folder = NodePath.dirname(library);
  const beside = NodeFS.readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map(({ name }) => NodePath.join(folder, name))
    .filter((link) => NodeFS.existsSync(link) && NodeFS.realpathSync.native(link) === library);
  const [, prefix, formula] = /^(.*)\/Cellar\/([^/]+)\//.exec(library) ?? [];
  return prefix === undefined ? beside : [...beside, `${prefix}/opt/${formula}`];
};

let loaded: Pick<Reach, "libraries" | "links"> | undefined;
/** The libraries Node was built to load that macOS doesn't bring, as Homebrew's Node has. */
const nodeLibraries = () => {
  if (loaded !== undefined) return loaded;
  Object.assign(process.report, { excludeNetwork: true });
  const { sharedObjects } = process.report.getReport() as {
    readonly sharedObjects: ReadonlyArray<string>;
  };
  const real = NodeFS.realpathSync.native;
  const found = sharedObjects
    .filter((path) => !/^\/(?:usr\/lib|System)\//.test(path) && !path.endsWith(".node"))
    .filter((path) => NodeFS.existsSync(path))
    .map((path) => real(path));
  const libraries = [...new Set(found)].filter((path) => path !== real(process.execPath));
  loaded = { libraries, links: [...new Set(libraries.flatMap(linksTo))] };
  return loaded;
};

/** Node with nothing within its reach but `folders`, Unblock's code and the libraries it loads. */
const inMacOS = (node: string, folders: { readonly files: string; readonly data: string }) => {
  const real = NodeFS.realpathSync.native;
  return inSeatbelt({
    node: real(node),
    ...nodeLibraries(),
    reads: [...CODE, folders.files].map((path) => real(path)),
    data: real(folders.data),
  });
};

/** Kills what it runs once the pipe the kernel holds on descriptor 3 closes without a word. */
const WITH_KERNEL = `(read -r _ <&3 || kill -9 $$) </dev/null >/dev/null 2>&1 & exec "$@" 3<&-`;
const withKernel = (command: ReadonlyArray<string>) => [
  "/bin/sh",
  "-c",
  WITH_KERNEL,
  "sh",
  ...command,
];

/**
 * Starts the process an isolated extension runs in. It reads `files` and
 * Unblock's own code, writes `data`, and has nothing else but its stdio.
 */
export const start = (held: Hold, folders: { readonly files: string; readonly data: string }) => {
  const node = NodeFS.realpathSync(process.execPath);
  const env = {
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // Node doesn't start when it can't read the OpenSSL settings it was built to look for.
    ...(process.platform === "darwin" ? { OPENSSL_CONF: "/dev/null" } : {}),
  };
  const command = [
    node,
    "--permission",
    ...[...CODE, folders.files, folders.data].map((path) => `--allow-fs-read=${path}`),
    `--allow-fs-write=${folders.data}`,
    "--max-old-space-size=512",
    "--no-warnings",
    CHILD,
  ];
  const bubblewrapped = held.by === "system" && held.program !== SANDBOX_EXEC;
  const [program = "", ...args] = bubblewrapped
    ? [...inBubblewrap(held.program, node, folders, env), ...command]
    : withKernel(held.by === "node" ? command : [...inMacOS(node, folders), ...command]);
  const child = NodeChildProcess.spawn(program, args, {
    cwd: folders.files,
    detached: true,
    env,
    stdio: ["pipe", "pipe", "pipe", ...(bubblewrapped ? [] : (["pipe"] as const))],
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
