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
 * Animates layout changes inside it on one short spring; under reduced motion it only fades.
 * `moveFrame` moves its own frame too, `instantEntrances` shows new children at once, and
 * `directionalFocus` moves focus between its children with the arrow keys.
 */
export const ViewMotion = Schema.Struct({
  moveFrame: Schema.optionalKey(Schema.Boolean),
  instantEntrances: Schema.optionalKey(Schema.Boolean),
  directionalFocus: Schema.optionalKey(Schema.Boolean),
});
export type ViewMotion = typeof ViewMotion.Type;

/**
 * Builds only the rows of its single virtual list, keyed `list`, near the viewport. The rows
 * after one that grows or shrinks glide on a short spring, rows that leave fade out, and when
 * many rows arrive at once the rows after them stay in place while they are revealed. A view
 * makes one with the kit's `virtualRows(props, list)`, which sets `list`. `switching` says the
 * list now shows another arrangement of the same rows, which crossfade in place instead. With
 * `navigate`, the list is one Tab stop: Up and Down ask the view's export of that name for the
 * key of the row after or before the last focused one, given its key and 1 or -1, and focus it.
 */
export const ViewVirtualRows = Schema.Struct({
  list: Schema.NonEmptyString,
  navigate: Schema.optionalKey(Schema.NonEmptyString),
  switching: Schema.optionalKey(Schema.Boolean),
});
export type ViewVirtualRows = typeof ViewVirtualRows.Type;

/**
 * A row of a virtual list that opens and closes in place, gliding the rows after it; with no
 * children it is a spacer. Its last child is the toggle, and `onPress` is the toggle's handler.
 * `collapseEnd` is where the row's top sits, from the list's unscrolled top, once it is closed:
 * when closing would leave the list scrolled past its end, the fold glides the scroll there and
 * fades the closing rows in place before it calls `onPress`, and 0 turns that off. With
 * `keepOnScreen`, pressing the toggle keeps that key on screen while the list changes.
 * `focusReturn` names the list that remembers this row while focus is in it. `order` is its
 * paint order among its siblings, so a row gliding up can cover one fading out.
 */
export const ViewFold = Schema.Struct({
  keepOnScreen: Schema.optionalKey(Schema.NonEmptyString),
  focusReturn: Schema.optionalKey(Schema.NonEmptyString),
  order: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -32768, maximum: 32767 })),
  ),
  collapseEnd: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ViewFold = typeof ViewFold.Type;

/** Marks its single child as the top of a scrolling area: when it moves, a hover intent waits again. */
export const ViewScrollOrigin = Schema.Struct({});
export type ViewScrollOrigin = typeof ViewScrollOrigin.Type;

/**
 * Makes `id` the hovered one once the pointer has rested on its single child for `openDelay`
 * milliseconds, and clears it `closeDelay` milliseconds after the pointer leaves. While one is
 * shown, moving to another shows it at once, and a scroll hides it until the pointer rests
 * again, as it does after any press in the window. The view's `overlay` export draws the hovered
 * id, so hovering never runs the view's `render`. `pressOnDown` presses on pointer down.
 */
export const ViewHoverIntent = Schema.Struct({
  id: Schema.NonEmptyString,
  openDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  closeDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  pressOnDown: Schema.optionalKey(Schema.Boolean),
});
export type ViewHoverIntent = typeof ViewHoverIntent.Type;
