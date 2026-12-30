import type { Caller } from "@unblock/contracts/caller";
import {
  ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@unblock/orchestration-contracts";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Whose uploads these are: the device a person sent them from, or this machine's own socket. */
export const ownerOf = (caller: Caller) =>
  caller.thread !== undefined
    ? `thread:${caller.thread}`
    : caller.device !== undefined
      ? `device:${caller.device}`
      : "here";

export const Begin = Command.make("threads.attachmentBegin", {
  title: "Begin attaching a file",
  description: `Begins the upload of an image or file to send with threads.send, in chunks of ${AttachmentUploads.CHUNK_BYTES} bytes, and says which are missing; with attachmentId, says it again. Images up to 10 MiB, other files up to ${PROVIDER_SEND_TURN_MAX_FILE_BYTES / 1024 / 1024} MiB, at most ${AttachmentUploads.PENDING_PER_OWNER} waiting to be sent. An upload is lost when the kernel restarts, and removed when it is not sent within a day.`,
  access: "write",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
    mimeType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    size: Schema.Int,
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64}$/)),
    attachmentId: Schema.optional(ChatAttachmentId),
  }),
  output: AttachmentUploads.UploadState,
});

export const Chunk = Command.make("threads.attachmentChunk", {
  title: "Send a chunk of a file",
  description: "Writes one numbered chunk of an upload, base64; a chunk sent again is kept once.",
  access: "write",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({
    attachmentId: ChatAttachmentId,
    index: Schema.Int,
    data: Schema.String,
  }),
  output: Schema.Struct({ missing: Schema.Int }),
});

export const Finish = Command.make("threads.attachmentFinish", {
  title: "Finish attaching a file",
  description:
    "Checks an upload whose chunks have all arrived against its sha256. Pass its attachmentId in threads.send's attachments.",
  access: "write",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({ attachmentId: ChatAttachmentId }),
  output: Schema.Struct({
    attachment: ChatAttachment,
    /** Where the file waits on this machine until it is sent. */
    path: Schema.optional(Schema.String),
  }),
});

export const Drop = Command.make("threads.attachmentDrop", {
  title: "Drop attached files",
  description: "Removes uploads of yours that won't be sent, finished or not.",
  access: "write",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({ attachmentIds: Schema.Array(ChatAttachmentId) }),
  output: Schema.Struct({}),
});

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

export const register = Effect.gen(function* () {
  const uploads = yield* AttachmentUploads.AttachmentUploads;
  yield* Command.handle(Begin, (input, caller) =>
    uploads.begin({ ...input, owner: ownerOf(caller) }).pipe(Effect.mapError(explain)),
  );
  yield* Command.handle(Chunk, (input, caller) =>
    uploads.chunk({ ...input, owner: ownerOf(caller) }).pipe(Effect.mapError(explain)),
  );
  yield* Command.handle(Finish, (input, caller) =>
    uploads.finish({ ...input, owner: ownerOf(caller) }).pipe(Effect.mapError(explain)),
  );
  yield* Command.handle(Drop, ({ attachmentIds }, caller) =>
    Effect.as(uploads.drop(ownerOf(caller), attachmentIds), {}),
  );
});
