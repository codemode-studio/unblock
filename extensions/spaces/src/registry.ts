import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Collection, Stream as SdkStream } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { locksDir, withFileLock } from "./lock.ts";
import {
  DEFAULT_SPACE,
  defaultNameFor,
  type Space,
  type SpaceColor,
  SpaceId,
  SpaceRegistryFile,
  type StoredSpace,
} from "./model.ts";
import { probeSocket, socketForSpace, type SocketState } from "./socket.ts";

export const MAX_SPACES = 64;

const countManagedWorktrees = (worktreesRoot: string): number => {
  if (!NodeFS.existsSync(worktreesRoot)) return 0;
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (NodeFS.existsSync(NodePath.join(full, ".git"))) {
          count += 1;
        } else {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        count += 1;
      }
    }
  };
  walk(worktreesRoot, 0);
  return count;
};
const REGISTRY_LOCK_WAIT_MS = 3_000;

export class SpaceRefused extends Schema.TaggedError<SpaceRefused>()("SpaceRefused", {
  message: Schema.String,
}) {}

const decodeRegistry = Schema.decodeUnknownOption(SpaceRegistryFile);
const decodeSpaceId = Schema.decodeUnknownOption(SpaceId);

const sortSpaces = (list: ReadonlyArray<StoredSpace>) =>
  [...list].toSorted((a, b) => {
    if (a.id === DEFAULT_SPACE) return -1;
    if (b.id === DEFAULT_SPACE) return 1;
    return a.id.localeCompare(b.id);
  });

export type SpaceChange = Collection.Change<Space>;

const MAX_ID_LENGTH = 64;

const slugOf = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, MAX_ID_LENGTH)
    .replace(/-+$/, "") || "space";

