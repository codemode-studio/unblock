import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ThemeColors } from "./theme.ts";

/** What a page or panel an extension adds draws from. `item` is its stream's latest, or null. */
export const ViewExtensionSurface = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
  item: Schema.Json,
  thread: Schema.optionalKey(
    Schema.Struct({ threadId: Schema.String, projectId: Schema.NullOr(Schema.String) }),
  ),
});
export type ViewExtensionSurface = typeof ViewExtensionSurface.Type;

/**
 * Draws an extension's view module in a VM of its own, with its single child in place of a
 * drawing that fails, and why under it with `explain`, naming its `file`. `id` keeps the view's own state apart
 * from another's with the same source.
 */
export const ViewExtensionView = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  source: Schema.String,
  /** What `extensions.views` gave this source, so a failure is reported against it. */
  revision: Schema.optionalKey(Schema.String),
  explain: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(Schema.String),
  input: Schema.Union([
    ViewExtensionSurface,
    Schema.Struct({ id: Schema.String, title: Schema.String, description: Schema.String }),
  ]),
});
export type ViewExtensionView = typeof ViewExtensionView.Type;

export const ViewIcon = Schema.Struct({
  active: Schema.optionalKey(Schema.Boolean),
  fallback: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.NonEmptyString,
  size: Schema.Finite.check(Schema.isGreaterThan(0)),
  color: Schema.Literals(Struct.keys(ThemeColors.fields)),
});
export type ViewIcon = typeof ViewIcon.Type;

/** A stream or command and its input, as the kernel takes them. */
const ViewCall = Schema.Struct({ id: Schema.String, input: Schema.JsonObject });

/**
 * Draws a live H.264 stream, fitted inside `width` by `height` points. Each item is
 * `{ key, data }`: one picture's bytes in base64, with `key` on one that needs none before it.
 * The first is a `key`, and whoever sends them starts again with one for each subscription.
 *
 * With `send`, touches, scrolls and keys go to that command as `events`, in order and one call
 * at a time. Positions go from 0 to 1 across the picture. Both inputs also get the same
 * `watcher`: when its stream ends, whoever sends the pictures lets go of anything it held down.
 * Through `machines.watch` and `machines.call`, what they relay gets it.
 *
 * `onState` gets `status`: "live", "away" while it tries again by itself, or "failed"; the
 * `error` to show, if there is one; and the picture's `width` and `height` in pixels.
 */
export const ViewVideoSurface = Schema.Struct({
  id: Schema.NonEmptyString,
  stream: ViewCall,
  send: Schema.optionalKey(ViewCall),
  width: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  height: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  radius: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  label: Schema.optionalKey(Schema.String),
});
export type ViewVideoSurface = typeof ViewVideoSurface.Type;

/** A regular background of dots with the given center-to-center spacing. */
export const ViewDotGrid = Schema.Struct({
  spacing: Schema.Finite.check(Schema.isBetween({ minimum: 12, maximum: 96 })),
});
export type ViewDotGrid = typeof ViewDotGrid.Type;

/** A curved line between opposite corners, horizontal at both ends. */
export const ViewConnector = Schema.Struct({
  tint: Schema.Literals(Struct.keys(ThemeColors.fields)),
  rising: Schema.optionalKey(Schema.Boolean),
  dashed: Schema.optionalKey(Schema.Boolean),
  arrow: Schema.optionalKey(Schema.Literals(["left", "right"])),
});
export type ViewConnector = typeof ViewConnector.Type;

