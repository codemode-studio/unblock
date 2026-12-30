// A message's files arrive here in numbered chunks over the protocol, in the shape a move's
// uploads take (ThreadArrivals), and are kept as pending attachments the way upstream's
// apps/server/src/assets/AttachmentUpload.ts keeps an HTTP upload. Sending claims them for the
// thread as its apps/server/src/orchestration-v2/ThreadMessageIntake.ts sendToThread does.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import {
  type ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as AttachmentClaims from "../orchestration/AttachmentClaims.ts";
import type * as Orchestrator from "../orchestration/Orchestrator.ts";
import * as ThreadManagement from "../orchestration/ThreadManagementService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { attachmentRecord } from "./attachment-record.ts";
import { CHUNK_BYTES } from "./thread-arrivals.ts";

export { CHUNK_BYTES };
/** Uploads one sender may have begun and not yet sent, as many as a message may carry. */
export const PENDING_PER_OWNER = PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
export const PENDING_BYTES_PER_OWNER = 512 * 1024 * 1024;
const CHUNKS_IN_FLIGHT = 4;

export class UploadRefused extends Schema.TaggedError<UploadRefused>()("UploadRefused", {
  message: Schema.String,
}) {}

export const UploadState = Schema.Struct({
  attachmentId: ChatAttachmentId,
  missing: Schema.Array(Schema.Int),
});
export type UploadState = typeof UploadState.Type;

interface UploadStart {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly sha256: string;
}

/** Where another machine takes an upload, in the steps this one does. */
export interface UploadTarget<E> {
  readonly begin: (input: UploadStart) => Effect.Effect<UploadState, E>;
  readonly chunk: (input: {
    readonly attachmentId: string;
    readonly index: number;
    readonly data: string;
  }) => Effect.Effect<unknown, E>;
  readonly finish: (input: {
    readonly attachmentId: string;
  }) => Effect.Effect<{ readonly attachment: ChatAttachment }, E>;
  readonly drop: (attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

interface Upload {
  readonly owner: string;
  readonly attachment: ChatAttachment;
  readonly sha256: string;
  readonly path: string;
  readonly received: Set<number>;
  finished: boolean;
}

const refused = (message: string) => new UploadRefused({ message });

const chunksIn = (size: number) => Math.max(1, Math.ceil(size / CHUNK_BYTES));
const chunkLength = (size: number, index: number) =>
  index < chunksIn(size) - 1 ? CHUNK_BYTES : size - CHUNK_BYTES * (chunksIn(size) - 1);
const mebibytes = (bytes: number) => `${bytes / 1024 / 1024} MiB`;

/** Uploads the file at `path` to another machine, and says what it is there. */
export const uploadFile = <E, A>(
  upload: Pick<Upload, "sha256" | "path"> & {
    readonly attachment: Pick<ChatAttachment, "name" | "mimeType" | "sizeBytes">;
  },
  target: Pick<UploadTarget<E>, "begin" | "chunk"> & {
    readonly finish: (input: { readonly attachmentId: string }) => Effect.Effect<A, E>;
  },
) =>
  Effect.gen(function* () {
    const { name, mimeType, sizeBytes: size } = upload.attachment;
    const { attachmentId, missing } = yield* target.begin({
      name,
      mimeType,
      size,
      sha256: upload.sha256,
    });
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFS.promises.open(upload.path, "r"),
        catch: () => refused(`${name} is no longer here. Attach it again.`),
      }),
      (file) =>
        Effect.forEach(
          missing,
          (index) =>
            Effect.gen(function* () {
              const bytes = Buffer.alloc(chunkLength(size, index));
              yield* Effect.tryPromise({
                try: () => file.read(bytes, 0, bytes.length, index * CHUNK_BYTES),
                catch: () => refused(`${name} could not be read. Attach it again.`),
              });
              yield* target.chunk({ attachmentId, index, data: bytes.toString("base64") });
            }),
          { concurrency: CHUNKS_IN_FLIGHT, discard: true },
        ),
      (file) => Effect.promise(() => file.close()),
    );
    return yield* target.finish({ attachmentId });
  });

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
const dispatchWasNotAccepted = (
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) => {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadHeldError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorSteerBlockedByQuestionError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
};

