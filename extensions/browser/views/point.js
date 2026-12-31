const NAME = "__unblockPoint";
const DEEP = " >>> ";
/** Where a development build of each framework keeps what drew an element. */
const SVELTE = "__svelte_meta";
const VUE = "__vueParentComponent";
const VUE_NAME = "__name";
const VUE_FILE = "__file";
const REACT_SOURCE = "_debugSource";
const HTML_MOST = 800;
const CARD = { width: 320, height: 140 };

const STYLE = `
  :host { all: initial; position: fixed; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; background: none; overflow: visible; pointer-events: none; z-index: 2147483647 }
  .cover { position: absolute; inset: 0; cursor: crosshair; pointer-events: auto }
  .box { position: absolute; box-sizing: border-box; border: 1.5px solid var(--color); border-radius: 5px }
  .over, .active { background: color-mix(in srgb, var(--color) 14%, transparent) }
  .over { transition: all 90ms ease-out }
  .name { position: absolute; left: -1.5px; bottom: 100%; margin-bottom: 3px; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-radius: 4px; background: var(--color); color: var(--ink); font: 500 11px/18px ui-sans-serif, system-ui, sans-serif }
  .below { top: 100%; bottom: auto; margin: 3px 0 0 }
  button { all: unset; position: absolute; right: -10px; top: -10px; width: 20px; height: 20px; border-radius: 50%; background: var(--color); color: var(--ink); display: grid; place-items: center; cursor: pointer; pointer-events: auto }
  @media (prefers-reduced-motion: reduce) { .over { transition: none } }`;

const KINDS = {
  a: "link",
  button: "button",
  summary: "button",
  input: "field",
  textarea: "field",
  select: "field",
  img: "image",
  svg: "image",
  video: "video",
  iframe: "frame",
};

const flat = (text) => (text ?? "").replace(/\s+/g, " ").trim();

const short = (text, most) => (text.length > most ? text.slice(0, most - 1).trimEnd() + "…" : text);

