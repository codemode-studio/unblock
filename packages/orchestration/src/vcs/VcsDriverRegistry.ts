// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/VcsDriverRegistry.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@unblock/orchestration-contracts";
import { VcsUnsupportedOperationError } from "@unblock/orchestration-contracts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);
const NO_REPOSITORY_CACHE_TTL = Duration.seconds(30);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriver["Service"];
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriver["Service"], VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly detectReadable: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("un/vcs/VcsDriverRegistry") {}

function normalizeDetectionKind(requestedKind: VcsDriverKind | "auto"): VcsDriverKind {
  return requestedKind === "auto" || requestedKind === "unknown" ? "git" : requestedKind;
}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const git = yield* GitVcsDriver.makeVcsDriver;
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriver["Service"]>> = {
    git,
  };

  const get: VcsDriverRegistry["Service"]["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No ${kind} VCS driver is registered.`,
        }),
      );
    }
    return Effect.succeed(driver);
  };

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: VcsRepositoryIdentity) =>
    Effect.all({
      gitEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const foldersUpFrom = (cwd: string): ReadonlyArray<string> => {
    const folder = path.resolve(cwd);
    const parent = path.dirname(folder);
    return parent === folder ? [folder] : [folder, ...foldersUpFrom(parent)];
  };

  const readNoRepositoryState = (cwd: string) =>
    Effect.all([
      fileSystem.exists(cwd),
      ...foldersUpFrom(cwd).map((folder) => fileSystem.exists(path.join(folder, ".git"))),
    ]).pipe(Effect.orElseSucceed(() => null));

  const detectionCache = yield* Cache.makeWith<
    string,
    {
      readonly handle: VcsDriverHandle | null;
      readonly gitEntries: ReadonlyArray<boolean> | null;
    },
    VcsError
  >(
    (key) =>
      Effect.gen(function* () {
        const { cwd, kind } = parseDetectionCacheKey(key);
        const driver = yield* get(kind);
        const repository = yield* driver.detectRepository(cwd);
        if (!repository) return { handle: null, gitEntries: yield* readNoRepositoryState(cwd) };
        const disk = yield* readDiskState(cwd, repository);
        return {
          handle: { kind, repository, driver } satisfies VcsDriverHandle,
          gitEntries: disk?.gitEntries ?? [],
        };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) =>
          detected.handle === null ? NO_REPOSITORY_CACHE_TTL : DETECTION_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const sameEntries = (a: ReadonlyArray<boolean> | null, b: ReadonlyArray<boolean> | null) =>
    a !== null &&
    b !== null &&
    a.length === b.length &&
    a.every((exists, index) => exists === b[index]);

  const detectReadable: VcsDriverRegistry["Service"]["detectReadable"] = Effect.fn(
    "VcsDriverRegistry.detectReadable",
  )(function* (input) {
    const requestedKind = yield* projectConfig.resolveKind(input);
    const kind = normalizeDetectionKind(requestedKind);
    // Submit must never join a speculative probe, which can be cancelled at any time.
    if (yield* VcsProcess.CheckpointPreparation) {
      const driver = yield* get(kind);
      const repository = yield* driver.detectRepository(input.cwd);
      return repository ? ({ kind, repository, driver } satisfies VcsDriverHandle) : null;
    }
    // Share cached Git probes across explicit checkpoint checks ("git") and project auto-detection.
    const key = detectionCacheKey(input.cwd, kind);
    const cached = yield* Cache.get(detectionCache, key);
    if (cached.handle === null) {
      if (sameEntries(yield* readNoRepositoryState(input.cwd), cached.gitEntries)) return null;
    } else {
      const disk = yield* readDiskState(input.cwd, cached.handle.repository);
      if (disk?.repositoryOnDisk && sameEntries(disk.gitEntries, cached.gitEntries)) {
        return cached.handle;
      }
    }
    yield* Cache.invalidate(detectionCache, key);
    return (yield* Cache.get(detectionCache, key)).handle;
  });

  // Status, review and source control show a repository Git cannot read as none at all.
  // Checkpoints need the failure, so CheckpointStore uses detectReadable.
  const detect = (input: VcsDriverResolveInput) =>
    detectReadable(input).pipe(
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );

  // Like an unreadable one, a work tree Git redirects elsewhere reads as none; resolve says why.
  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    detect(input).pipe(
      Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
    );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detect(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: requestedKind === "auto" ? "unknown" : requestedKind,
        detail:
          requestedKind === "auto"
            ? `No supported VCS repository was detected at ${input.cwd}.`
            : `No ${requestedKind} repository was detected at ${input.cwd}.`,
      });
    },
  );

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    detectReadable,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(VcsProjectConfig.layer),
);
