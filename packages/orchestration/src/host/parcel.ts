import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream/promises";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ENTRIES_MAX = 100_000;
const INDEX_BYTES_MAX = 64 * 1024 * 1024;
const LENGTH_BYTES = 8;

const File = Schema.Struct({
  path: Schema.String,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String,
  executable: Schema.optional(Schema.Literal(true)),
});
type File = typeof File.Type;

const Index = Schema.Struct({
  version: Schema.Literal(1),
  /** In the order their bytes follow one another. */
  files: Schema.Array(File),
  folders: Schema.Array(Schema.String),
});
type Index = typeof Index.Type;
const decodeIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(Index));

export class ParcelRefused extends Schema.TaggedError<ParcelRefused>()("ParcelRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** What goes into a parcel at `path`: bytes, one file, or a folder with everything in it. */
export type Item =
  | { readonly path: string; readonly bytes: Uint8Array }
  | { readonly path: string; readonly file: string }
  | { readonly path: string; readonly folder: string };

const attempt = <A>(run: () => Promise<A>, otherwise: string) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof ParcelRefused
        ? cause
        : new ParcelRefused({
            reason: `${otherwise} ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
  });

const isUnsafe = (path: string) =>
  path === "" ||
  path.length > 4096 ||
  /[\0\\]/.test(path) ||
  path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");

/** Everything in `folder`, by its path there, refusing what a parcel never carries. */
const walk = async (folder: string) => {
  const files: Array<string> = [];
  const folders: Array<string> = [];
  const root = await NodeFS.promises.lstat(folder);
  if (!root.isDirectory()) {
    throw new ParcelRefused({ reason: `${folder} is a link or a file, not a folder.` });
  }
  const visit = async (inside: string) => {
    const entries = await NodeFS.promises.readdir(NodePath.join(folder, inside), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const path = inside === "" ? entry.name : `${inside}/${entry.name}`;
      if (isUnsafe(path)) {
        throw new ParcelRefused({ reason: `${path} has a name that can't be sent. Rename it.` });
      }
      if (entry.isDirectory()) {
        folders.push(path);
        await visit(path);
      } else if (entry.isFile()) {
        files.push(path);
      } else {
        throw new ParcelRefused({
          reason: `${path} is ${entry.isSymbolicLink() ? "a link" : "not a file"}, which can't be sent. Remove it, or put a file in its place.`,
        });
      }
      if (files.length + folders.length > ENTRIES_MAX) {
        throw new ParcelRefused({ reason: `${folder} holds more than ${ENTRIES_MAX} files.` });
      }
    }
  };
  await visit("");
  return { files, folders };
};

/** Copies `source` to the end of `target`, counting and hashing the bytes as they were read. */
const append = async (target: NodeFS.promises.FileHandle, path: string, source: string) => {
  const from = await NodeFS.promises.open(
    source,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const stat = await from.stat();
    if (!stat.isFile()) throw new ParcelRefused({ reason: `${path} is not a file.` });
    const hash = NodeCrypto.createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await from.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) break;
      const piece = buffer.subarray(0, bytesRead);
      hash.update(piece);
      await target.writeFile(piece);
      size += bytesRead;
    }
    return {
      path,
      size,
      sha256: hash.digest("hex"),
      ...((stat.mode & 0o100) === 0 ? {} : { executable: true as const }),
    };
  } finally {
    await from.close();
  }
};

/**
 * Packs `items` into one file at `target`: their bytes, then an index with each one's path, size
 * and digest, then the index's length. `target` appears only once it is whole.
 */
export const pack = (target: string, items: ReadonlyArray<Item>) =>
  attempt(async () => {
    const partial = `${target}.partial`;
    const files: Array<File> = [];
    const folders: Array<string> = [];
    const out = await NodeFS.promises.open(partial, "w", 0o600);
    try {
      for (const item of items) {
        if ("bytes" in item) {
          await out.writeFile(item.bytes);
          files.push({
            path: item.path,
            size: item.bytes.byteLength,
            sha256: NodeCrypto.createHash("sha256").update(item.bytes).digest("hex"),
          });
        } else if ("file" in item) {
          files.push(await append(out, item.path, item.file));
        } else {
          const found = await walk(item.folder);
          folders.push(item.path, ...found.folders.map((path) => `${item.path}/${path}`));
          for (const path of found.files) {
            files.push(await append(out, `${item.path}/${path}`, NodePath.join(item.folder, path)));
          }
        }
      }
      const index = Buffer.from(JSON.stringify({ version: 1, files, folders } satisfies Index));
      const length = Buffer.alloc(LENGTH_BYTES);
      length.writeBigUInt64BE(BigInt(index.byteLength));
      await out.writeFile(index);
      await out.writeFile(length);
      await out.sync();
    } finally {
      await out.close();
    }
    await NodeFS.promises.rename(partial, target);
  }, "The files could not be packed.");

const readIndex = async (file: string) => {
  const handle = await NodeFS.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Buffer.alloc(LENGTH_BYTES);
    await handle.read(length, 0, LENGTH_BYTES, Math.max(0, size - LENGTH_BYTES));
    const bytes = Number(length.readBigUInt64BE());
    const start = size - LENGTH_BYTES - bytes;
    if (bytes > INDEX_BYTES_MAX || start < 0) return undefined;
    const index = Buffer.alloc(bytes);
    await handle.read(index, 0, bytes, start);
    return { text: index.toString("utf8"), start };
  } finally {
    await handle.close();
  }
};

