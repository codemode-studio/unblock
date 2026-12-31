import * as NodePath from "node:path";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as PreviewBrowser from "../preview/PreviewBrowser.ts";

/**
 * The browser the kernel at `home` draws with where no window can, downloaded once for all its
 * spaces. `UNBLOCK_CHROMIUM` names another to use in its place.
 */
export const layer = (home: string) =>
  Layer.effect(
    PreviewBrowser.PreviewBrowser,
    Effect.gen(function* () {
      const named = (yield* HostProcess.Environment).UNBLOCK_CHROMIUM?.trim();
      return named
        ? { executable: Effect.succeed(named), installed: Effect.succeedSome(named) }
        : yield* PreviewBrowser.makePreviewBrowser({ baseDir: NodePath.join(home, "cache") });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
