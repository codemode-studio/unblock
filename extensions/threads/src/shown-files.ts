import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, localPerson } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import { NonNegativeInt, ThreadId } from "@unblock/orchestration-contracts";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, refuse } from "./commands.ts";
import { kindOf, pathIn, reachedBy } from "./media.ts";

const MIB = 1024 * 1024;
/** The most of a file one answer takes, so that it fits what a link carries. */
const PART_MOST = 2_900_000;
/** An image comes over as soon as it is on screen, any other file when the person opens it. */
const IMAGE_MOST = 64 * MIB;
const FILE_MOST = 512 * MIB;
const COPIES_MOST = 2048 * MIB;
const WEB_IMAGE_WAIT = 20_000;

const Place = {
  path: Schema.String,
  sizeBytes: NonNegativeInt,
  modifiedAt: NonNegativeInt,
};

const File = Command.make("threads.file", {
  title: "Find a file a thread shows",
  access: "read",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: ThreadId,
    path: Schema.NonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description: "Absolute, or from the thread's folder.",
    }),
    machine: Schema.optional(Schema.String.check(Schema.isMaxLength(64))).annotate({
      description: "The linked machine it runs on.",
    }),
    from: Schema.optional(NonNegativeInt).annotate({
      description: "Also answer with its bytes from this one on, in base64.",
    }),
  }),
  output: Schema.Struct({ ...Place, data: Schema.optional(Schema.String) }),
});
type Input = typeof File.input.Type;

const WebImage = Command.make("threads.webImage", {
  title: "Load an image from the web",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(4096)) }),
  output: Schema.Struct(Place),
});

const WEB_IMAGES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
  ["image/svg+xml", "svg"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
]);

const found = async (path: string, reached: "any" | ReadonlyArray<string>) => {
  const real = await NodeFS.promises.realpath(path);
  if (kindOf(real) === null) return null;
  if (reached !== "any" && !reached.some((folder) => Folders.isWithin(real, folder))) return null;
  const stat = await NodeFS.promises.stat(real);
  return stat.isFile() && stat.size > 0
    ? { path: real, sizeBytes: stat.size, modifiedAt: Math.trunc(stat.mtimeMs) }
    : null;
};

const partOf = async (path: string, from: number) => {
  const file = await NodeFS.promises.open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(PART_MOST), 0, PART_MOST, from);
    return buffer.toString("base64", 0, bytesRead);
  } finally {
    await file.close();
  }
};

const hashOf = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const drop = (folder: string) => NodeFS.promises.rm(folder, { recursive: true, force: true });

/**
 * Copies of files from elsewhere, each alone in its own folder, so that a page can't reach
 * another. The oldest go when there are too many.
 */
const makeCopies = (root: string, failure: Drive["failure"]) => {
  const step = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: failure });

  const trim = async () => {
    const copies = await Promise.all(
      (await NodeFS.promises.readdir(root)).map(async (name) => {
        const folder = NodePath.join(root, name);
        const { mtimeMs } = await NodeFS.promises.stat(folder);
        const files = await NodeFS.promises.readdir(folder);
        const sizes = await Promise.all(
          files.map((file) => NodeFS.promises.stat(NodePath.join(folder, file))),
        );
        return { folder, mtimeMs, size: sizes.reduce((sum, { size }) => sum + size, 0) };
      }),
    );
    let kept = 0;
    for (const { folder, size } of copies.toSorted((a, b) => b.mtimeMs - a.mtimeMs)) {
      kept += size;
      if (kept > COPIES_MOST) await drop(folder);
    }
  };

  /** The copy `key` stands for, which `fill` writes unless it is there. */
  const keep = (
    key: ReadonlyArray<string | number>,
    name: string,
    fill: (
      append: (bytes: Uint8Array) => Effect.Effect<void, Command.Failure>,
    ) => Effect.Effect<void, Command.Failure>,
  ) => {
    const folder = NodePath.join(root, hashOf(JSON.stringify(key)));
    const copy = NodePath.join(folder, name);
    if (NodeFS.existsSync(copy)) return Effect.succeed(copy);
    const partial = `${folder}.${NodeCrypto.randomUUID()}`;
    return Effect.gen(function* () {
      yield* step(() => NodeFS.promises.mkdir(partial, { recursive: true, mode: 0o700 }));
      yield* fill((bytes) =>
        step(() =>
          NodeFS.promises.appendFile(NodePath.join(partial, name), bytes, { mode: 0o600 }),
        ),
      );
      yield* step(async () => {
        await NodeFS.promises.rename(partial, folder).catch((error: unknown) => {
          if (!NodeFS.existsSync(copy)) throw error;
        });
        await trim().catch(() => {});
      });
      return copy;
    }).pipe(Effect.ensuring(Effect.promise(() => drop(partial))));
  };

  return { keep };
};

