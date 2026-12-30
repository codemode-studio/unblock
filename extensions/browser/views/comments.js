const act = require("@unblock/browser");
const release = require("@unblock/releasePicked");
const ui = require("./view");

/** A page that takes longer to be pictured than this has its comment go without. */
const PICTURE_MS = 4000;
const WIDTH = 300;

const newId = () =>
  Array.from({ length: 10 }, () => Math.floor(Math.random() * 36).toString(36)).join("");

/** Half of a pair of code units, which can't be in a link. */
const HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** What a page says of itself, which can be anything. */
const told = (text, most) =>
  typeof text === "string" && text ? text.slice(0, most).replace(HALF, "") : undefined;
const placed = (rect) =>
  Object.fromEntries(
    ["x", "y", "width", "height"].map((side) => [side, Number(rect?.[side]) || 0]),
  );

const pageOf = (url) => (url ?? "").split("#")[0];

/**
 * What a person says about parts of the page in the browser tab `tabId`, each a note in the text of
 * the composer beside it. `composer` holds those notes, or is null while there is none in view.
 */
module.exports = function comments(tabId) {
  let on = false;
  let next = newId();
  /** The note being written. One that is `done` only waits for its picture. */
  let open = null;

  function close() {
    if (open?.file) release(open.file.pick);
    open = null;
  }

  function finish(composer) {
    const { note, comment, file, done } = open;
    open.file = null;
    close();
    if (done === "send") on = false;
    composer.put({ ...note, comment: comment.trim() }, file, done === "send");
  }

  function save(composer, done = "save") {
    if (!open) return;
    open.done = done;
    if (!open.waits) finish(composer);
  }

  function pictured(composer, id, file) {
    if (open?.note.id !== id || !open.waits) return file && release(file.pick);
    open.waits = false;
    open.file = file;
    if (open.done) finish(composer);
  }

  function pick(composer, event, page) {
    const id = next;
    next = newId();
    const note = {
      id,
      ...page,
      name: told(event.name, 80) ?? "Part of the page",
      selector: told(event.selector, 1000),
      html: told(event.html, 1000),
      component: told(event.component, 100),
      source: told(event.source, 500),
    };
    open = { note, rect: placed(event.rect), comment: "", waits: true };
    act(tabId, "picture", { id, clip: placed(event.clip) });
    setTimeout(() => pictured(composer, id, null), PICTURE_MS);
  }

  function heard(composer, event, page) {
    if (event.type === "escape") on = false;
    else if (event.type === "picture") pictured(composer, event.id, event.file);
    else if (open) return;
    else if (event.type === "pick" && on) pick(composer, event, page);
    else if (event.type === "open") {
      const { at: _, ...note } = composer.notes.find(({ id }) => id === event.id) ?? {};
      if (note.id) open = { note, rect: placed(event.rect), comment: note.comment ?? "" };
    }
  }

  return {
    button(composer, shown) {
      if (!composer || !shown) {
        on = false;
        return null;
      }
      return ui.iconButton({
        key: "browser-comment",
        title: "Comment on the page",
        symbol: "point",
        pressed: on,
        onPress() {
          on = !on;
          if (on) act(tabId, "focus");
        },
      });
    },
    /** What the surface needs for the page to show the notes on it and be pointed at. */
    surface(composer, page) {
      if (!composer) return {};
      const notes = composer.notes
        .filter(({ url }) => pageOf(url) === pageOf(page.url))
        .map(({ id, selector }) => ({ id, selector: selector ?? "" }));
      const held = open?.note.id ?? null;
      if (!on && !held && !notes.length) return { onPoint: () => {} };
      return {
        point: JSON.stringify({ on, next, held, active: composer.editing, notes }),
        onPoint: ({ event }) => heard(composer, event, page),
      };
    },
    /** The box over the element being commented on. */
    editor(composer, zoom = 100) {
      if (!open || open.done || !composer) return [];
      const at = (length) => Math.round((length * zoom) / 100);
      const { rect, note } = open;
      return [
        ui.box({
          key: "browser-comment-at",
          pin: { left: at(rect.x), top: at(rect.y) },
          w: Math.max(1, at(rect.width)),
          h: Math.max(1, at(rect.height)),
        }),
        ui.anchored(
          {
            anchor: "browser-comment-at",
            side: "bottom",
            align: "start",
            gap: 10,
            onDismiss: () => save(composer),
          },
          [
            ui.commentBox({
              key: "page-comment",
              field: "page-comment-" + note.id,
              label: "Comment on " + note.name,
              width: WIDTH,
              text: open.comment,
              onText: (text) => {
                if (open) open.comment = text;
              },
              cancel: close,
              save: () => save(composer),
              send: () => save(composer, "send"),
            }),
          ],
        ),
      ];
    },
  };
};
