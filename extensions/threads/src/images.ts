import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import { NonNegativeInt, ThreadId } from "@unblock/orchestration-contracts";
import { mediaKindFromPath } from "@unblock/orchestration-shared/mediaPreview";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, linkedPerson, refuse } from "./commands.ts";
import { pathIn } from "./media.ts";

const MIB = 1024 * 1024;
/** The most of an image one answer takes, so that it fits what a link carries. */
const PART_MOST = 2_900_000;
const COPY_MOST = 64 * MIB;
const COPIES_MOST = 512 * MIB;

const Image = Command.make("threads.image", {
  title: "Find an image a thread shows",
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
  output: Schema.Struct({
    path: Schema.String,
    sizeBytes: NonNegativeInt,
    modifiedAt: NonNegativeInt,
    data: Schema.optional(Schema.String),
  }),
});
type Input = typeof Image.input.Type;

const found = async (path: string, reached: "any" | ReadonlyArray<string>) => {
  const real = await NodeFS.promises.realpath(path);
  if (mediaKindFromPath(real) !== "image") return null;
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

const save = async (folder: string, path: string, bytes: Buffer) => {
  await NodeFS.promises.mkdir(folder, { recursive: true, mode: 0o700 });
  const partial = `${path}.${NodeCrypto.randomUUID()}`;
  await NodeFS.promises.writeFile(partial, bytes, { mode: 0o600 });
  await NodeFS.promises.rename(partial, path);
  const copies = await Promise.all(
    (await NodeFS.promises.readdir(folder)).map(async (name) => {
      const copy = NodePath.join(folder, name);
      const { mtimeMs, size } = await NodeFS.promises.stat(copy);
      return { copy, mtimeMs, size };
    }),
  );
  let kept = 0;
  for (const { copy, size } of copies.toSorted((a, b) => b.mtimeMs - a.mtimeMs)) {
    kept += size;
    if (kept > COPIES_MOST) await NodeFS.promises.rm(copy, { force: true });
  }
};

export const register = Effect.fnUntraced(function* (
  { failure }: Drive,
  folders: Folders.Implementation,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const links = yield* Machine.Links;
  const copies = NodePath.join(providerStatusCacheDir, "linked-images");

  const here = ({ threadId, path, from }: Input, caller: Caller) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const folder = yield* workspaces.agentFolder(shell).pipe(Effect.mapError(failure));
      const named = pathIn(path, folder);
      const reached = linkedPerson(caller)
        ? "any"
        : yield* Folders.reachable(caller, [folders], "read");
      const image =
        named === null
          ? null
          : yield* Effect.promise(() => found(named, reached).catch(() => null));
      if (image === null) return yield* refuse(`There is no image you may read at ${path}.`);
      if (from === undefined) return image;
      const data = yield* Effect.tryPromise(() => partOf(image.path, from)).pipe(
        Effect.mapError(failure),
      );
      return { ...image, data };
    });

  const copied = (machine: string, { threadId, path }: Input, caller: Caller) =>
    Effect.gen(function* () {
      const ask = (part: Pick<Input, "from"> = {}) =>
        links
          .call(machine, { command: Image.id, input: { threadId, path, ...part }, caller })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Image.output)), Effect.mapError(failure));
      const image = yield* ask();
      if (image.sizeBytes > COPY_MOST) {
        return yield* refuse(`${path} on ${machine} is too large to show here.`);
      }
      const key = JSON.stringify([machine, image.path, image.sizeBytes, image.modifiedAt]);
      const name = NodeCrypto.createHash("sha256").update(key).digest("hex");
      const copy = NodePath.join(copies, name + NodePath.extname(image.path));
      if (NodeFS.existsSync(copy)) return { ...image, path: copy };
      const parts: Array<Buffer> = [];
      let size = 0;
      while (size < image.sizeBytes) {
        const { data = "", modifiedAt } = yield* ask({ from: size });
        const part = Buffer.from(data, "base64");
        if (part.length === 0 || modifiedAt !== image.modifiedAt) {
          return yield* refuse(`${path} changed on ${machine} while it was copied. Try again.`);
        }
        parts.push(part);
        size += part.length;
      }
      yield* Effect.tryPromise(() => save(copies, copy, Buffer.concat(parts))).pipe(
        Effect.mapError(failure),
      );
      return { ...image, path: copy };
    });

  yield* Command.handle(Image, (input, caller) =>
    input.machine === undefined ? here(input, caller) : copied(input.machine, input, caller),
  );
});
