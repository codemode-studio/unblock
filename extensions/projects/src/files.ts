import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  PATH_QUERY_PREFIX_PATTERN,
  type RankedSearchResult,
  scoreQueryMatch,
} from "@unblock/orchestration-shared/searchRanking";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export const INDEX_MAX_ENTRIES = 25_000;
export const LIST_MAX_ENTRIES = 2_000;
export const SEARCH_MAX_LIMIT = 200;
export const READ_MAX_BYTES = 1024 * 1024;
const INDEX_FRESH_MS = 30_000;
const BUILDS_AT_ONCE = 2;
const WALK_AT_ONCE = 8;
const WALK_MAX_FOLDERS = 10_000;
const INDEXES_KEPT = 8;
const BINARY_SNIFF_BYTES = 8 * 1024;
const SKIPPED_FOLDERS = new Set([".git", "node_modules"]);

export const EntryKind = Schema.Literals(["file", "directory"]);
export type EntryKind = typeof EntryKind.Type;

export const Entry = Schema.Struct({
  path: Schema.String,
  kind: EntryKind,
  ignored: Schema.optional(Schema.Boolean),
});
export type Entry = typeof Entry.Type;

export class FileRefused extends Schema.TaggedError<FileRefused>()("FileRefused", {
  message: Schema.String,
}) {}

const refused = (message: string) => new FileRefused({ message });

const isWithin = (path: string, root: string) => {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

const toEntryPath = (relative: string) => relative.split(NodePath.sep).join("/");

/**
 * The absolute path `relativePath` names inside `root`, a real folder, refused when it or a
 * symbolic link on the way leads outside: an existing path by its real path, a new one by its
 * nearest existing folder's.
 */
export const inside = (root: string, relativePath: string) =>
  Effect.gen(function* () {
    if (NodePath.isAbsolute(relativePath)) {
      return yield* refused(`Give ${relativePath} relative to ${root}.`);
    }
    const target = NodePath.resolve(root, relativePath);
    const escapes = refused(`${relativePath} leads outside ${root}.`);
    if (!isWithin(target, root)) return yield* escapes;
    const real = yield* Effect.promise(async () => {
      const link = await NodeFS.promises.lstat(target).catch(() => null);
      if (link?.isSymbolicLink() === true) {
        return await NodeFS.promises.realpath(target).catch(() => null);
      }
      const ancestors = [target];
      while (ancestors.at(-1) !== root) ancestors.push(NodePath.dirname(ancestors.at(-1)!));
      const found = await Promise.all(
        ancestors.map((path) => NodeFS.promises.realpath(path).catch(() => null)),
      );
      return found.find((path) => path !== null) ?? null;
    });
    if (real === null || !isWithin(real, root)) return yield* escapes;
    return target;
  });

/** The real path of `path`, or of its nearest existing folder with the rest joined on. */
const realOrNearest = async (path: string): Promise<string> => {
  const real = await NodeFS.promises.realpath(path).catch(() => null);
  if (real !== null) return real;
  const parent = NodePath.dirname(path);
  return parent === path
    ? path
    : NodePath.join(await realOrNearest(parent), NodePath.basename(path));
};

/** Whether `path`, which need not exist yet, is `folder`, a real path, or inside it. */
export const isIn = (path: string, folder: string) =>
  Effect.promise(async () => isWithin(await realOrNearest(path), folder));

/** `folder` relative to `root` as an entry's path, when it is inside `root`. */
export const entryPathOf = (root: string, folder: string) =>
  isWithin(folder, root) ? toEntryPath(NodePath.relative(root, folder)) : undefined;

const isUnder = (path: string, hidden: string | undefined) =>
  hidden !== undefined && (hidden === "" || path === hidden || path.startsWith(`${hidden}/`));

/** Whether `path`, which need not exist yet, is in a `.git` folder or is a `.git` file. */
export const inGitFolder = (path: string) =>
  Effect.promise(async () => (await realOrNearest(path)).split(NodePath.sep).includes(".git"));

interface Built {
  readonly entries: ReadonlyArray<Entry>;
  readonly truncated: boolean;
}

const GIT_LIMIT = "15 seconds";

/** Runs `effect` on a git process, or `orElse` after logging what git did not finish within GIT_LIMIT. */
const boundedGit = <A, E, R>(
  root: string,
  what: string,
  effect: Effect.Effect<A, E, R>,
  orElse: A,
) =>
  effect.pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: GIT_LIMIT,
      orElse: () =>
        Effect.as(
          Effect.logWarning(
            `${what} did not finish within ${GIT_LIMIT} in ${root}: a core.fsmonitor program or a slow file system may be holding it. Run it there in a terminal to see why.`,
          ),
          orElse,
        ),
    }),
  );

const nulSeparated = <E, R>(text: Stream.Stream<string, E, R>) =>
  text.pipe(
    Stream.mapAccum(
      () => "",
      (rest, chunk: string) => {
        const parts = (rest + chunk).split("\0");
        const next = parts.pop() ?? "";
        return [next, parts] as const;
      },
    ),
  );

