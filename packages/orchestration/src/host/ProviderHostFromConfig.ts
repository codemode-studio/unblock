import { DEFAULT_SERVER_SETTINGS } from "@unblock/orchestration-contracts";
import { noCompatibilityPolicy } from "@unblock/provider-core/server/compatibility";
import { ProviderCredentialError } from "@unblock/provider-core/server/errors";
import * as ProviderHost from "@unblock/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";

const noCredentials = (operation: "get" | "set" | "remove") =>
  Effect.fail(
    new ProviderCredentialError({
      operation,
      cause: new Error(
        "Unblock keeps no agent credentials; the agent signs in with its own login.",
      ),
    }),
  );

/**
 * The provider host the ported adapters of upstream's provider packages ask for, over the
 * given folders. Settings are upstream's defaults, and no credentials are kept.
 */
export const make = (paths: ProviderHost.ProviderHostPaths) =>
  ProviderHost.ProviderHost.of({
    compatibility: noCompatibilityPolicy,
    paths,
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(true),
    resolveAttachmentPath: (attachment) =>
      resolveAttachmentPath({ attachmentsDir: paths.attachmentsDir, attachment }),
    credentials: (namespace, bindingId) =>
      Effect.succeed({
        binding: { owner: "un" as const, key: `${namespace}:${bindingId}` },
        get: noCredentials("get"),
        set: () => noCredentials("set"),
        remove: noCredentials("remove"),
      }),
  });

/** The provider host over the runtime's folders. */
export const layer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.map(Effect.service(ServerConfig), (config) =>
    make({
      cwd: config.cwd,
      baseDir: config.baseDir,
      stateDir: config.stateDir,
      providerStatusCacheDir: config.providerStatusCacheDir,
      attachmentsDir: config.attachmentsDir,
    }),
  ),
);
