import * as NodePath from "node:path";

import {
  type ChatAttachment,
  ChatAttachmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@unblock/orchestration-contracts";

import { attachmentRelativePath } from "../attachmentStore.ts";

/** The most attachments a move carries, as many as one message may. */
export const MOVE_ATTACHMENTS_MAX = PROVIDER_SEND_TURN_MAX_ATTACHMENTS;

const mebibytes = (bytes: number) => `${bytes / 1024 / 1024} MiB`;

export type Recorded =
  | { readonly _tag: "Refused"; readonly reason: string }
  | {
      readonly _tag: "Kept";
      /** The attachment with the id `id` gives it, its type decided by its MIME type. */
      readonly withId: (base: string) => ChatAttachment;
    };

/**
 * What a file sent here is kept as, by a person's upload or a linked machine's move alike: an
 * image when its MIME type is one an agent reads as an image, else a file, of 1 byte up to that
 * type's cap. The id `withId` makes ends in the extension of the file it names.
 */
export const attachmentRecord = (input: {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
}): Recorded => {
  const image = isProviderSendTurnSupportedImageMimeType(input.mimeType);
  const most = image ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  if (!Number.isInteger(input.size) || input.size < 1 || input.size > most) {
    return {
      _tag: "Refused",
      reason: `${input.name} is ${input.size} bytes; ${image ? "an image" : "a file"} must be 1 byte to ${mebibytes(most)}.`,
    };
  }
  const record = {
    type: image ? ("image" as const) : ("file" as const),
    id: ChatAttachmentId.make("pending"),
    name: input.name,
    mimeType: input.mimeType.toLowerCase(),
    sizeBytes: input.size,
  };
  const extension = NodePath.extname(attachmentRelativePath(record) ?? ".bin");
  return {
    _tag: "Kept",
    withId: (base) => ({ ...record, id: ChatAttachmentId.make(`${base}-${extension.slice(1)}`) }),
  };
};