/** Files Git would track in `root`, ignored ones left out, or null when `root` is not in a repository. */
const gitFiles = (root: string) =>
  boundedGit(
    root,
    "git ls-files",
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
          { cwd: root, stdin: "ignore", stderr: "ignore" },
        ),
      );
      const files = yield* handle.stdout.pipe(
        Stream.decodeText(),
        nulSeparated,
        Stream.take(INDEX_MAX_ENTRIES + 1),
        Stream.runCollect,
      );
      if (files.length > INDEX_MAX_ENTRIES) {
        return { files: files.slice(0, INDEX_MAX_ENTRIES), truncated: true };
      }
      return (yield* handle.exitCode) === 0 ? { files, truncated: false } : null;
    }).pipe(Effect.catch(() => Effect.succeed(null))),
    null,
  );

/**
 * Files under `root` outside a repository, by a walk that follows no symbolic link, reads
 * WALK_AT_ONCE folders at a time and stops after WALK_MAX_FOLDERS.
 */
const walkedFiles = (root: string) =>
  Effect.gen(function* () {
    const files: Array<string> = [];
    let level = [""];
    let visited = 0;
    while (level.length > 0) {
      const visiting = level.slice(0, WALK_MAX_FOLDERS - visited);
      visited += visiting.length;
      const read = yield* Effect.forEach(
        visiting,
        (folder) =>
          Effect.promise(() =>
            NodeFS.promises
              .readdir(NodePath.join(root, folder), { withFileTypes: true })
              .catch(() => []),
          ).pipe(Effect.map((children) => ({ folder, children }))),
        { concurrency: WALK_AT_ONCE },
      );
      const next: Array<string> = [];
      for (const { folder, children } of read) {
        for (const child of children) {
          const path = folder === "" ? child.name : `${folder}/${child.name}`;
          if (child.isDirectory()) {
            if (!SKIPPED_FOLDERS.has(child.name)) next.push(path);
          } else if (files.length >= INDEX_MAX_ENTRIES) {
            return { files, truncated: true };
          } else {
            files.push(path);
          }
        }
      }
      if (visiting.length < level.length) return { files, truncated: true };
      level = next;
    }
    return { files, truncated: false };
  });

const build = (root: string) =>
  Effect.gen(function* () {
    const { files, truncated } = (yield* gitFiles(root)) ?? (yield* walkedFiles(root));
    const folders = new Set<string>();
    for (const file of files) {
      for (let slash = file.lastIndexOf("/"); slash > 0; slash = file.lastIndexOf("/", slash - 1)) {
        const folder = file.slice(0, slash);
        if (folders.has(folder)) break;
        folders.add(folder);
      }
    }
    const entries: Array<Entry> = [
      ...[...folders].map((path) => ({ path, kind: "directory" as const })),
      ...files.map((path) => ({ path, kind: "file" as const })),
    ];
    return { entries, truncated } satisfies Built;
  });

const scoreOf = (entry: Entry, query: string) => {
  if (query === "") return entry.path.split("/").length;
  const path = entry.path.toLowerCase();
  const byPath = scoreQueryMatch({
    value: path,
    query,
    exactBase: 0,
    prefixBase: 40,
    boundaryBase: 60,
    includesBase: 80,
    fuzzyBase: 200,
  });
  if (query.includes("/")) return byPath;
  const byName = scoreQueryMatch({
    value: NodePath.posix.basename(path),
    query,
    exactBase: 0,
    prefixBase: 10,
    boundaryBase: 20,
    includesBase: 30,
    fuzzyBase: 100,
  });
  return byName === null ? byPath : byPath === null ? byName : Math.min(byName, byPath);
};

const ranked = (built: Built, input: SearchInput) => {
  const query = normalizeSearchQuery(input.query, {
    trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
  });
  const best: Array<RankedSearchResult<Entry>> = [];
  let matched = 0;
  for (const entry of built.entries) {
    if (input.kind !== undefined && entry.kind !== input.kind) continue;
    if (isUnder(entry.path, input.hidden)) continue;
    const score = scoreOf(entry, query);
    if (score === null) continue;
    matched += 1;
    insertRankedSearchResult(best, { item: entry, score, tieBreaker: entry.path }, input.limit);
  }
  return {
    entries: best.map((result) => result.item),
    truncated: built.truncated || matched > input.limit,
  };
};

export interface SearchInput {
  readonly root: string;
  readonly query: string;
  readonly limit: number;
  readonly kind?: EntryKind | undefined;
  /** An entry path left out with everything inside it. */
  readonly hidden?: string | undefined;
}

/**
 * Searches the entries of a root, read when a search first asks, BUILDS_AT_ONCE roots at a time,
 * and kept for INDEX_FRESH_MS for at most INDEXES_KEPT roots, all dropped when the scope closes.
 */
