const ui = require("@rune/ui");

/** The props that name an element, or a list, by its key. */
const KEYS = [
  "key",
  "id",
  "matched",
  "list",
  "anchor",
  "focusReturn",
  "focusId",
  "focus",
  "follow",
  "downTo",
  "submenu",
  "keepOnScreen",
  "within",
  "target",
  "field",
  "active",
  "highlightKey",
];

/** A side chat is on screen with its thread, so each key without a thread's id gets one of its own. */
function apart(props) {
  let next = props;
  for (const name of KEYS) {
    const key = props[name];
    if (typeof key !== "string" || !key || key.includes("thread:")) continue;
    if (next === props) next = { ...props };
    next[name] = "side/" + key;
  }
  return next;
}

const isProps = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

for (const [name, make] of Object.entries(ui))
  module.exports[name] =
    typeof make === "function"
      ? (...args) => make(...args.map((value) => (isProps(value) ? apart(value) : value)))
      : make;
