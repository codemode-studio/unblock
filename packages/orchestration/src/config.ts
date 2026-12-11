// Stand-in for T3 Code's apps/server/src/config.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// The paths orchestration reads, laid out and created under one base directory the host chooses.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

export interface ServerDerivedPaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly settingsPath: string;
  readonly providerStatusCacheDir: string;
  readonly worktreesDir: string;
  readonly worktreeCheckoutCacheDir: string;
  readonly attachmentsDir: string;
  readonly logsDir: string;
  readonly providerLogsDir: string;
  readonly secretsDir: string;
}

export class ServerConfig extends Context.Service<
  ServerConfig,
  ServerDerivedPaths & { readonly cwd: string; readonly baseDir: string }
>()("un/config/ServerConfig") {
  static readonly layerTest = (
    cwd: string,
    baseDirOrPrefix: string | { readonly prefix: string },
  ) => layerTest(cwd, baseDirOrPrefix);
}

export const deriveServerPaths = Effect.fn(function* (baseDir: string) {
  const { join } = yield* Path.Path;
  const stateDir = join(baseDir, "userdata");
  const logsDir = join(stateDir, "logs");
  const providerStatusCacheDir = join(baseDir, "caches");
  return {
    stateDir,
    dbPath: join(stateDir, "statev2.sqlite"),
    settingsPath: join(stateDir, "settings.json"),
    providerStatusCacheDir,
    worktreesDir: join(baseDir, "worktrees"),
    worktreeCheckoutCacheDir: join(providerStatusCacheDir, "worktree-checkouts"),
    attachmentsDir: join(stateDir, "attachments"),
    logsDir,
    providerLogsDir: join(logsDir, "provider"),
    secretsDir: join(stateDir, "secrets"),
  } satisfies ServerDerivedPaths;
});

export const ensureServerDirectories = Effect.fn(function* (paths: ServerDerivedPaths) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    [
      paths.stateDir,
      paths.logsDir,
      paths.providerLogsDir,
      paths.attachmentsDir,
      paths.worktreesDir,
    ],
    (directory) => fs.makeDirectory(directory, { recursive: true }),
    { discard: true },
  );
});

export const layer = (cwd: string, baseDir: string) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const paths = yield* deriveServerPaths(baseDir);
      yield* ensureServerDirectories(paths);
      return { ...paths, cwd, baseDir };
    }),
  );

export const layerTest = (cwd: string, baseDirOrPrefix: string | { readonly prefix: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir =
        typeof baseDirOrPrefix === "string"
          ? baseDirOrPrefix
          : yield* fs.makeTempDirectoryScoped({ prefix: baseDirOrPrefix.prefix });
      return layer(cwd, baseDir);
    }),
  );
