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

/**
 * Animates layout changes inside it on one short spring, and does nothing under reduced motion.
 * `moveFrame` moves its own frame too, `holdWidth` keeps the width it will land at while it
 * moves, and `instantEntrances` shows new children at once.
 */
export const ViewMotion = Schema.Struct({
  moveFrame: Schema.optionalKey(Schema.Boolean),
  holdWidth: Schema.optionalKey(Schema.Boolean),
  instantEntrances: Schema.optionalKey(Schema.Boolean),
});
export type ViewMotion = typeof ViewMotion.Type;

/**
 * Makes `id` the hovered one once the pointer has rested on its single child for `openDelay`
 * milliseconds, and clears it `closeDelay` milliseconds after the pointer leaves; while one is
 * shown, moving to another shows it at once. The view's `overlay` export draws the hovered id,
 * so hovering never runs the view's `render`. `pressOnDown` presses on pointer down.
 */
export const ViewHoverIntent = Schema.Struct({
  id: Schema.NonEmptyString,
  openDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  closeDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  pressOnDown: Schema.optionalKey(Schema.Boolean),
});
export type ViewHoverIntent = typeof ViewHoverIntent.Type;