function pathIn(scope, element) {
  const only = (selector) => scope.querySelectorAll(selector).length === 1;
  const steps = [];
  for (let at = element; at && at !== scope; at = at.parentElement) {
    const id = at.id && "#" + CSS.escape(at.id);
    if (id && only([id, ...steps].join(" > "))) return [id, ...steps].join(" > ");
    const tag = CSS.escape(at.localName);
    const same = [...(at.parentNode?.children ?? [])].filter((e) => e.localName === at.localName);
    steps.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(at) + 1})` : tag);
    if (only(steps.join(" > "))) break;
  }
  return steps.join(" > ");
}

function readMaker(element) {
  const svelte = element[SVELTE]?.loc;
  if (svelte) return { source: `${svelte.file}:${svelte.line}` };
  const vue = element[VUE]?.type;
  if (vue) return { component: vue[VUE_NAME] ?? vue.name, source: vue[VUE_FILE] };
  const fiber = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
  let component;
  let source;
  for (let at = element[fiber]; at && !(component && source); at = at.return) {
    const { type, [REACT_SOURCE]: from } = at;
    source ??= from && `${from.fileName}:${from.lineNumber}`;
    const made = type?.render ?? type?.type ?? type;
    const name = typeof made === "function" && (type.displayName ?? made.displayName ?? made.name);
    // A build for production leaves names of a letter or two.
    if (name && name.length > 2) component ??= name;
  }
  return { component, source };
}

/** The component that drew the element and the file it is in, as far as a development build says. */
function madeBy(element) {
  try {
    return readMaker(element);
  } catch {
    // A page can put anything on its elements.
    return {};
  }
}

function rectOf(element) {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

/** What to show of `size` pixels at `at` and some of what is around them, in a window of `room`. */
function around(at, size, least, room) {
  const from = Math.max(0, Math.min(at, room));
  const to = Math.max(from, Math.min(at + size, room));
  const shown = Math.min(room, Math.max(to - from, least));
  return [Math.max(0, Math.min((from + to - shown) / 2, room - shown)), shown];
}

/**
 * The element with what is around it, in the shape of the card a sent message shows it on. Each
 * side is a share of the window, so it fits a picture of the page at any zoom.
 */
function clipOf({ x, y, width, height }) {
  const wanted = Math.max(CARD.width, width + 48, ((height + 48) * CARD.width) / CARD.height);
  const [left, wide] = around(x, width, wanted, innerWidth);
  const [top, tall] = around(y, height, (wide * CARD.height) / CARD.width, innerHeight);
  return {
    x: left / innerWidth,
    y: top / innerHeight,
    width: wide / innerWidth,
    height: tall / innerHeight,
  };
}

const child = (tag, name, parent) => {
  const made = document.createElement(tag);
  made.className = name;
  parent.append(made);
  return made;
};

function place(box, element, room) {
  const { x, y, width, height } = element.getBoundingClientRect();
  box.style.left = x - room + "px";
  box.style.top = y - room + "px";
  box.style.width = width + 2 * room + "px";
  box.style.height = height + 2 * room + "px";
  return y;
}

function pencil() {
  const SVG = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(SVG, "svg");
  for (const [name, value] of Object.entries({
    width: 11,
    height: 11,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linejoin": "round",
  }))
    svg.setAttribute(name, value);
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", "m4 20 1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z");
  svg.append(path);
  return svg;
}

const goes = (overflow, by, at, most) =>
  /auto|scroll/.test(overflow) && by !== 0 && (by < 0 ? at > 0 : Math.ceil(at) < most);

function scrolls(element, { deltaX, deltaY }) {
  const { overflowX, overflowY } = getComputedStyle(element);
  const { scrollTop, scrollLeft, scrollHeight, scrollWidth, clientHeight, clientWidth } = element;
  return (
    goes(overflowY, deltaY, scrollTop, scrollHeight - clientHeight) ||
    goes(overflowX, deltaX, scrollLeft, scrollWidth - clientWidth)
  );
}

function selectorOf(element) {
  const scope = element.getRootNode();
  const path = pathIn(scope, element);
  return scope.host ? selectorOf(scope.host) + DEEP + path : path;
}

function found(selector) {
  let scope = document;
  let element = null;
  try {
    for (const path of selector.split(DEEP)) {
      element = scope?.querySelector(path) ?? null;
      scope = element?.shadowRoot;
    }
  } catch {
    return null;
  }
  return element;
}

function nameOf(element, component) {
  const tag = element.localName;
  const role = element.getAttribute("role");
  const button =
    role === "button" || /^(button|submit|reset)$/.test(tag === "input" && element.type);
  const kind = button ? "button" : (KINDS[tag] ?? (/^h[1-6]$/.test(tag) ? "heading" : null));
  const given = ["aria-label", "alt", "placeholder", "title"].map((name) =>
    element.getAttribute(name),
  );
  const text = flat(given.find(Boolean) ?? element.labels?.[0]?.innerText ?? element.innerText);
  if (kind) return text ? short(text, 40) + " " + kind : kind[0].toUpperCase() + kind.slice(1);
  if (!element.childElementCount && text) return short(text, 40);
  if (component) return short(component, 60);
  const [first] = element.classList;
  return short(tag + (element.id ? "#" + element.id : first ? "." + first : ""), 60);
}

function describe(element) {
  const { component, source } = madeBy(element);
  return {
    name: nameOf(element, component),
    selector: selectorOf(element),
    html: short(flat(element.outerHTML), HTML_MOST),
    component: component && String(component),
    source: source && String(source),
  };
}

/**
 * Lets a person point at what a page shows. It runs in the page itself, so all it says of the page
 * is the page's word. `wanted` is what to show from now on: `on` while a click picks an element,
 * `next` the id that one gets, `held` the element being commented on, `active` the one to bring
 * into view, and `notes` those that have a comment.
 */
module.exports = function point(wanted) {
  if (globalThis[NAME]) return globalThis[NAME].show(wanted);

  const host = document.createElement("div");
  host.setAttribute("popover", "manual");
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [sheet];

  const said = [];
  let waiting = null;
  let now = wanted;
  let over = null;
  let held = null;
  let shownActive = null;
  let drawing = 0;
  /** Each element pointed at, by its note's id. */
  const elements = new Map();

  function say(event) {
    if (waiting) waiting(event);
    else said.push(event);
    waiting = null;
  }

  function next() {
    if (said.length) return said.shift();
    return new Promise((resolve) => {
      waiting = resolve;
    });
  }

  /** The deepest element at a point. */
  function under(scope, x, y) {
    for (const element of scope.elementsFromPoint(x, y)) {
      if (element === host || !scope.contains(element)) continue;
      return (element.shadowRoot && under(element.shadowRoot, x, y)) ?? element;
    }
    return null;
  }

  /** What a person means at a point: a button and not its label, an icon and not its lines. */
  function meant(x, y) {
    const element = under(document, x, y);
    const icon = element?.closest("svg");
    return (
      element?.closest(icon ? "button, a, [role=button]" : "button, [role=button]") ??
      icon ??
      element
    );
  }

  const cover = child("div", "cover", root);
  const highlight = child("div", "box over", root);
  const label = child("div", "name", highlight);
  const frame = child("div", "box", root);
  const marks = new Map();

  function elementOf({ id, selector }) {
    const known = elements.get(id);
    if (known?.isConnected) return known;
    const element = found(selector);
    if (element) elements.set(id, element);
    return element;
  }

  /** Keeps to the top, also inside a dialog the page opens, which leaves nothing else to press. */
  function raise() {
    const parent =
      [...document.querySelectorAll("dialog:modal")].at(-1) ?? document.documentElement;
    if (host.parentNode === parent) return;
    parent.append(host);
    host.showPopover();
  }

  function draw() {
    drawing = 0;
    raise();
    // The page's own observer sees each change of the host, so it only changes with the theme.
    if (host.style.getPropertyValue("--color") !== now.color) {
      host.style.setProperty("--color", now.color);
      host.style.setProperty("--ink", now.ink);
    }
    cover.hidden = !now.on;
    if (!over?.isConnected || !now.on || held) over = null;
    highlight.hidden = !over;
    if (over) label.className = place(highlight, over, 3) < 28 ? "name below" : "name";
    if (held && !held.isConnected) held = null;
    frame.hidden = !held;
    if (held) place(frame, held, 3);
    const kept = new Set();
    for (const note of now.notes) {
      const element = elementOf(note);
      if (!element || element === held || !element.getClientRects().length) continue;
      kept.add(note.id);
      let mark = marks.get(note.id);
      if (!mark) {
        mark = child("div", "box", root);
        const edit = child("button", "", mark);
        edit.setAttribute("aria-label", "Edit comment");
        edit.append(pencil());
        edit.addEventListener("click", (event) => {
          if (event.isTrusted) hold(note.id, elements.get(note.id), "open");
        });
        marks.set(note.id, mark);
      }
      mark.className = note.id === now.active ? "box active" : "box";
      place(mark, element, 3);
    }
    for (const [id, mark] of marks) {
      if (kept.has(id)) continue;
      mark.remove();
      marks.delete(id);
    }
  }

  function redraw() {
    drawing ||= requestAnimationFrame(draw);
  }

  function hold(id, element, type) {
    if (!element) return;
    held = element;
    elements.set(id, element);
    draw();
    const rect = rectOf(element);
    say({ type, id, rect, clip: clipOf(rect), ...(type === "pick" ? describe(element) : {}) });
  }

  function move({ clientX, clientY, isTrusted }) {
    if (!isTrusted || !now.on || held) return;
    const element = meant(clientX, clientY);
    if (element === over) return;
    over = element;
    if (over) label.textContent = nameOf(over, madeBy(over).component);
    draw();
  }

  /** The cover takes the wheel, which belongs to what is under it. */
  function wheel(event) {
    if (event.ctrlKey) return;
    let at = under(document, event.clientX, event.clientY);
    while (at && !scrolls(at, event)) at = at.parentElement ?? at.getRootNode().host;
    if (!at || at === document.scrollingElement) return;
    event.preventDefault();
    at.scrollBy({ left: event.deltaX, top: event.deltaY, behavior: "instant" });
  }

  cover.addEventListener("pointermove", move);
  cover.addEventListener("pointerleave", () => {
    over = null;
    redraw();
  });
  cover.addEventListener("wheel", wheel, { passive: false });

  /** The app keeps each press for itself while `on`, and says here where it was. */
  function pick(x, y) {
    if (!now.on) return;
    const mark = root.elementFromPoint(x, y)?.closest("button")?.parentNode;
    const marked = mark && [...marks].find(([, drawn]) => drawn === mark);
    if (marked) hold(marked[0], elements.get(marked[0]), "open");
    else if (!held) hold(now.next, meant(x, y), "pick");
  }

  function key(event) {
    if (event.key !== "Escape" || !event.isTrusted || !now.on) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    say({ type: "escape" });
  }

  const changes = new MutationObserver(redraw);
  const sizes = new ResizeObserver(redraw);

  function show(to) {
    now = to;
    if (!to.on && !to.held && !to.notes.length) return stop();
    held = to.held ? (elements.get(to.held) ?? null) : null;
    draw();
    if (to.active && to.active !== shownActive) {
      const note = to.notes.find(({ id }) => id === to.active);
      const element = note && elementOf(note);
      element?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    shownActive = to.active;
  }

  function stop() {
    delete globalThis[NAME];
    cancelAnimationFrame(drawing);
    changes.disconnect();
    sizes.disconnect();
    removeEventListener("scroll", redraw, true);
    removeEventListener("keydown", key, true);
    host.remove();
    waiting?.(null);
  }

  changes.observe(document, { subtree: true, childList: true, attributes: true });
  sizes.observe(document.documentElement);
  addEventListener("scroll", redraw, true);
  addEventListener("keydown", key, true);
  Object.defineProperty(globalThis, NAME, { configurable: true, value: { show, next, pick } });
  show(wanted);
};