const unusedIdFor = (name: string, taken: ReadonlySet<string>) => {
  const base = slugOf(name);
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? "" : `-${n}`;
    const candidate = `${base.slice(0, MAX_ID_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return SpaceId.make(candidate);
  }
};

export const make = Effect.fnUntraced(function* (options: {
  readonly home: string;
  readonly currentSpace: SpaceId;
  readonly probeSpace?: (spaceId: SpaceId) => Effect.Effect<SocketState>;
}) {
  const registryFile = NodePath.join(options.home, "spaces.json");
  const spacesRoot = NodePath.join(options.home, "spaces");
  const registryLock = NodePath.join(locksDir(options.home), "registry.lock.db");
  const lock = yield* Semaphore.make(1);
  const events = yield* PubSub.unbounded<SdkStream.Sequenced<SpaceChange>>();
  let sequence = 0;
  const emit = (item: SpaceChange) => {
    sequence += 1;
    return PubSub.publish(events, { sequence, item });
  };

  const probeRunning = (id: SpaceId): Effect.Effect<SocketState> =>
    id === options.currentSpace
      ? Effect.succeed("listening" as const)
      : options.probeSpace !== undefined
        ? options.probeSpace(id)
        : probeSocket(socketForSpace(options.home, id));

  const folderOf = (id: string) => NodePath.join(spacesRoot, id);

  const withRegistryLock = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    lock.withPermit(
      withFileLock(registryLock, REGISTRY_LOCK_WAIT_MS, body).pipe(
        Effect.mapError((error) =>
          typeof error === "string"
            ? new SpaceRefused({ message: `Could not lock spaces registry: ${error}` })
            : error,
        ),
      ),
    );

  const readFile = (): Effect.Effect<ReadonlyArray<StoredSpace>, SpaceRefused> =>
    Effect.suspend(() => {
      let raw: string;
      try {
        raw = NodeFS.readFileSync(registryFile, "utf8");
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code === "ENOENT") return Effect.succeed([] as ReadonlyArray<StoredSpace>);
        return Effect.fail(
          new SpaceRefused({
            message: `Could not read ${registryFile}: ${error instanceof Error ? error.message : String(error)}`,
          }),
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return Effect.fail(
          new SpaceRefused({
            message: `${registryFile} is not valid JSON. Fix or remove it before changing spaces.`,
          }),
        );
      }
      const parsed = decodeRegistry(json);
      if (Option.isNone(parsed)) {
        return Effect.fail(
          new SpaceRefused({
            message: `${registryFile} does not match the spaces registry format. Fix or remove it before changing spaces.`,
          }),
        );
      }
      return Effect.succeed(parsed.value.spaces);
    });

  const writeFile = (spaces: ReadonlyArray<StoredSpace>) => {
    NodeFS.mkdirSync(options.home, { recursive: true, mode: 0o700 });
    const tmp = `${registryFile}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
    const body = `${JSON.stringify({ version: 1, spaces: sortSpaces(spaces) }, null, 2)}\n`;
    NodeFS.writeFileSync(tmp, body, { mode: 0o600 });
    NodeFS.renameSync(tmp, registryFile);
  };

  const loadMerged = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const byId = new Map<string, StoredSpace>();
    for (const entry of yield* readFile()) {
      byId.set(entry.id, entry);
    }
    let dirty = false;
    if (!byId.has(DEFAULT_SPACE)) {
      byId.set(DEFAULT_SPACE, {
        id: SpaceId.make(DEFAULT_SPACE),
        name: defaultNameFor(DEFAULT_SPACE),
        description: "",
        createdAt: now,
        updatedAt: now,
      });
      dirty = true;
    }
    if (!byId.has(options.currentSpace)) {
      byId.set(options.currentSpace, {
        id: options.currentSpace,
        name: defaultNameFor(options.currentSpace),
        description: "",
        createdAt: now,
        updatedAt: now,
      });
      dirty = true;
    }
    try {
      for (const entry of NodeFS.readdirSync(spacesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const parsedId = decodeSpaceId(entry.name);
        if (Option.isNone(parsedId) || byId.has(parsedId.value)) continue;
        const stat = NodeFS.statSync(NodePath.join(spacesRoot, entry.name));
        const ts = Math.trunc(stat.mtimeMs) || now;
        byId.set(parsedId.value, {
          id: parsedId.value,
          name: defaultNameFor(parsedId.value),
          description: "",
          createdAt: ts,
          updatedAt: ts,
        });
        dirty = true;
      }
    } catch {}
    const merged = sortSpaces([...byId.values()]);
    if (dirty || !NodeFS.existsSync(registryFile)) {
      writeFile(merged);
    }
    return merged;
  });

  const hydrate = (stored: StoredSpace): Effect.Effect<Space> =>
    Effect.map(probeRunning(stored.id), (state) => ({
      ...stored,
      path: folderOf(stored.id),
      current: stored.id === options.currentSpace,
      running: state === "listening",
    }));

  const listLocked = Effect.gen(function* () {
    const merged = yield* loadMerged;
    return yield* Effect.all(merged.map(hydrate), { concurrency: "unbounded" });
  });

  const list = withRegistryLock(listLocked);

  const current = withRegistryLock(
    Effect.gen(function* () {
      const merged = yield* loadMerged;
      const found = merged.find((each) => each.id === options.currentSpace);
      if (found === undefined) {
        return yield* new SpaceRefused({
          message: `Current space ${options.currentSpace} could not be loaded.`,
        });
      }
      return yield* hydrate(found);
    }),
  );

  const create = (input: {
    readonly id?: SpaceId | undefined;
    readonly name?: string | undefined;
    readonly description?: string | undefined;
  }) =>
    withRegistryLock(
      Effect.gen(function* () {
        const merged = yield* loadMerged;
        if (input.id === undefined && input.name === undefined) {
          return yield* new SpaceRefused({ message: "Give the new space a name." });
        }
        if (input.id !== undefined && merged.some((each) => each.id === input.id)) {
          return yield* new SpaceRefused({
            message: `Space "${input.id}" already exists.`,
          });
        }
        if (merged.length >= MAX_SPACES) {
          return yield* new SpaceRefused({
            message: `There are already ${MAX_SPACES} spaces, the most this machine keeps. Remove one first.`,
          });
        }
        const id =
          input.id ?? unusedIdFor(input.name ?? "", new Set(merged.map((each) => each.id)));
        const now = yield* Clock.currentTimeMillis;
        const spaceDir = folderOf(id);
        for (const sub of ["extensions", "data", "secrets"]) {
          NodeFS.mkdirSync(NodePath.join(spaceDir, sub), { recursive: true, mode: 0o700 });
        }
        const packageFile = NodePath.join(spaceDir, "package.json");
        try {
          NodeFS.writeFileSync(packageFile, '{"type":"module","private":true}\n', { flag: "wx" });
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
        const record: StoredSpace = {
          id,
          name: input.name ?? defaultNameFor(id),
          description: input.description ?? "",
          createdAt: now,
          updatedAt: now,
        };
        writeFile([...merged, record]);
        const created = yield* hydrate(record);
        yield* emit({ _tag: "Put", document: created });
        return created;
      }),
    );

  const update = (input: {
    readonly id: SpaceId;
    readonly name?: string | undefined;
    readonly description?: string | undefined;
    readonly color?: SpaceColor | null | undefined;
  }) =>
    withRegistryLock(
      Effect.gen(function* () {
        const merged = yield* loadMerged;
        const existing = merged.find((each) => each.id === input.id);
        if (existing === undefined) {
          return yield* new SpaceRefused({
            message: `There is no space "${input.id}". spaces.list lists them.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        const { color: savedColor, ...kept } = existing;
        const color = input.color === undefined ? savedColor : input.color;
        const next: StoredSpace = {
          ...kept,
          ...(color == null ? {} : { color }),
          name: input.name ?? existing.name,
          description: input.description ?? existing.description,
          updatedAt: now,
        };
        writeFile(merged.map((each) => (each.id === input.id ? next : each)));
        const updated = yield* hydrate(next);
        yield* emit({ _tag: "Put", document: updated });
        return updated;
      }),
    );

  const remove = (id: SpaceId) =>
    withRegistryLock(
      Effect.gen(function* () {
        if (id === DEFAULT_SPACE) {
          return yield* new SpaceRefused({
            message: `The "${DEFAULT_SPACE}" space cannot be removed.`,
          });
        }
        if (id === options.currentSpace) {
          return yield* new SpaceRefused({
            message: `Cannot remove space "${id}" while this kernel is serving it. Stop it first, then remove it from another space.`,
          });
        }
        const spaceLock = NodePath.join(locksDir(options.home), `space-${id}.lock.db`);
        return yield* withFileLock(
          spaceLock,
          0,
          Effect.gen(function* () {
            const merged = yield* loadMerged;
            if (!merged.some((each) => each.id === id)) {
              return yield* new SpaceRefused({
                message: `There is no space "${id}". spaces.list lists them.`,
              });
            }
            const state = yield* probeRunning(id);
            if (state === "listening") {
              return yield* new SpaceRefused({
                message: `Space "${id}" has a running kernel. Stop it first with \`un stop --space ${id}\`.`,
              });
            }
            if (state === "unknown") {
              return yield* new SpaceRefused({
                message: `Could not confirm that space "${id}" is stopped. Stop its kernel first before removing it.`,
              });
            }
            const dir = folderOf(id);
            const worktreesDir = NodePath.join(dir, "data", "threads", "worktrees");
            const worktreeCount = countManagedWorktrees(worktreesDir);
            if (worktreeCount > 0) {
              return yield* new SpaceRefused({
                message: `Space "${id}" still has ${worktreeCount} managed Git worktree(s) under ${worktreesDir}. Start the space and settle or remove its worktrees (for example \`un --space ${id} run threads.worktrees\`) before removing the space so uncommitted work is not lost.`,
              });
            }
            if (NodeFS.existsSync(dir)) {
              NodeFS.rmSync(dir, { recursive: true, force: true });
            }
            writeFile(merged.filter((each) => each.id !== id));
            yield* emit({ _tag: "Deleted", key: id });
            return { removed: true as const };
          }),
        ).pipe(
          Effect.mapError((error) =>
            typeof error === "string"
              ? new SpaceRefused({
                  message: `Space "${id}" has a running kernel or active operation (${error}). Stop it first with \`un stop --space ${id}\`.`,
                })
              : error,
          ),
        );
      }),
    );

  let lastPublishedSnapshot: string | undefined;
  const refresh = withRegistryLock(
    Effect.gen(function* () {
      const documents = yield* listLocked;
      const item: SpaceChange = { _tag: "Snapshot", documents };
      const fingerprint = JSON.stringify(documents);
      if (fingerprint !== lastPublishedSnapshot) {
        lastPublishedSnapshot = fingerprint;
        yield* emit(item);
      }
      return { sequence, item };
    }),
  );

  const refreshQueue = yield* Queue.unbounded<void>();
  let retryAttempt = 0;
  const MAX_REFRESH_RETRIES = 10;

  yield* Effect.gen(function* () {
    for (;;) {
      yield* Queue.take(refreshQueue);
      yield* Queue.clear(refreshQueue);
      const result = yield* Effect.result(refresh);
      if (result._tag === "Success") {
        retryAttempt = 0;
      } else if (retryAttempt < MAX_REFRESH_RETRIES) {
        retryAttempt += 1;
        yield* Effect.sleep(`${250 * retryAttempt} millis`);
        Queue.offerUnsafe(refreshQueue, undefined);
      }
    }
  }).pipe(Effect.forkScoped);

  const fs = yield* FileSystem.FileSystem;
  const socketDir = NodePath.dirname(socketForSpace(options.home, options.currentSpace));
  const refreshOn = (directory: string, changed: (path: string) => boolean) =>
    Effect.gen(function* () {
      const settled = yield* Deferred.make<void>();
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(
          Stream.runForEach(
            fs.watch(directory, { onReady: () => Deferred.doneUnsafe(settled, Effect.void) }),
            ({ path }) =>
              Effect.sync(() => {
                if (changed(path)) Queue.offerUnsafe(refreshQueue, undefined);
              }),
          ),
        ),
        Effect.ignore,
        Effect.ensuring(Deferred.succeed(settled, undefined)),
        Effect.forkScoped,
      );
      yield* Deferred.await(settled);
    });
  yield* refreshOn(options.home, (path) => path === "spaces.json");
  yield* refreshOn(socketDir, (path) => path.endsWith(".sock"));

  const watch: Stream.Stream<SdkStream.Sequenced<SpaceChange>, SpaceRefused> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(events);
      const initial = yield* refresh;
      return Stream.concat(
        Stream.make(initial),
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.sequence > initial.sequence),
        ),
      );
    }),
  );

  return { list, current, create, update, remove, watch };
});

export type Registry = Effect.Success<ReturnType<typeof make>>;
