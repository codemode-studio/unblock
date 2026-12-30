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

const names = new Intl.Collator();

/** The order a folder is listed in: folders first, then by name. */
const listedBefore = (a: Listed, b: Listed) =>
  Number(b.kind === "directory") - Number(a.kind === "directory") ||
  names.compare(a.name, b.name) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

interface Listed {
  readonly kind: EntryKind;
  readonly name: string;
}

const isEntryKind = Schema.is(EntryKind);

const cursorOf = ({ kind, name }: Listed) => `${kind}/${name}`;
const listedAt = (cursor: string): Listed | null => {
  const slash = cursor.indexOf("/");
  const kind = cursor.slice(0, slash);
  return isEntryKind(kind) ? { kind, name: cursor.slice(slash + 1) } : null;
};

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
  const end = input.offset + input.limit;
  const best: Array<RankedSearchResult<Entry>> = [];
  let matched = 0;
  for (const entry of built.entries) {
    if (input.kind !== undefined && entry.kind !== input.kind) continue;
    if (isUnder(entry.path, input.hidden)) continue;
    const score = scoreOf(entry, query);
    if (score === null) continue;
    matched += 1;
    insertRankedSearchResult(best, { item: entry, score, tieBreaker: entry.path }, end);
  }
  return {
    entries: best.slice(input.offset).map((result) => result.item),
    truncated: built.truncated || matched > end,
    ...(matched > end ? { nextCursor: String(end) } : {}),
  };
};

export interface SearchInput {
  readonly root: string;
  readonly query: string;
  readonly limit: number;
  /** How many of the best matches to leave out, as those of earlier pages. */
  readonly offset: number;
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
 * leaving out the entry path `hidden`: LIST_MAX_ENTRIES of them, from the one after `cursor`.
 */
export const list = (root: string, folder: string, hidden?: string, cursor?: string) =>
  Effect.gen(function* () {
    const after = cursor === undefined ? undefined : listedAt(cursor);
    if (after === null) return yield* refused("That cursor is not one projects.listEntries gave.");
    const pathOf = (name: string) =>
      toEntryPath(NodePath.relative(root, NodePath.join(folder, name)));
    const children = (yield* Effect.tryPromise({
      try: () => NodeFS.promises.readdir(folder, { withFileTypes: true }),
      catch: (error) => readFailure("folder", toEntryPath(NodePath.relative(root, folder)), error),
    }))
      .map((child): Listed => ({
        kind: child.isDirectory() ? "directory" : "file",
        name: child.name,
      }))
      .filter(
        (child) =>
          child.name !== ".git" &&
          !isUnder(pathOf(child.name), hidden) &&
          (after === undefined || listedBefore(after, child) < 0),
      )
      .toSorted(listedBefore);
    const shown = children.slice(0, LIST_MAX_ENTRIES);
    const last = shown.at(-1);
    const paths = shown.map(({ name }) => pathOf(name));
    const ignored = yield* ignoredOf(root, paths);
    const truncated = children.length > LIST_MAX_ENTRIES;
    return {
      entries: shown.map(({ kind }, index): Entry => {
        const path = paths[index]!;
        return ignored.has(path) ? { path, kind, ignored: true } : { path, kind };
      }),
      truncated,
      ...(truncated && last !== undefined ? { nextCursor: cursorOf(last) } : {}),
    };
  });

/** How many bytes at the end of `bytes` begin a UTF-8 character that is cut off there. */
const cutOff = (bytes: Uint8Array) => {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0b1100_0000) === 0b1000_0000) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
};

/** READ_MAX_BYTES of a text file's contents from `offset` on, or only its size when it is binary. */
export const read = (path: string, relativePath: string, offset = 0) =>
  Effect.tryPromise({
    try: async () => {
      if (!(await NodeFS.promises.stat(path)).isFile()) return "not a file" as const;
      const handle = await NodeFS.promises.open(
        path,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
      );
      const bytesAt = async (from: number, most: number) => {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(most), 0, most, from);
        return buffer.subarray(0, bytesRead);
      };
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return "not a file" as const;
        const file = { byteLength: stat.size, modifiedAt: Math.trunc(stat.mtimeMs) };
        const part = await bytesAt(
          offset,
          Math.min(Math.max(0, stat.size - offset), READ_MAX_BYTES),
        );
        const start =
          offset === 0 ? part : await bytesAt(0, Math.min(stat.size, BINARY_SNIFF_BYTES));
        if (start.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
          return { ...file, binary: true, truncated: false };
        }
        const isLast = offset + part.length >= stat.size;
        const whole = isLast ? part : part.subarray(0, part.length - cutOff(part));
        return {
          ...file,
          binary: false,
          truncated: !isLast,
          ...(isLast ? {} : { nextOffset: offset + whole.length }),
          contents: whole.toString("utf8"),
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
