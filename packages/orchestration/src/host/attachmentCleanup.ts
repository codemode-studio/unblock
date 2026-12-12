// Removes a deleted thread's attachments as upstream's
// apps/server/src/orchestration-v2/ResourceCleanupService.ts cleanupAttachments does. The
// terminals, previews, devices and scheduled tasks it also cleans are not in this build.

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { parseAttachmentFileExtension, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  ResourceCleanupError,
  ResourceCleanupService,
} from "../orchestration-v2/ResourceCleanupService.ts";

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const pathOf = (attachmentId: string) => {
      const extension = parseAttachmentFileExtension(attachmentId);
      return (
        resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId }) ??
        (extension
          ? resolveAttachmentRelativePath({
              attachmentsDir: config.attachmentsDir,
              relativePath: `${attachmentId}.${extension}`,
            })
          : null)
      );
    };
    return {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupAttachments: (attachmentIds) =>
        Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const path = pathOf(attachmentId);
            return path === null
              ? Effect.void
              : fileSystem.remove(path, { force: true }).pipe(
                  Effect.andThen(fileSystem.remove(`${path}.txt`, { force: true })),
                  Effect.mapError(
                    (cause) =>
                      new ResourceCleanupError({ operation: "attachment", attachmentId, cause }),
                  ),
                );
          },
          { discard: true, concurrency: 4 },
        ),
    };
  }),
);
