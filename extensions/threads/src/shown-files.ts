import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type Caller, localPerson } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import { NonNegativeInt, ThreadId } from "@unblock/orchestration-contracts";
import {
  parseAttachmentFileExtension,
  resolveAttachmentPathById,
} from "@unblock/orchestration/attachmentStore";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { type Drive, refuse } from "./commands.ts";
import { kindOf, pathIn, reachedBy } from "./media.ts";
import * as Models from "./models.ts";
import * as WebImages from "./web-image.ts";

const MIB = 1024 * 1024;
/** The most of a file one answer takes, so that it fits what a link carries. */
const PART_MOST = 2_900_000;
/** What comes over as soon as it is on screen. A larger image never does, any other file when the person opens it. */
const IMAGE_MOST = 64 * MIB;
const FILE_MOST = 512 * MIB;
const MODEL_MOST = 256 * MIB;
const COPIES_MOST = 2048 * MIB;
/** What the thread draws small from its first lines. */
const READABLE = /\.(md|markdown|txt|csv|tsv)$/i;
const HEAD_BYTES = 2048;
const WEB_IMAGE = { waitMs: 20_000, mostBytes: IMAGE_MOST };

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
    threadId: Schema.optional(ThreadId),
    path: Schema.NonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description: "Absolute, or from the thread's folder. For a page the thread shows, its id.",
    }),
    page: Schema.optional(Schema.Literal(true)).annotate({
      description: "path is the attachmentId threads.renderHtml answered with.",
    }),
    model: Schema.optional(Schema.Literal(true)).annotate({
      description: "Answer with a 3D model as one file, its parts inside.",
    }),
    machine: Schema.optional(Schema.String.check(Schema.isMaxLength(64))).annotate({
      description: "The linked machine it runs on.",
    }),
    glance: Schema.optional(Schema.Literal(true)).annotate({
      description: "It is only on screen, so a large file stays where it is, as held says.",
    }),
    from: Schema.optional(NonNegativeInt).annotate({
      description: "Also answer with its bytes from this one on, in base64.",
    }),
  }),
  output: Schema.Struct({
    ...Place,
    held: Schema.optional(Schema.Literal(true)).annotate({
      description: "It is too large to copy at a glance. path is where it is on its machine.",
    }),
    head: Schema.optional(Schema.String).annotate({
      description: "How a text or a table starts.",
    }),
    data: Schema.optional(Schema.String),
    without: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: "The images and materials a model names that aren't there.",
    }),
  }),
});
type Input = typeof File.input.Type;

const WebImage = Command.make("threads.webImage", {
  title: "Load an image from the web",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(4096)) }),
  output: Schema.Struct(Place),
});

const isShown = (path: string) => kindOf(path) !== null;

const found = async (path: string, reached: "any" | ReadonlyArray<string>, allowed = isShown) => {
  const real = await NodeFS.promises.realpath(path);
  if (!allowed(real)) return null;
  if (reached !== "any" && !reached.some((folder) => Folders.isWithin(real, folder))) return null;
  const stat = await NodeFS.promises.stat(real);
  return stat.isFile() && stat.size > 0
    ? { path: real, sizeBytes: stat.size, modifiedAt: Math.trunc(stat.mtimeMs) }
    : null;
};

const bytesOf = async (path: string, from: number, most: number) => {
  const file = await NodeFS.promises.open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(most), 0, most, from);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
};

const partOf = async (path: string, from: number) =>
  (await bytesOf(path, from, PART_MOST)).toString("base64");

