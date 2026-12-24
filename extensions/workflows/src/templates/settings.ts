import * as NodeFS from "node:fs";

import { AccessLevel } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An agent and its model, as `threads.providers` names them. */
export const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});

/** What every workflow keeps in settings.json, beside src/. */
export const common = {
  /** Its name in workflows.start. Its runs are kept under it, so it never changes. */
  name: Schema.String,
  /** What people call it. */
  title: Schema.String,
  /** The project's folder. */
  project: Schema.String,
  /** The most its commands and agents may do, and the level it takes to start it. */
  accessMode: AccessLevel,
};

/** The choices in settings.json, read each time the extension loads. */
export const read = <A>(schema: Schema.Codec<A, unknown>) =>
  Effect.try({
    try: () => NodeFS.readFileSync(new URL("../settings.json", import.meta.url), "utf8"),
    catch: () => new Error("settings.json is missing."),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.mapError((error) => new Error(`settings.json can't be used: ${error.message}`)),
  );