export class AttachmentUploads extends Context.Service<
  AttachmentUploads,
  {
    /** Begins, or resumes, an upload and says which chunks are missing. */
    readonly begin: (
      input: UploadStart & {
        readonly owner: string;
        readonly attachmentId?: string | undefined;
      },
    ) => Effect.Effect<UploadState, UploadRefused>;
    readonly chunk: (input: {
      readonly owner: string;
      readonly attachmentId: string;
      readonly index: number;
      readonly data: string;
    }) => Effect.Effect<{ readonly missing: number }, UploadRefused>;
    /** Checks the bytes against their sha256 and keeps them as a pending attachment, at `path`. */
    readonly finish: (input: {
      readonly owner: string;
      readonly attachmentId: string;
    }) => Effect.Effect<
      { readonly attachment: ChatAttachment; readonly path: string },
      UploadRefused
    >;
    /** The owner's uploads by id, refused unless every one has finished. */
    readonly finished: (
      owner: string,
      attachmentIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ChatAttachment>, UploadRefused>;
    /**
     * Uploads the owner's finished uploads to another machine too, and says what each is there. When
     * one can't go, none of them stays there.
     */
    readonly copy: <E>(
      owner: string,
      attachmentIds: ReadonlyArray<string>,
      target: UploadTarget<E>,
    ) => Effect.Effect<ReadonlyArray<ChatAttachment>, UploadRefused | E>;
    /** Removes the owner's uploads that won't be sent from here, finished or not. */
    readonly drop: (owner: string, attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
    /**
     * Sends to the thread with finished uploads, each claimed as the thread's own attachment; a
     * copy the orchestrator did not take is removed again.
     */
    readonly send: (
      attachments: ReadonlyArray<ChatAttachment>,
      input: ThreadManagement.ThreadManagementSendInput,
    ) => Effect.Effect<
      ThreadManagement.ThreadManagementSendResult,
      | AttachmentClaims.AttachmentClaimError
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementError
    >;
    /** Edits a queued message, claiming the finished uploads among the files it is to have. */
    readonly edit: (
      attachments: ReadonlyArray<ChatAttachment>,
      command: Orchestrator.QueuedRunEditCommand,
    ) => Effect.Effect<
      Orchestrator.OrchestratorV2DispatchResult,
      | AttachmentClaims.AttachmentClaimError
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementError
    >;
  }
>()("unblock/orchestration/host/AttachmentUploads") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimContext = yield* Effect.context<ServerConfig.ServerConfig | FileSystem.FileSystem>();
  const uploads = new Map<string, Upload>();

  const forget = (attachmentId: string) => uploads.delete(attachmentId);
  const earlierRuns = yield* Effect.cached(
    Effect.sync(() =>
      sweepStalePendingAttachments({
        attachmentsDir: config.attachmentsDir,
        nowMs: Number.POSITIVE_INFINITY,
      }),
    ),
  );
  const sweep = Effect.sync(() => {
    sweepStalePendingAttachments({ attachmentsDir: config.attachmentsDir, nowMs: Date.now() });
    for (const [attachmentId, upload] of uploads) {
      const stored = upload.finished ? upload.path : `${upload.path}.part`;
      if (!NodeFS.existsSync(stored)) forget(attachmentId);
    }
  });

  const owned = (owner: string, attachmentId: string) => {
    const upload = uploads.get(attachmentId);
    return upload === undefined || upload.owner !== owner
      ? Effect.fail(
          refused(
            `There is no upload ${attachmentId} of yours. Begin it with threads.attachmentBegin.`,
          ),
        )
      : Effect.succeed(upload);
  };

  const stateOf = (attachmentId: string, upload: Upload): UploadState => ({
    attachmentId: ChatAttachmentId.make(attachmentId),
    missing: upload.finished
      ? []
      : Array.from({ length: chunksIn(upload.attachment.sizeBytes) }, (_, index) => index).filter(
          (index) => !upload.received.has(index),
        ),
  });

  const begin: AttachmentUploads["Service"]["begin"] = (input) =>
    Effect.gen(function* () {
      if (input.attachmentId !== undefined) {
        return stateOf(input.attachmentId, yield* owned(input.owner, input.attachmentId));
      }
      yield* earlierRuns;
      yield* sweep;
      const recorded = attachmentRecord(input);
      if (recorded._tag === "Refused") return yield* refused(recorded.reason);
      const mine = [...uploads.values()].filter((upload) => upload.owner === input.owner);
      if (mine.length >= PENDING_PER_OWNER) {
        return yield* refused(
          `${PENDING_PER_OWNER} uploads of yours are waiting to be sent. Send them, or wait a day for them to expire.`,
        );
      }
      const pendingBytes = mine.reduce((total, upload) => total + upload.attachment.sizeBytes, 0);
      if (pendingBytes + input.size > PENDING_BYTES_PER_OWNER) {
        return yield* refused(
          `Your uploads waiting to be sent would pass ${mebibytes(PENDING_BYTES_PER_OWNER)}. Send them first.`,
        );
      }
      const attachment = recorded.withId(
        `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}`,
      );
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (path === null) return yield* refused(`${input.name} cannot be stored.`);
      yield* Effect.tryPromise({
        try: () => NodeFS.promises.writeFile(`${path}.part`, "", { flag: "wx", mode: 0o600 }),
        catch: (error) => refused(`${input.name} cannot be stored: ${(error as Error).message}`),
      });
      const upload: Upload = {
        owner: input.owner,
        attachment,
        sha256: input.sha256.toLowerCase(),
        path,
        received: new Set(),
        finished: false,
      };
      uploads.set(attachment.id, upload);
      return stateOf(attachment.id, upload);
    });

  const chunk: AttachmentUploads["Service"]["chunk"] = (input) =>
    Effect.gen(function* () {
      const upload = yield* owned(input.owner, input.attachmentId);
      const size = upload.attachment.sizeBytes;
      if (upload.finished) return { missing: 0 };
      if (!Number.isInteger(input.index) || input.index < 0 || input.index >= chunksIn(size)) {
        return yield* refused(
          `Chunk ${input.index} is not one of this upload's ${chunksIn(size)}.`,
        );
      }
      const bytes = Buffer.from(input.data, "base64");
      if (bytes.length !== chunkLength(size, input.index)) {
        return yield* refused(
          `Chunk ${input.index} must be ${chunkLength(size, input.index)} bytes, not ${bytes.length}.`,
        );
      }
      if (!upload.received.has(input.index)) {
        yield* Effect.tryPromise({
          try: async () => {
            const handle = await NodeFS.promises.open(`${upload.path}.part`, "r+");
            try {
              await handle.write(bytes, 0, bytes.length, input.index * CHUNK_BYTES);
            } finally {
              await handle.close();
            }
          },
          catch: () => refused("The upload expired. Begin it again with threads.attachmentBegin."),
        });
        upload.received.add(input.index);
      }
      return { missing: chunksIn(size) - upload.received.size };
    });

  const finish: AttachmentUploads["Service"]["finish"] = (input) =>
    Effect.gen(function* () {
      const upload = yield* owned(input.owner, input.attachmentId);
      const kept = { attachment: upload.attachment, path: upload.path };
      if (upload.finished) return kept;
      const missing = stateOf(input.attachmentId, upload).missing;
      if (missing.length > 0) {
        return yield* refused(`${missing.length} chunks of this upload have not arrived yet.`);
      }
      const keptByAnother = (error: unknown) =>
        NodeFS.existsSync(upload.path)
          ? Effect.succeed(null)
          : Effect.fail(
              refused(
                `The upload could not be kept: ${(error as Error).message}. Begin it again with threads.attachmentBegin.`,
              ),
            );
      const digest = yield* Effect.tryPromise({
        try: async () => {
          const hash = NodeCrypto.createHash("sha256");
          for await (const part of NodeFS.createReadStream(`${upload.path}.part`)) {
            hash.update(part);
          }
          return hash.digest("hex");
        },
        catch: (error) => error,
      }).pipe(Effect.catch(keptByAnother));
      if (digest === null) return kept;
      if (digest !== upload.sha256) {
        forget(input.attachmentId);
        yield* Effect.promise(() => NodeFS.promises.rm(`${upload.path}.part`, { force: true }));
        return yield* refused(
          "The bytes that arrived do not match the sha256 the upload began with, so they were dropped. Upload the file again.",
        );
      }
      yield* Effect.tryPromise({
        try: () => NodeFS.promises.rename(`${upload.path}.part`, upload.path),
        catch: (error) => error,
      }).pipe(Effect.catch(keptByAnother));
      upload.finished = true;
      return kept;
    });

  const dropSent = (attachments: ReadonlyArray<ChatAttachment>) =>
    Effect.forEach(
      attachments,
      ({ id: attachmentId }) => {
        const upload = uploads.get(attachmentId);
        forget(attachmentId);
        return upload === undefined
          ? Effect.void
          : Effect.promise(() =>
              NodeFS.promises
                .rm(upload.finished ? upload.path : `${upload.path}.part`, { force: true })
                .catch(() => undefined),
            );
      },
      { discard: true },
    );

  const finished: AttachmentUploads["Service"]["finished"] = (owner, attachmentIds) =>
    Effect.forEach(attachmentIds, (attachmentId) =>
      Effect.flatMap(owned(owner, attachmentId), (upload) =>
        upload.finished
          ? Effect.succeed(upload.attachment)
          : Effect.fail(
              refused(
                `${upload.attachment.name} has not finished uploading. Call threads.attachmentFinish first.`,
              ),
            ),
      ),
    );

  const copy: AttachmentUploads["Service"]["copy"] = (owner, attachmentIds, target) =>
    Effect.gen(function* () {
      yield* finished(owner, attachmentIds);
      const begun: Array<string> = [];
      const noted: typeof target = {
        ...target,
        begin: (input) =>
          Effect.tap(target.begin(input), ({ attachmentId }) =>
            Effect.sync(() => begun.push(attachmentId)),
          ),
      };
      return yield* Effect.forEach(attachmentIds, (attachmentId) =>
        Effect.flatMap(owned(owner, attachmentId), (upload) => uploadFile(upload, noted)).pipe(
          Effect.map(({ attachment }) => attachment),
        ),
      ).pipe(Effect.tapError(() => target.drop(begun)));
    });

  const drop: AttachmentUploads["Service"]["drop"] = (owner, attachmentIds) =>
    dropSent(
      attachmentIds.flatMap((attachmentId) => {
        const upload = uploads.get(attachmentId);
        return upload?.owner === owner ? [upload.attachment] : [];
      }),
    );

  /** Dispatches with `attachments` claimed for the thread, then removes the copies it didn't keep. */
  const claiming = <
    A,
    E extends Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
  >(
    threadId: string,
    attachments: ReadonlyArray<ChatAttachment>,
    dispatch: (claimed: ReadonlyArray<ChatAttachment>) => Effect.Effect<A, E>,
    keptBy: (result: A, claimed: ReadonlyArray<ChatAttachment>) => ReadonlyArray<ChatAttachment>,
  ) =>
    Effect.gen(function* () {
      const claimed = yield* AttachmentClaims.claimPendingAttachments({
        threadId,
        attachments,
      }).pipe(
        Effect.provideService(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
        Effect.provideContext(claimContext),
      );
      const release = (paths: ReadonlyArray<string>) =>
        AttachmentClaims.releaseClaimedAttachments(paths).pipe(Effect.provideContext(claimContext));
      return yield* dispatch(claimed.attachments).pipe(
        Effect.tap((result) => {
          const kept = new Set(
            keptBy(result, claimed.attachments).flatMap((attachment) => {
              const path = resolveAttachmentPath({
                attachmentsDir: config.attachmentsDir,
                attachment,
              });
              return path === null ? [] : [path, `${path}.txt`];
            }),
          );
          return release(claimed.claimedPaths.filter((path) => !kept.has(path))).pipe(
            Effect.andThen(dropSent(attachments)),
          );
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error) ? release(claimed.claimedPaths) : Effect.void,
        ),
      );
    });

  const send: AttachmentUploads["Service"]["send"] = (attachments, input) =>
    claiming(
      input.threadId,
      attachments,
      (claimed) => threads.sendToThread({ ...input, attachments: claimed }),
      ({ message }) => message.attachments,
    );

  const edit: AttachmentUploads["Service"]["edit"] = (attachments, command) =>
    claiming(
      command.threadId,
      attachments,
      (claimed) => threads.dispatch({ ...command, attachments: claimed }),
      (_, claimed) => claimed,
    );

  return AttachmentUploads.of({ begin, chunk, finish, finished, copy, drop, send, edit });
});

export const layer = Layer.effect(AttachmentUploads, make);
