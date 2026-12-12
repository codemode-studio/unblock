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

/** An image the host holds, `size` points square, drawn in its children's place when it has none at `src`. */
export const ViewImage = Schema.Struct({
  src: Schema.NonEmptyString,
  size: Schema.Finite.check(Schema.isGreaterThan(0)),
  radius: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ViewImage = typeof ViewImage.Type;

/** Fades its single child out while the nearest hover group is under the pointer. */
export const ViewHideOnHover = Schema.Struct({});
export type ViewHideOnHover = typeof ViewHideOnHover.Type;