const digestOf = async (file: string) => {
  const hash = NodeCrypto.createHash("sha256");
  await NodeStream.pipeline(NodeFS.createReadStream(file), hash);
  return hash.digest("hex");
};

const syncFolder = async (folder: string) => {
  const handle = await NodeFS.promises.open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** A parcel that came from another machine: its paths are checked here, its bytes as they are read. */
export const open = Effect.fnUntraced(function* (file: string) {
  const damaged = new ParcelRefused({ reason: "What was sent is damaged, so nothing was kept." });
  const read = yield* attempt(() => readIndex(file), "What was sent could not be read.");
  if (read === undefined) return yield* damaged;
  const index = yield* decodeIndex(read.text).pipe(Effect.mapError(() => damaged));
  const paths = [...index.files.map(({ path }) => path), ...index.folders];
  const total = index.files.reduce((sum, { size }) => sum + size, 0);
  if (total !== read.start || new Set(paths).size !== paths.length) return yield* damaged;
  const unsafe = paths.find(isUnsafe);
  if (unsafe !== undefined || paths.length > ENTRIES_MAX) {
    return yield* new ParcelRefused({
      reason: "What was sent names a path outside its own folder, so nothing was kept.",
    });
  }
  const placed = new Map<string, File & { readonly start: number }>();
  let start = 0;
  for (const each of index.files) {
    placed.set(each.path, { ...each, start });
    start += each.size;
  }

  const copy = async (each: File & { readonly start: number }, to: string) => {
    const out = await NodeFS.promises.open(to, "wx", each.executable === true ? 0o700 : 0o600);
    try {
      const hash = NodeCrypto.createHash("sha256");
      if (each.size > 0) {
        const bytes = NodeFS.createReadStream(file, {
          start: each.start,
          end: each.start + each.size - 1,
        });
        for await (const piece of bytes) {
          hash.update(piece);
          await out.writeFile(piece);
        }
      }
      if (hash.digest("hex") !== each.sha256) throw damaged;
      await out.sync();
    } finally {
      await out.close();
    }
  };

  const inFolder = (folder: string) => {
    const prefix = `${folder}/`;
    return {
      files: [...placed.values()].flatMap((each) =>
        each.path.startsWith(prefix) ? [{ each, path: each.path.slice(prefix.length) }] : [],
      ),
      folders: index.folders.flatMap((path) =>
        path.startsWith(prefix) ? [path.slice(prefix.length)] : [],
      ),
    };
  };

  const holdsExactly = async (to: string, sent: ReturnType<typeof inFolder>) => {
    const here = await walk(to);
    if (here.files.length !== sent.files.length) return false;
    for (const { each, path } of sent.files) {
      if (!here.files.includes(path)) return false;
      if ((await digestOf(NodePath.join(to, path))) !== each.sha256) return false;
    }
    return true;
  };

  return {
    has: (path: string) => placed.has(path),
    text: (path: string) =>
      attempt(async () => {
        const each = placed.get(path);
        if (each === undefined) throw damaged;
        const bytes = Buffer.alloc(each.size);
        const handle = await NodeFS.promises.open(file, "r");
        try {
          await handle.read(bytes, 0, each.size, each.start);
        } finally {
          await handle.close();
        }
        if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== each.sha256) {
          throw damaged;
        }
        return bytes.toString("utf8");
      }, "What was sent could not be read."),
    /** Writes the file at `path` to `to`, replacing what an interrupted copy left there. */
    file: (path: string, to: string) =>
      attempt(async () => {
        const each = placed.get(path);
        if (each === undefined) throw damaged;
        const partial = `${to}.arriving`;
        await NodeFS.promises.rm(partial, { force: true });
        await copy(each, partial);
        await NodeFS.promises.rename(partial, to);
      }, "A file that was sent could not be kept."),
    /** Writes the folder sent as `path` to `to`, whole or not at all; a repeat finds it there. */
    folder: (path: string, to: string) =>
      attempt(async () => {
        const sent = inFolder(path);
        if (NodeFS.existsSync(to)) {
          if (await holdsExactly(to, sent)) return;
          throw new ParcelRefused({ reason: `${to} is already there, so nothing was written.` });
        }
        const partial = `${to}.arriving`;
        await NodeFS.promises.rm(partial, { recursive: true, force: true });
        await NodeFS.promises.mkdir(partial, { recursive: true, mode: 0o700 });
        for (const inside of sent.folders) {
          await NodeFS.promises.mkdir(NodePath.join(partial, inside), { recursive: true });
        }
        for (const { each, path: inside } of sent.files) {
          const target = NodePath.join(partial, inside);
          await NodeFS.promises.mkdir(NodePath.dirname(target), { recursive: true });
          await copy(each, target);
        }
        await syncFolder(partial);
        await NodeFS.promises.rename(partial, to);
        await syncFolder(NodePath.dirname(to));
      }, "The folder that was sent could not be written."),
  };
});

export type Parcel = Effect.Success<ReturnType<typeof open>>;
