import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { SettingsUnavailable } from "@ade/contracts/setting";
import { Settings } from "@ade/kernel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const failure = (path: string) => (error: unknown) =>
  new SettingsUnavailable({
    reason: `Cannot use the secret at ${path}: ${error instanceof Error ? error.message : String(error)}`,
  });

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** One file per secret, 0600, in a folder that is 0700 however it was made. */
export const layer = Layer.succeed(Settings.SecretStore, {
  read: (path) =>
    Effect.tryPromise({
      try: () =>
        NodeFS.readFile(path, "utf8").catch((error: unknown) => {
          if (isMissing(error)) return undefined;
          throw error;
        }),
      catch: failure(path),
    }),
  write: (path, value) =>
    Effect.tryPromise({
      try: async () => {
        const directory = NodePath.dirname(path);
        await NodeFS.mkdir(directory, { recursive: true, mode: 0o700 });
        await NodeFS.chmod(directory, 0o700);
        const temporary = `${path}.${process.pid}.tmp`;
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