export const makeIndexes = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const builds = yield* Semaphore.make(BUILDS_AT_ONCE);
  const indexes = new Map<string, Deferred.Deferred<Built>>();
  yield* Effect.addFinalizer(() => Effect.sync(() => indexes.clear()));

  const indexOf = (root: string) =>
    Effect.gen(function* () {
      const known = indexes.get(root);
      if (known !== undefined) return yield* Deferred.await(known);
      const index = yield* Deferred.make<Built>();
      indexes.set(root, index);
      if (indexes.size > INDEXES_KEPT) indexes.delete(indexes.keys().next().value!);
      yield* builds.withPermit(build(root)).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(index, exit)),
        Effect.andThen(Effect.sleep(INDEX_FRESH_MS)),
        Effect.onInterrupt(() => Deferred.interrupt(index)),
        Effect.ensuring(
          Effect.sync(() => {
            if (indexes.get(root) === index) indexes.delete(root);
          }),
        ),
        Effect.forkIn(scope),
      );
      return yield* Deferred.await(index);
    });

  const search = (input: SearchInput) =>
    Effect.map(indexOf(input.root), (built) => ranked(built, input));

  return { search };
});

/** Which of `paths`, relative to `root`, Git ignores; none outside a repository. */
const ignoredOf = (root: string, paths: ReadonlyArray<string>) =>
  paths.length === 0
    ? Effect.succeed<ReadonlySet<string>>(new Set())
    : boundedGit(
        root,
        "git check-ignore",
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const handle = yield* spawner.spawn(
            ChildProcess.make("git", ["check-ignore", "-z", "--stdin"], {
              cwd: root,
              stdin: Stream.make(
                new TextEncoder().encode(paths.map((path) => `${path}\0`).join("")),
              ),
              stderr: "ignore",
            }),
          );
          const ignored = yield* handle.stdout.pipe(
            Stream.decodeText(),
            nulSeparated,
            Stream.runCollect,
          );
          return new Set(ignored.filter((path) => path !== "")) as ReadonlySet<string>;
        }).pipe(Effect.catch(() => Effect.succeed<ReadonlySet<string>>(new Set()))),
        new Set(),
      );

function readFailure(kind: "folder" | "file", name: string, error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const target = name ? `the ${kind} “${name}”` : "this checkout";
  if (code === "ENOENT") return refused(`Could not find ${target}.`);
  if (code === "EACCES" || code === "EPERM") return refused(`Permission denied reading ${target}.`);
  return refused(`Could not read ${target}.`);
}

/**
 * The entries of one folder inside `root`, folders first, each marked when Git ignores it,
 * leaving out the entry path `hidden`.
 */
export const list = (root: string, folder: string, hidden?: string) =>
  Effect.gen(function* () {
    const children = (yield* Effect.tryPromise({
      try: () => NodeFS.promises.readdir(folder, { withFileTypes: true }),
      catch: (error) => readFailure("folder", toEntryPath(NodePath.relative(root, folder)), error),
    }))
      .filter(
        (child) =>
          child.name !== ".git" &&
          !isUnder(toEntryPath(NodePath.relative(root, NodePath.join(folder, child.name))), hidden),
      )
      .toSorted(
        (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
      );
    const shown = children.slice(0, LIST_MAX_ENTRIES);
    const paths = shown.map((child) =>
      toEntryPath(NodePath.relative(root, NodePath.join(folder, child.name))),
    );
    const ignored = yield* ignoredOf(root, paths);
    return {
      entries: shown.map((child, index): Entry => {
        const path = paths[index]!;
        const kind = child.isDirectory() ? "directory" : "file";
        return ignored.has(path) ? { path, kind, ignored: true } : { path, kind };
      }),
      truncated: children.length > LIST_MAX_ENTRIES,
    };
  });

/** A text file's contents up to READ_MAX_BYTES, or only its size when it is binary. */
export const read = (path: string, relativePath: string) =>
  Effect.tryPromise({
    try: async () => {
      if (!(await NodeFS.promises.stat(path)).isFile()) return "not a file" as const;
      const handle = await NodeFS.promises.open(
        path,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return "not a file" as const;
        const length = Math.min(stat.size, READ_MAX_BYTES);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        const bytes = buffer.subarray(0, bytesRead);
        const binary = bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
        return {
          byteLength: stat.size,
          binary,
          truncated: !binary && stat.size > READ_MAX_BYTES,
          ...(binary ? {} : { contents: bytes.toString("utf8") }),
        };
      } finally {
        await handle.close();
      }
    },
    catch: (error) => readFailure("file", relativePath, error),
  }).pipe(
    Effect.flatMap((file) =>
      file === "not a file"
        ? Effect.fail(refused(`${relativePath || "This folder"} is not a file.`))
        : Effect.succeed(file),
    ),
  );

/** Writes `contents` to `path`, making the folders on the way. */
export const write = (path: string, contents: string) =>
  Effect.tryPromise({
    try: async () => {
      await NodeFS.promises.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFS.promises.writeFile(path, contents);
    },
    catch: (error) => refused(`${path} could not be written: ${(error as Error).message}`),
  });
