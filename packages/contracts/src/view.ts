import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ThemeColors } from "./theme.ts";

export const ViewIcon = Schema.Struct({
  name: Schema.NonEmptyString,
  size: Schema.Finite.check(Schema.isGreaterThan(0)),
  color: Schema.Literals(Struct.keys(ThemeColors.fields)),
});
export type ViewIcon = typeof ViewIcon.Type;

/** A slot instance keeps its last good drawing under its id. Its view owns the input shape. */
export const ViewSlot = Schema.Struct({
  name: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  input: Schema.JsonObject,
});
export type ViewSlot = typeof ViewSlot.Type;

/** Position a single floating child beside a keyed element in the window. */
export const ViewAnchor = Schema.Struct({
  anchor: Schema.NonEmptyString,
  side: Schema.Literals(["top", "right", "bottom", "left"]),
  gap: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ViewAnchor = typeof ViewAnchor.Type;

/** Lets the empty parts of its single child move the window, as a titlebar does. */
export const ViewWindowDrag = Schema.Struct({});
export type ViewWindowDrag = typeof ViewWindowDrag.Type;
