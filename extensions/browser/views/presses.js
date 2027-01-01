// The looks of a press and the keys follow T3 Code's recordings (pingdotgg/t3code, MIT).
const NAME = "__unblockPresses";
/** How long a press and the keys stay in the picture after they are let go. */
const PRESS_MS = 600;
const KEYS_MS = 900;

const KEYS = {
  Enter: "↵",
  Tab: "⇥",
  Backspace: "⌫",
  Delete: "⌦",
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  " ": "Space",
};
const HELD = { Control: "ctrlKey", Alt: "altKey", Shift: "shiftKey", Meta: "metaKey" };
const MAC = { Control: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };
const PC = { Control: "Ctrl", Alt: "Alt", Shift: "Shift", Meta: "Super" };

/** What is typed in a password field, or where the kind of field can't be told, stays out. */
function isPrivate() {
  let at = document.activeElement;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  return at?.localName === "iframe" || at?.localName.includes("-") || at?.type === "password";
}

function namesOf(event) {
  if (["Dead", "Process", "Unidentified", ""].includes(event.key)) return null;
  const mac = navigator.platform.startsWith("Mac");
  const held = Object.keys(HELD).filter((key) => event[HELD[key]] || event.key === key);
  const names = held.map((key) => (mac ? MAC : PC)[key]);
  if (!(event.key in HELD)) {
    names.push(KEYS[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key));
  }
  return names.join(mac ? "" : " + ");
}

/** How much is left of the `whole` time until something is gone, all while it is held. */
const left = (until, whole) =>
  until === null ? 1 : Math.max(0, until - performance.now()) / whole;

function watch() {
  const ended = new AbortController();
  let pointer = null;
  let press = null;
  let keys = null;
  const on = (type, heard) =>
    window.addEventListener(type, heard, {
      capture: true,
      passive: true,
      signal: ended.signal,
    });
  const at = ({ clientX: x, clientY: y }) => {
    pointer = { x, y };
    if (press && press.until === null) Object.assign(press, pointer);
  };
  on("pointermove", at);
  on("pointerdown", (event) => {
    at(event);
    press = { ...pointer, until: null };
  });
  for (const end of ["pointerup", "pointercancel"]) {
    on(end, (event) => {
      at(event);
      if (press) press.until = performance.now() + PRESS_MS;
    });
  }
  document.documentElement.addEventListener("pointerleave", () => (pointer = null), {
    signal: ended.signal,
  });
  on("keydown", (event) => {
    const text = isPrivate() ? null : namesOf(event);
    keys = text && { text, until: performance.now() + KEYS_MS };
  });
  return {
    end: () => ended.abort(),
    now() {
      if (press && !left(press.until, PRESS_MS)) press = null;
      if (keys && !left(keys.until, KEYS_MS)) keys = null;
      return {
        width: innerWidth,
        pointer,
        press: press && { x: press.x, y: press.y, left: left(press.until, PRESS_MS) },
        keys: keys?.text ?? null,
      };
    },
  };
}

/** Where the pointer of a page is and what is pressed in it, for a recording to draw. */
module.exports = (on) => {
  if (!on) {
    globalThis[NAME]?.end();
    delete globalThis[NAME];
    return null;
  }
  if (!globalThis[NAME]) {
    Object.defineProperty(globalThis, NAME, { value: watch(), configurable: true });
  }
  return globalThis[NAME].now();
};