/** Draws a clockwise arc from the top of a ring, from empty (0) to full (1). */
export const ViewProgressRing = Schema.Struct({
  fraction: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
export type ViewProgressRing = typeof ViewProgressRing.Type;

/** A blurred random placeholder. Never pass the concealed value or its length. */
export const ViewRedacted = Schema.Struct({});
export type ViewRedacted = typeof ViewRedacted.Type;

/** A column that blurs the background behind its children, with sigma in points. */
export const ViewBackdrop = Schema.Struct({
  tint: Schema.Literals(Struct.keys(ThemeColors.fields)),
  tintOpacity: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  sigma: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export type ViewBackdrop = typeof ViewBackdrop.Type;

/** A slot instance keeps its last good drawing under its id. Its view owns the input shape. */
export const ViewSlot = Schema.Struct({
  name: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  input: Schema.JsonObject,
});
export type ViewSlot = typeof ViewSlot.Type;

/**
 * Position a single floating child beside a keyed element in the window, its `align` edge
 * lined up with the anchor's. It draws in a layer over the whole window, so no clip around it
 * cuts it off: a sidebar's submenu reaches over the page. With `onDismiss` it is a popover: the
 * rest of the window takes no input while it shows, and a press outside it or Escape calls
 * `onDismiss`. With `focusReturn`, focus inside it goes to that keyed element when it closes,
 * however it closes, instead of back to what opened it: a composer's menu hands focus back to
 * its text field. A submenu uses `onClose` instead of `onDismiss`. Escape or the arrow back
 * toward its anchor closes just the submenu and focuses the anchor. A select can use
 * `onTab` to close its list when the user presses Tab or Shift+Tab.
 */
export const ViewAnchor = Schema.Struct({
  anchor: Schema.NonEmptyString,
  side: Schema.Literals(["top", "right", "bottom", "left"]),
  gap: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  align: Schema.optionalKey(Schema.Literals(["start", "end"])),
  focusReturn: Schema.optionalKey(Schema.NonEmptyString),
});
export type ViewAnchor = typeof ViewAnchor.Type;

/**
 * Centers a single dialog over a full-window scrim in the floating layer, trapping focus and
 * making the rest of the window inert. Outside clicks and Escape call `onDismiss`. With
 * `focusReturn`, closing restores focus to that keyed element. Primary+Enter inside the dialog
 * calls `onPrimarySubmit` when unhandled by the focused control.
 */
export const ViewModal = Schema.Struct({
  focusReturn: Schema.optionalKey(Schema.NonEmptyString),
});
export type ViewModal = typeof ViewModal.Type;

/**
 * Calls `onRest` after the pointer rests on the item named `id` for `delay` milliseconds
 * (default 120). If `submenu` names a menu, Right calls `onRest` immediately and focuses
 * its first available item. An already open item can omit `onRest`. Up or Down on a
 * focused trigger calls `onOpen` when supplied. With `autoFocus`, the row takes focus
 * when the menu opens.
 */
export const ViewMenuRow = Schema.Struct({
  id: Schema.NonEmptyString,
  autoFocus: Schema.optionalKey(Schema.Boolean),
  submenu: Schema.optionalKey(Schema.NonEmptyString),
  delay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ViewMenuRow = typeof ViewMenuRow.Type;

/** Positions its child against the window while preserving the enclosing focus scope. */
export const ViewWindowOverlay = Schema.Struct({});
export type ViewWindowOverlay = typeof ViewWindowOverlay.Type;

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

/**
 * Turns its single child clockwise around its middle, with what it draws and where it is pressed.
 * The child keeps the room it takes upright, and a change turns it on a spring.
 */
export const ViewTurn = Schema.Struct({
  degrees: Schema.Finite,
});
export type ViewTurn = typeof ViewTurn.Type;

/** Sweeps a highlight across its single keyed label while work goes on; still under reduced motion. */
export const ViewShimmer = Schema.Struct({});
export type ViewShimmer = typeof ViewShimmer.Type;

/** Fades its single child out while the nearest hover group is under the pointer. */
export const ViewHideOnHover = Schema.Struct({});
export type ViewHideOnHover = typeof ViewHideOnHover.Type;

/**
 * Animates layout changes inside it on one short spring; under reduced motion it only fades.
 * `moveFrame` moves its own frame too, `instantEntrances` shows new children at once, and
 * `directionalFocus` moves focus between its children with the arrow keys. `slide` takes 0.3
 * seconds instead, for something that crosses much of the window.
 */
export const ViewMotion = Schema.Struct({
  moveFrame: Schema.optionalKey(Schema.Boolean),
  slide: Schema.optionalKey(Schema.Boolean),
  matchedInPlace: Schema.optionalKey(Schema.Boolean),
  instantEntrances: Schema.optionalKey(Schema.Boolean),
  directionalFocus: Schema.optionalKey(Schema.Boolean),
});
export type ViewMotion = typeof ViewMotion.Type;

/**
 * A scrolling area whose last child is a virtual list keyed `list`, with any children before it
 * scrolling above the list. It builds only the rows near the viewport, glides the rows after
 * one that grows or shrinks on a short spring, fades out rows that leave, and keeps the rows
 * after a large insertion in place while they are revealed. It keeps its scroll offset while it
 * is hidden. With `instantHeight`, new rows occupy their full height from the first frame.
 * A view makes one with the kit's `virtualRows(props, list, before, footer)`, which sets `list`.
 * With `stickyFooter`, the last child stays over the scrolling rows. The list reserves
 * its measured height at the end so the last row can scroll fully into view. With `scrollBar`,
 * a thumb over the right edge shows the position while the pointer is over the rows or they
 * scroll, and drags them.
 * `switching` shows another arrangement of the same rows, which crossfade in place. With `navigate`,
 * the list is one Tab stop: Up and Down ask the view's export of that name for the key of the
 * row after or before the last focused one, given its key and 1 or -1, and focus it. With
 * `stickBottom`, it opens at its end and stays there while rows are added, until the person
 * scrolls away from it. When any of the first three rows is visible, the host can call
 * `onNearStart` to request earlier items. The callback schedules a read without redrawing
 * the view. The reply triggers the redraw.
 */
export const ViewVirtualRows = Schema.Struct({
  list: Schema.NonEmptyString,
  stickBottom: Schema.optionalKey(Schema.Boolean),
  stickyFooter: Schema.optionalKey(Schema.Boolean),
  scrollBar: Schema.optionalKey(Schema.Boolean),
  instantHeight: Schema.optionalKey(Schema.Boolean),
  navigate: Schema.optionalKey(Schema.NonEmptyString),
  switching: Schema.optionalKey(Schema.Boolean),
});
export type ViewVirtualRows = typeof ViewVirtualRows.Type;

/**
 * A row of a virtual list that opens and closes in place, gliding the rows after it; with no
 * children it is a spacer. Its first child is the toggle, and `onPress` is the toggle's handler,
 * called at once. The children after it are what the fold opens: as it shuts they stay drawn
 * where they were, cut off by its rising bottom edge, and a fold among them glides the same
 * way; with `fadeContents` they fade out quickly instead, for a toggle that shows a summary of
 * them while shut. The fold's own fill and border follow that edge, and with `edge` its last
 * child rides it, so a card can keep what it cuts off clear of its border. With `keepOnScreen`, pressing the
 * toggle keeps that key on screen while the list changes. `focusReturn` names the list that
 * remembers this row while focus is in it. `order` is its paint order among its siblings, so a
 * row gliding up can cover one fading out. Give `fadeIn` a new increasing id for each entrance.
 * Reusing that id on confirmation continues the same fade. Reduced motion shows it immediately.
 */
export const ViewFold = Schema.Struct({
  edge: Schema.optionalKey(Schema.Boolean),
  list: Schema.optionalKey(Schema.NonEmptyString),
  fadeContents: Schema.optionalKey(Schema.Boolean),
  fadeIn: Schema.optionalKey(Schema.Number),
  keepOnScreen: Schema.optionalKey(Schema.NonEmptyString),
  focusReturn: Schema.optionalKey(Schema.NonEmptyString),
  order: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -32768, maximum: 32767 })),
  ),
});
export type ViewFold = typeof ViewFold.Type;

/** Marks its single child as the top of a scrolling area: when it moves, the hovered id clears. */
export const ViewScrollOrigin = Schema.Struct({});
export type ViewScrollOrigin = typeof ViewScrollOrigin.Type;

/**
 * Makes `id` the hovered one once the pointer has rested on its single child for `openDelay`
 * milliseconds. An open preview stays in place until the pointer rests on another row for
 * `closeDelay` milliseconds or leaves the rows for that long. Scrolling or pressing anywhere
 * hides the preview until the pointer moves and rests again. The view draws it through its
 * `overlay` export without calling `render`. `pressOnDown` presses on pointer down.
 */
export const ViewHoverIntent = Schema.Struct({
  id: Schema.NonEmptyString,
  openDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  closeDelay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  pressOnDown: Schema.optionalKey(Schema.Boolean),
});
export type ViewHoverIntent = typeof ViewHoverIntent.Type;

/**
 * A text field the host keeps under `id`, so what is typed in it outlives a render and the view
 * that showed it. It is one line tall and grows a line at a time with its text, up to `maxLines`
 * when given, then scrolls. Return calls `onSubmit` with the typed `text` and empties the field.
 * Shift+Return starts a new line in a multiline field. With `breakOnReturn`, Return does too and
 * only primary+Return submits. With `onHistory`, Up and Down send
 * `step` of -1 and 1. In a single-line field Shift+Return also steps back, and Return steps
 * forward without clearing the field when there is no `onSubmit`. A blank field calls
 * `onSubmitBlank` when given. Both submit events include `primary`, true while the primary modifier
 * is held. `onChange` reports edits and `onEscape` runs when Escape is pressed in the field. With
 * `keepText`, Return and primary+Return submit without clearing the field. Change `valueVersion`
 * to replace the field's text with `value` and place the caret at the end. With `onBackspace`,
 * Backspace at the end of an empty field (or after a trailing `/` when `backspaceBoundary` is
 * set) calls `onBackspace` instead of editing. With `autoFocus`, the field takes focus the first
 * time it shows. Change `focusRequest` to focus an existing field without replacing it or
 * resetting the text. With `pasteFiles`, pasting files or an image into the field stages them
 * and calls `onPasteFiles` with `{ count }` or `{ error }`, leaving plain-text paste unchanged.
 * With `secure`, what is typed is hidden, can't be copied and is forgotten with the field.
 */
export const ViewTextField = Schema.Struct({
  id: Schema.NonEmptyString,
  placeholder: Schema.String,
  maxLines: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  autoFocus: Schema.optionalKey(Schema.Boolean),
  focusRequest: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  keepText: Schema.optionalKey(Schema.Boolean),
  value: Schema.optionalKey(Schema.String),
  valueVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  backspaceBoundary: Schema.optionalKey(Schema.Boolean),
  breakOnReturn: Schema.optionalKey(Schema.Boolean),
  pasteFiles: Schema.optionalKey(Schema.Boolean),
  secure: Schema.optionalKey(Schema.Boolean),
});
export type ViewTextField = typeof ViewTextField.Type;

/** Sends the text field `field` when its single child is pressed, as Return in it does, and focuses the field. */
export const ViewSubmitField = Schema.Struct({
  field: Schema.NonEmptyString,
});
export type ViewSubmitField = typeof ViewSubmitField.Type;

/**
 * Shows the first of three children when the field is blank, the second when filled and
 * the third when filled with the primary modifier held. Set `filled` for non-text input.
 */
export const ViewFieldAction = Schema.Struct({
  field: Schema.NonEmptyString,
  filled: Schema.optionalKey(Schema.Boolean),
});
export type ViewFieldAction = typeof ViewFieldAction.Type;

/**
 * Opens the system file picker when its child is pressed. `onPick` receives the number of
 * selected files as `count` or an `error` message. Cancelling leaves the field unchanged.
 */
export const ViewPickFiles = Schema.Struct({});
export type ViewPickFiles = typeof ViewPickFiles.Type;

/**
 * Accepts files dropped onto its single child from another application. `onDrop` receives the
 * number of dropped files as `count` or an `error` message, matching `ViewPickFiles`. `onHover`
 * receives `{ active }` as a file drag enters or leaves the target.
 */
export const ViewDropFiles = Schema.Struct({});
export type ViewDropFiles = typeof ViewDropFiles.Type;

/**
 * Opens the system folder picker when its child is pressed. `onPick` receives the absolute
 * path as `folder` or an `error` message. Cancelling does not invoke the callback.
 */
export const ViewPickFolder = Schema.Struct({});
export type ViewPickFolder = typeof ViewPickFolder.Type;

/** Opens an absolute local directory in the system file manager on an explicit child press. */
export const ViewOpenFolder = Schema.Struct({
  folder: Schema.String,
});
export type ViewOpenFolder = typeof ViewOpenFolder.Type;

/** Wraps a single text child, breaking inside a word only if it cannot fit on a line. */
export const ViewWrapAnywhere = Schema.Struct({});
export type ViewWrapAnywhere = typeof ViewWrapAnywhere.Type;

/**
 * Copies `text` to the clipboard after the child's own press. The optional `onCopied` handler
 * runs only when the clipboard accepts the text.
 */
export const ViewCopyText = Schema.Struct({
  text: Schema.String,
});
export type ViewCopyText = typeof ViewCopyText.Type;

/**
 * Says which shortcut commands its single child's view handles while it is on screen. The app
 * finds the command a key is bound to in `shortcuts.list` and calls `onPress` of the newest
 * view on screen that names it, with `{ command, index, available }`: the place of the command
 * in `commands` and every command some view on screen handles. A command given as
 * `{ id, copy }` copies its text and calls nothing.
 *
 * `context` names conditions a rule's `when` can test: `true` holds while the child is on
 * screen, a string only while focus is inside the element with that key.
 *
 * While a modal is open, the views behind it hear no key but Escape. One inside the modal
 * gives itself a `key`, and hears its commands while focus is inside its child.
 *
 * With `focus`, `keys` are plain characters instead: `onPress` gets `{ index }` when one is
 * typed while the element keyed `focus` has focus, which it takes when it appears.
 *
 * Without `focus`, `keys` are chords such as `mod+e`, the form from before commands: `onPress`
 * gets `{ index }` when one is pressed that no command a view on screen handles is bound to.
 */
export const ViewShortcuts = Schema.Struct({
  commands: Schema.optional(
    Schema.Array(
      Schema.Union([Schema.String, Schema.Struct({ id: Schema.String, copy: Schema.String })]),
    ),
  ),
  context: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.Literal(true), Schema.String])),
  ),
  keys: Schema.optional(Schema.Array(Schema.String)),
  focus: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
});
export type ViewShortcuts = typeof ViewShortcuts.Type;

/**
 * Hands the next key pressed to `onRecord` as `{ key }`, spelled as a shortcut rule spells it
 * (`mod+shift+k`), while its single child, the element keyed `focus`, has focus. Escape or
 * losing focus calls `onCancel` and Backspace `onClear`.
 */
export const ViewShortcutRecorder = Schema.Struct({
  focus: Schema.String,
});
export type ViewShortcutRecorder = typeof ViewShortcutRecorder.Type;

/**
 * Lets its single child be dragged up and down a list of rows `pitch` points apart, or moved a
 * row at a time with Alt+Up and Alt+Down. `onMove` is called with `phase` `move` and the rows
 * moved so far in `steps`, then `drop`, or `cancel` when Escape ends the drag.
 */
export const ViewDragHandle = Schema.Struct({
  pitch: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export type ViewDragHandle = typeof ViewDragHandle.Type;