/** The image at `url` and what to call it, or why it can't be shown. */
const download = async (url: URL) => {
  const response = await fetch(url, {
    headers: { accept: "image/*" },
    signal: AbortSignal.timeout(WEB_IMAGE_WAIT),
  });
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = WEB_IMAGES.get(type);
  if (!response.ok || response.body === null || extension === undefined) {
    await response.body?.cancel();
    return response.ok ? "didn't send an image" : `answered with status ${response.status}`;
  }
  const parts: Array<Uint8Array> = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > IMAGE_MOST) return "sent an image that is too large to show here";
    parts.push(part);
  }
  return size === 0
    ? "sent an empty image"
    : { bytes: Buffer.concat(parts), name: `image.${extension}` };
};

export const register = Effect.fnUntraced(function* (
  { failure }: Drive,
  folders: Folders.Implementation,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const links = yield* Machine.Links;
  const copies = makeCopies(NodePath.join(providerStatusCacheDir, "shown-files"), failure);

  const here = ({ threadId, path, from }: Input, caller: Caller) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const folder = yield* workspaces.agentFolder(shell).pipe(Effect.mapError(failure));
      const named = pathIn(path, folder);
      const reached = yield* reachedBy(caller, folders);
      const file =
        named === null
          ? null
          : yield* Effect.promise(() => found(named, reached).catch(() => null));
      if (file === null) return yield* refuse(`There is no file to show at ${path}.`);
      if (from === undefined) return file;
      const data = yield* Effect.tryPromise({
        try: () => partOf(file.path, from),
        catch: failure,
      });
      return { ...file, data };
    });

  const copied = (machine: string, { threadId, path }: Input, caller: Caller) =>
    Effect.gen(function* () {
      const ask = (part: Pick<Input, "from"> = {}) =>
        links
          .call(machine, { command: File.id, input: { threadId, path, ...part }, caller })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(File.output)), Effect.mapError(failure));
      const file = yield* ask();
      const name = NodePath.basename(file.path);
      const kind = kindOf(name);
      if (kind === null) return yield* refuse(`${path} on ${machine} can't be shown here.`);
      if (file.sizeBytes > (kind === "image" ? IMAGE_MOST : FILE_MOST)) {
        return yield* refuse(`${path} on ${machine} is too large to show here.`);
      }
      const key = [machine, file.path, file.sizeBytes, file.modifiedAt];
      const copy = yield* copies.keep(key, name, (append) =>
        Effect.gen(function* () {
          let size = 0;
          while (size < file.sizeBytes) {
            const { data = "", modifiedAt } = yield* ask({ from: size });
            const part = Buffer.from(data, "base64");
            if (part.length === 0 || modifiedAt !== file.modifiedAt) {
              return yield* refuse(`${path} changed on ${machine} while it was copied. Try again.`);
            }
            yield* append(part);
            size += part.length;
          }
        }),
      );
      return { ...file, path: copy };
    });

  yield* Command.handle(File, (input, caller) =>
    input.machine === undefined ? here(input, caller) : copied(input.machine, input, caller),
  );

  yield* Command.handle(WebImage, (input, caller) =>
    Effect.gen(function* () {
      if (!localPerson(caller) || caller.thread !== undefined) {
        return yield* refuse("Only a person at this machine loads an image from the web.");
      }
      const url = URL.parse(input.url);
      if (url === null || !["http:", "https:"].includes(url.protocol)) {
        return yield* refuse("An image from the web needs an http or https address.");
      }
      const image = yield* Effect.tryPromise(() => download(url)).pipe(
        Effect.orElseSucceed(() => "can't be reached"),
      );
      if (typeof image === "string") return yield* refuse(`${url.host} ${image}.`);
      const path = yield* copies.keep(["web", hashOf(image.bytes)], image.name, (append) =>
        append(image.bytes),
      );
      return { path, sizeBytes: image.bytes.length, modifiedAt: 0 };
    }),
  );
});