/** The start of the text at `path`, without the character it is cut in. */
const headOf = async (path: string) => {
  const bytes = await bytesOf(path, 0, HEAD_BYTES);
  return bytes.includes(0) ? undefined : new TextDecoder().decode(bytes, { stream: true });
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
      partial: string,
    ) => Effect.Effect<void, Command.Failure>,
  ) => {
    const folder = NodePath.join(root, hashOf(JSON.stringify(key)));
    const copy = NodePath.join(folder, name);
    if (NodeFS.existsSync(copy)) return Effect.succeed(copy);
    const partial = `${folder}.${NodeCrypto.randomUUID()}`;
    return Effect.gen(function* () {
      yield* step(() => NodeFS.promises.mkdir(partial, { recursive: true, mode: 0o700 }));
      const written = NodePath.join(partial, name);
      yield* fill(
        (bytes) => step(() => NodeFS.promises.appendFile(written, bytes, { mode: 0o600 })),
        written,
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

export const register = Effect.fnUntraced(function* (
  { failure }: Drive,
  folders: Folders.Implementation,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const { attachmentsDir, providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const links = yield* Machine.Links;
  const copies = makeCopies(NodePath.join(providerStatusCacheDir, "shown-files"), failure);

  const pageAt = (attachmentId: string) =>
    parseAttachmentFileExtension(attachmentId) === "html"
      ? resolveAttachmentPathById({ attachmentsDir, attachmentId })
      : null;

  const making = yield* Semaphore.make(1);
  const forModel = <A>(run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) =>
        error instanceof Models.Unshowable
          ? new Command.Failure({ reason: error.message })
          : failure(error),
    });

  /** The model `file` as one file, which it can be already. */
  const wholeModel = (file: Models.Found, reached: "any" | ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (reached !== "any" && Models.isBlend(file.path)) {
        return yield* refuse(
          "Blender opens whatever files a scene names, so it needs a link with full access.",
        );
      }
      if (file.sizeBytes > MODEL_MOST) {
        return yield* refuse(`${NodePath.basename(file.path)} is too large to show here.`);
      }
      const made = ({ key, name, write }: Models.Whole) =>
        making.withPermit(
          Effect.suspend(() =>
            copies.keep(key, name, (_, to) => forModel((signal) => write(to, signal))),
          ),
        );
      const whole = Models.isBlend(file.path)
        ? yield* made(Models.usedBy(file)).pipe(
            Effect.flatMap((used) => forModel(() => Models.scene(file, used))),
          )
        : yield* forModel(() =>
            Models.wholeOf(file, (part) => found(part, reached, Models.isPart), MODEL_MOST),
          );
      if (whole === null) return file;
      const path = yield* made(whole);
      const { size } = yield* forModel(() => NodeFS.promises.stat(path));
      return {
        path,
        sizeBytes: size,
        modifiedAt: whole.modifiedAt,
        ...(whole.without.length > 0 && { without: whole.without }),
      };
    });

  const folderOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* refuse(`There is no thread ${threadId}.`);
    }
    return yield* workspaces.agentFolder(shell).pipe(Effect.mapError(failure));
  });

  const here = ({ threadId, path, page, model, from }: Input, caller: Caller) =>
    Effect.gen(function* () {
      const folder = threadId === undefined ? "/" : yield* folderOf(threadId);
      const named = page ? pageAt(path) : pathIn(path, folder);
      const reached = page ? "any" : yield* reachedBy(caller, folders);
      const written =
        named === null
          ? null
          : yield* Effect.promise(() => found(named, reached).catch(() => null));
      if (written === null) return yield* refuse(`There is no file to show at ${path}.`);
      if (model && kindOf(written.path) !== "model") {
        return yield* refuse(`${path} is not a 3D model.`);
      }
      const file = model ? yield* wholeModel(written, reached) : written;
      if (from === undefined) {
        if (!READABLE.test(file.path)) return file;
        const head = yield* Effect.tryPromise({ try: () => headOf(file.path), catch: failure });
        return head === undefined ? file : { ...file, head };
      }
      const data = yield* Effect.tryPromise({
        try: () => partOf(file.path, from),
        catch: failure,
      });
      return { ...file, data };
    });

  const copied = (
    machine: string,
    { threadId, path, page, model, glance }: Input,
    caller: Caller,
  ) =>
    Effect.gen(function* () {
      const ask = (part: Pick<Input, "from"> = {}) =>
        links
          .call(machine, {
            command: File.id,
            input: {
              ...(threadId && { threadId }),
              path,
              ...(page && { page }),
              ...(model && { model }),
              ...part,
            },
            caller,
          })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(File.output)),
            Effect.mapError((error) =>
              error._tag === "CallFailed"
                ? new Command.Failure({ reason: error.detail })
                : failure(error),
            ),
          );
      const file = yield* ask();
      const name = NodePath.basename(file.path);
      const kind = kindOf(name);
      if (kind === null) return yield* refuse(`${path} on ${machine} can't be shown here.`);
      if (file.sizeBytes > (kind === "image" ? IMAGE_MOST : FILE_MOST)) {
        return yield* refuse(`${path} on ${machine} is too large to show here.`);
      }
      if (glance && file.sizeBytes > IMAGE_MOST) return { ...file, held: true as const };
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
      const image = yield* Effect.tryPromise(() => WebImages.download(url.href, WEB_IMAGE)).pipe(
        Effect.orElseSucceed(() => "can't be reached"),
      );
      if (typeof image === "string") return yield* refuse(`${url.host} ${image}.`);
      const name = `image.${image.extension}`;
      const path = yield* copies.keep(["web", hashOf(image.bytes)], name, (append) =>
        append(image.bytes),
      );
      return { path, sizeBytes: image.bytes.length, modifiedAt: 0 };
    }),
  );
});
