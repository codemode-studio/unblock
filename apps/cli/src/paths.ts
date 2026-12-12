import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { homeFolder } from "./home.ts";

/** The longest path a Unix socket may have, in bytes: 104 on macOS and 108 on Linux, with the NUL. */
const SOCKET_PATH_MOST = process.platform === "darwin" ? 103 : 107;

const fits = (path: string) => Buffer.byteLength(path) <= SOCKET_PATH_MOST;

/**
 * The socket lives in the user's runtime folder under a hash of the home's
 * real path: short wherever the home is, and one per home however it is
 * reached. Without XDG_RUNTIME_DIR it goes in the temporary folder, or in
 * /tmp when that folder's path is too long for a socket.
 */
export const socketPaths = (home: string) => {
  let realHome = NodePath.resolve(home);
  try {
    realHome = NodeFS.realpathSync(home);
  } catch {}
  const hash = NodeCrypto.createHash("sha256").update(realHome).digest("hex").slice(0, 16);
  const under = (base: string) => {
    const runDirectory = NodePath.join(base, `un-${NodeOS.userInfo().uid}`);
    return { runDirectory, socket: NodePath.join(runDirectory, `${hash}.sock`) };
  };
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== "") return under(runtime);
  const temporary = under(NodeOS.tmpdir());
  return fits(temporary.socket) ? temporary : under("/tmp");
};

export class SocketPathTooLong extends Schema.TaggedError<SocketPathTooLong>()(
  "SocketPathTooLong",
  { socket: Schema.String },
) {
  override get message() {
    return `The kernel's socket would be ${this.socket}, ${Buffer.byteLength(this.socket)} bytes, over the ${SOCKET_PATH_MOST} this system allows. Set XDG_RUNTIME_DIR to a shorter folder.`;
  }
}

/** Fails when `socket` is too long for this system to open. */
export const socketFits = (socket: string) =>
  fits(socket) ? Effect.void : Effect.fail(new SocketPathTooLong({ socket }));

/** Where this kernel keeps its state, in the home `homeFolder` names. */
export const resolvePaths = () => {
  const home = homeFolder();
  const space = NodePath.join(home, "spaces", "default");
  return {
    home,
    ...socketPaths(home),
    spaceExtensions: NodePath.join(space, "extensions"),
    spacePackages: NodePath.join(space, "node_modules"),
    spaceData: NodePath.join(space, "data"),
    database: NodePath.join(space, "data.db"),
    userSettings: NodePath.join(home, "settings.json"),
    userSecrets: NodePath.join(home, "secrets"),
    spaceSettings: NodePath.join(space, "settings.json"),
    spaceSecrets: NodePath.join(space, "secrets"),
    kernelKey: NodePath.join(home, "identity", "kernel.key"),
    clientKey: NodePath.join(home, "identity", "client.key"),
    knownMachines: NodePath.join(home, "machines.json"),
    devices: NodePath.join(home, "access", "devices.json"),
    links: NodePath.join(home, "access", "links.json"),
    log: NodePath.join(home, "logs", "kernel.log"),
    builtinExtensions: NodeURL.fileURLToPath(new URL("../../../extensions", import.meta.url)),
  };
};

export class RunDirectoryUnsafe extends Schema.TaggedError<RunDirectoryUnsafe>()(
  "RunDirectoryUnsafe",
  { directory: Schema.String, problem: Schema.String },
) {
  override get message() {
    return `${this.directory} ${this.problem}, so it cannot hold the kernel's socket. Remove it and try again.`;
  }
}

/**
 * Whether the socket's folder exists, failing unless it is a real folder that
 * only this user can reach: another user could have made it first and put
 * their own socket there.
 */
export const runDirectoryExists = (directory: string) =>
  Effect.suspend(() => {
    let info: NodeFS.Stats;
    try {
      info = NodeFS.lstatSync(directory);
    } catch {
      return Effect.succeed(false);
    }
    const mode = info.mode & 0o777;
    const problem = !info.isDirectory()
      ? "is not a folder"
      : info.uid !== process.getuid?.()
        ? "belongs to another user"
        : mode !== 0o700
          ? `can be reached by other users (its mode is ${mode.toString(8)}, not 700)`
          : undefined;
    return problem === undefined
      ? Effect.succeed(true)
      : Effect.fail(new RunDirectoryUnsafe({ directory, problem }));
  });
