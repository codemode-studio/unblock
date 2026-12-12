import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  PATH_QUERY_PREFIX_PATTERN,
  type RankedSearchResult,
  scoreQueryMatch,
} from "@unblock/orchestration-shared/searchRanking";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const INDEX_MAX_ENTRIES = 25_000;
export const LIST_MAX_ENTRIES = 2_000;
export const SEARCH_MAX_LIMIT = 200;
export const READ_MAX_BYTES = 1024 * 1024;
const INDEX_FRESH_MS = 30_000;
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

/** Whether `path`, an absolute path that need not exist yet, lies in a `.git` folder or is a `.git` file, by its real path. */
export const inGitFolder = (path: string) =>
  Effect.promise(async () => {
    let existing = path;
    let rest: Array<string> = [];
    for (;;) {
      const real = await NodeFS.promises.realpath(existing).catch(() => null);
      if (real !== null) {
        return [...real.split(NodePath.sep), ...rest].includes(".git");
      }
      const parent = NodePath.dirname(existing);
      if (parent === existing) return path.split(NodePath.sep).includes(".git");
      rest = [NodePath.basename(existing), ...rest];
      existing = parent;
    }
  });

interface Index {
  readonly root: string;
  readonly builtAt: number;
  readonly entries: Promise<{
    readonly entries: ReadonlyArray<Entry>;
    readonly truncated: boolean;
  }>;
}

const indexes = new Map<string, Index>();

/** Files Git would track in `root`, ignored ones left out, or null when `root` is not in a repository. */
const gitFiles = (root: string) =>
  new Promise<{ files: Array<string>; truncated: boolean } | null>((resolve) => {
    const child = NodeChildProcess.spawn(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
      { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
    );
    const files: Array<string> = [];
    let rest = "";
    let truncated = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\0");
      rest = parts.pop() ?? "";
      for (const part of parts) {
        if (files.length >= INDEX_MAX_ENTRIES) {
          truncated = true;
          child.kill();
          return;
        }
        files.push(part);
      }
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 || truncated ? { files, truncated } : null));
  });

/** Files under `root` outside a repository, by a walk that follows no symbolic link. */
interface Listed {
  readonly files: ReadonlyArray<string>;
  readonly truncated: boolean;
}

const walkedFiles = async (
  root: string,
  folders: ReadonlyArray<string> = [""],
): Promise<Listed> => {
  const files: Array<string> = [];
  const next: Array<string> = [];
  const levels = await Promise.all(
    folders.map(async (folder) => ({
      folder,
      children: await NodeFS.promises
        .readdir(NodePath.join(root, folder), { withFileTypes: true })
        .catch(() => []),
    })),
  );
  for (const { folder, children } of levels) {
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
  if (next.length === 0) return { files, truncated: false };
  const deeper = await walkedFiles(root, next);
  const all = [...files, ...deeper.files];
  return {
    files: all.slice(0, INDEX_MAX_ENTRIES),
    truncated: deeper.truncated || all.length > INDEX_MAX_ENTRIES,
  };
};

const build = async (root: string) => {
  const { files, truncated } = (await gitFiles(root)) ?? (await walkedFiles(root));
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
  return { entries, truncated };
};

/**
 * The entries of `root`, read once and kept for INDEX_FRESH_MS, for at most INDEXES_KEPT roots;
 * nothing is read or kept until a search asks.
 */
const indexOf = (root: string) => {
  const now = Date.now();
  for (const [key, index] of indexes) {
    if (now - index.builtAt >= INDEX_FRESH_MS) indexes.delete(key);
  }
  const known = indexes.get(root);
  if (known !== undefined) return known.entries;
  const index = { root, builtAt: now, entries: build(root) };
  indexes.set(root, index);
  if (indexes.size > INDEXES_KEPT) indexes.delete(indexes.keys().next().value!);
  return index.entries;
};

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

/** The entries of `root` that best match `query` by name and path, best first. */
export const search = (input: {
  readonly root: string;
  readonly query: string;
  readonly limit: number;
  readonly kind?: EntryKind | undefined;
}) =>
  Effect.promise(async () => {
    const { entries, truncated } = await indexOf(input.root);
    const query = normalizeSearchQuery(input.query, {
      trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
    });
    const ranked: Array<RankedSearchResult<Entry>> = [];
    let matched = 0;
    for (const entry of entries) {
      if (input.kind !== undefined && entry.kind !== input.kind) continue;
      const score = scoreOf(entry, query);
      if (score === null) continue;
      matched += 1;
      insertRankedSearchResult(ranked, { item: entry, score, tieBreaker: entry.path }, input.limit);
    }
    return {
      entries: ranked.map((result) => result.item),
      truncated: truncated || matched > input.limit,
    };
  });

/** Which of `paths`, relative to `root`, Git ignores; none outside a repository. */
const ignoredOf = (root: string, paths: ReadonlyArray<string>) =>
  new Promise<ReadonlySet<string>>((resolve) => {
    if (paths.length === 0) return resolve(new Set());
    const child = NodeChildProcess.spawn("git", ["check-ignore", "-z", "--stdin"], {
      cwd: root,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", () => resolve(new Set()));
    child.on("close", () => resolve(new Set(output.split("\0").filter((path) => path !== ""))));
    child.stdin.on("error", () => undefined);
    child.stdin.end(paths.map((path) => `${path}\0`).join(""));
  });

/** The entries of one folder inside `root`, folders first, each marked when Git ignores it. */
export const list = (root: string, folder: string) =>
  Effect.promise(async () => {
    const children = (
      await NodeFS.promises.readdir(folder, { withFileTypes: true }).catch(() => [])
    )
      .filter((child) => child.name !== ".git")
      .toSorted(
        (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
      );
    const shown = children.slice(0, LIST_MAX_ENTRIES);
    const paths = shown.map((child) =>
      toEntryPath(NodePath.relative(root, NodePath.join(folder, child.name))),
    );
    const ignored = await ignoredOf(root, paths);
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
export const read = (path: string) =>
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
    catch: (error) =>
      refused(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `There is no file at ${path}.`
          : `${path} could not be read: ${(error as Error).message}`,
      ),
  }).pipe(
    Effect.flatMap((file) =>
      file === "not a file" ? Effect.fail(refused(`${path} is not a file.`)) : Effect.succeed(file),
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
