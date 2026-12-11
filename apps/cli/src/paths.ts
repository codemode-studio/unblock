import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Linux limits a socket's path to 107 bytes, so the socket lives in the
 * user's runtime folder under a hash of the home's real path: short wherever
 * the home is, and one per home however it is reached.
 */
export const socketPaths = (home: string) => {
  const runDirectory = NodePath.join(
    process.env.XDG_RUNTIME_DIR ?? NodeOS.tmpdir(),
    `un-${NodeOS.userInfo().uid}`,
  );
  let realHome = NodePath.resolve(home);
  try {
    realHome = NodeFS.realpathSync(home);
  } catch {}
  const hash = NodeCrypto.createHash("sha256").update(realHome).digest("hex").slice(0, 16);
  return { runDirectory, socket: NodePath.join(runDirectory, `${hash}.sock`) };
};

/** Where this kernel keeps its state. `UNBLOCK_HOME` keeps a dev build apart from an installed one. */
export const resolvePaths = () => {
  const home = process.env.UNBLOCK_HOME ?? NodePath.join(NodeOS.homedir(), ".un");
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
