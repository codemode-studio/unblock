import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DEFAULT_SPACE, homeFolder, isSpaceId, selectedSpace } from "./home.ts";
import { SOCKET_PATH_MOST, socketFitsPath, socketPaths } from "./local-kernel.ts";

export { socketPaths };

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
  socketFitsPath(socket) ? Effect.void : Effect.fail(new SocketPathTooLong({ socket }));

/** Every space in `home`, whether it is listed or only has a folder. */
export const spacesIn = (home: string): ReadonlySet<string> => {
  const spaces = new Set<string>([DEFAULT_SPACE]);
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(home, "spaces.json"), "utf8")) as {
      readonly spaces?: ReadonlyArray<{ readonly id?: unknown }>;
    };
    for (const entry of parsed.spaces ?? []) {
      if (typeof entry.id === "string" && isSpaceId(entry.id)) spaces.add(entry.id);
    }
  } catch {}
  try {
    for (const entry of NodeFS.readdirSync(NodePath.join(home, "spaces"), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory() && isSpaceId(entry.name)) spaces.add(entry.name);
    }
  } catch {}
  return spaces;
};

/** Where this kernel keeps its state, in the home `homeFolder` names and the chosen space. */
export const resolvePaths = (spaceOverride?: string) => {
  const home = homeFolder();
  const spaceId = selectedSpace(spaceOverride);
  const space = NodePath.join(home, "spaces", spaceId);
  return {
    home,
    space: spaceId,
    spaceDir: space,
    spacesRegistry: NodePath.join(home, "spaces.json"),
    ...socketPaths(home, spaceId),
    spaceExtensions: NodePath.join(space, "extensions"),
    spacePackages: NodePath.join(space, "node_modules"),
    spaceData: NodePath.join(space, "data"),
    database: NodePath.join(space, "data.db"),
    userSettings: NodePath.join(home, "settings.json"),
    userSecrets: NodePath.join(home, "secrets"),
    spaceSettings: NodePath.join(space, "settings.json"),
    spaceSecrets: NodePath.join(space, "secrets"),
    stallReport: NodePath.join(space, "stall-report.json"),
    kernelKey:
      spaceId === DEFAULT_SPACE
        ? NodePath.join(home, "identity", "kernel.key")
        : NodePath.join(space, "identity", "kernel.key"),
    clientKey:
      spaceId === DEFAULT_SPACE
        ? NodePath.join(home, "identity", "client.key")
        : NodePath.join(space, "identity", "client.key"),
    knownMachines:
      spaceId === DEFAULT_SPACE
        ? NodePath.join(home, "machines.json")
        : NodePath.join(space, "machines.json"),
    devices:
      spaceId === DEFAULT_SPACE
        ? NodePath.join(home, "access", "devices.json")
        : NodePath.join(space, "access", "devices.json"),
    links:
      spaceId === DEFAULT_SPACE
        ? NodePath.join(home, "access", "links.json")
        : NodePath.join(space, "access", "links.json"),
    log: NodePath.join(
      home,
      "logs",
      spaceId === DEFAULT_SPACE ? "kernel.log" : `space-${spaceId}.log`,
    ),
    builtinExtensions: NodeURL.fileURLToPath(new URL("../../../extensions", import.meta.url)),
    /** Says this copy came as a release rather than a checkout someone edits. */
    release: NodeURL.fileURLToPath(new URL("../../../release.json", import.meta.url)),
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
