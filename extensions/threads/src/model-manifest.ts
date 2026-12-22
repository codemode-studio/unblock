import {
  BUNDLED_MODEL_MANIFEST,
  type ModelManifestData,
} from "@unblock/orchestration/provider/ModelManifest";
import { ExtensionPoint } from "@unblock/sdk";
import * as Stream from "effect/Stream";

export interface Implementation {
  /** The newest list of models, now and after each update. */
  readonly changes: Stream.Stream<ModelManifestData>;
}

/** Where `threads` offers every agent the list of models it keeps up to date. */
export const point = ExtensionPoint.make<Record<never, never>, Implementation>(
  "threads/model-manifest",
);

/** The models agents may offer, now and after each update; the built-in list without `threads`. */
export const changes = ExtensionPoint.watch(point).pipe(
  Stream.map(([offered]) => offered),
  Stream.changes,
  Stream.switchMap(
    (offered) => offered?.implementation.changes ?? Stream.make(BUNDLED_MODEL_MANIFEST),
  ),
  Stream.changesWith((before, after) => before.updatedAt === after.updatedAt),
);
