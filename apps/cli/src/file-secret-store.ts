import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { SettingsUnavailable } from "@unblock/contracts/setting";
import { Settings } from "@unblock/kernel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { problemWith } from "./identity.ts";

const failure = (path: string) => (error: unknown) =>
  new SettingsUnavailable({
    reason: `Cannot use the secret at ${path}: ${error instanceof Error ? error.message : String(error)}`,
  });

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Reads the secret at `path`, refusing one that others could read or replace, as a key is. */
const readOwn = async (path: string) => {
  const file = await NodeFS.open(path, "r").catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const problem = problemWith(await file.stat(), "file");
    if (problem !== undefined) {
      throw new Error(`it ${problem}. Make it this user's own with mode 600.`);
    }
    const folderProblem = problemWith(await NodeFS.stat(NodePath.dirname(path)), "folder");
    if (folderProblem !== undefined) {
      throw new Error(`its folder ${folderProblem}. Make it this user's own with mode 700.`);
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
};

/**
 * One file per secret, 0600, in a folder that is 0700 however it was made; a
 * secret others can reach is refused when it is read.
 */
export const layer = Layer.succeed(Settings.SecretStore, {
  read: (path) => Effect.tryPromise({ try: () => readOwn(path), catch: failure(path) }),
  write: (path, value) =>
    Effect.tryPromise({
      try: async () => {
        const directory = NodePath.dirname(path);
        await NodeFS.mkdir(directory, { recursive: true, mode: 0o700 });
        await NodeFS.chmod(directory, 0o700);
        const temporary = `${path}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
        await NodeFS.rm(temporary, { force: true });
        try {
          await NodeFS.writeFile(temporary, value, { mode: 0o600, flag: "wx" });
          await NodeFS.rename(temporary, path);
        } catch (error) {
          await NodeFS.rm(temporary, { force: true });
          throw error;
        }
      },
      catch: failure(path),
    }),
  remove: (path) =>
    Effect.tryPromise({ try: () => NodeFS.rm(path, { force: true }), catch: failure(path) }),
});
