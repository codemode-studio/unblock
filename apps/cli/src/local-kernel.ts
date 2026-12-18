import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_SPACE } from "./home-pure.ts";

/** The longest path a Unix socket may have, in bytes: 104 on macOS and 108 on Linux, with the NUL. */
export const SOCKET_PATH_MOST = process.platform === "darwin" ? 103 : 107;

export const socketFitsPath = (path: string) => Buffer.byteLength(path) <= SOCKET_PATH_MOST;

export const KERNEL_NOT_RUNNING = "The kernel isn't running. Start it with `un serve`.";

const realPathOfNearestExisting = (path: string): string => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    const parent = NodePath.dirname(path);
    return parent === path
      ? path
      : NodePath.join(realPathOfNearestExisting(parent), NodePath.basename(path));
  }
};

/**
 * The socket lives in the user's runtime folder under a hash of the home's
 * real path (plus the space id for non-default spaces): short wherever the
 * home is, and one per home and space however it is reached, before the
 * home exists as after. Without XDG_RUNTIME_DIR it goes in the temporary
 * folder, or in /tmp when that folder's path is too long for a socket.
 */
export const socketPaths = (home: string, space = DEFAULT_SPACE) => {
  const realHome = realPathOfNearestExisting(NodePath.resolve(home));
  const key = space === DEFAULT_SPACE ? realHome : `${realHome}\0${space}`;
  const hash = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  const under = (base: string) => {
    const runDirectory = NodePath.join(base, `un-${NodeOS.userInfo().uid}`);
    return { runDirectory, socket: NodePath.join(runDirectory, `${hash}.sock`) };
  };
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== "") return under(runtime);
  const temporary = under(NodeOS.tmpdir());
  return socketFitsPath(temporary.socket) ? temporary : under("/tmp");
};
