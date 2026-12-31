const previews = require("@unblock/drafts");

const UNDO_LASTS = 8_000;

const entries = new Map();
/** What the thread view holds for a composer besides its text: files, and messages on their way. */
const held = new Map();
let open = null;
/** What the open draft's row said when it opened. Typing leaves the row alone until another opens. */
let arrived = null;
let discarded = null;
let undoTimer;

function files(id) {
  return held.get(id)?.files ?? 0;
}

function titleOf(id, texts = previews()) {
  const count = files(id);
  return (
    texts[id] ||
    held.get(id)?.text?.trim() ||
    (count ? count + (count === 1 ? " attachment" : " attachments") : null)
  );
}

/** A draft saved before drafts had records names its project and group in its id. */
function fromId(id) {
  if (id.startsWith("new@")) return { projectId: id.slice(4), groupId: null };
  if (id.startsWith("new-group@")) {
    const [projectId, groupId] = JSON.parse(id.slice(10));
    return { projectId, groupId };
  }
  return { projectId: null, groupId: null };
}

function adopt() {
  for (const id of new Set([...Object.keys(previews()), ...held.keys()]))
    if (/^new(@|-|$)/.test(id) && !entries.has(id) && discarded?.id !== id)
      entries.set(id, { ...fromId(id), detached: false, createdAt: 0 });
}

function show(id) {
  open = id;
  arrived = titleOf(id);
}

function newId() {
  const texts = previews();
  const taken = (id) => entries.has(id) || held.has(id) || id in texts || discarded?.id === id;
  if (!taken("new")) return "new";
  let at = Date.now();
  while (taken("new-" + at.toString(36))) at++;
  return "new-" + at.toString(36);
}

function forget() {
  clearTimeout(undoTimer);
  discarded = null;
}

module.exports = {
  get: (id) => entries.get(id),
  current: () => open,
  isEmpty: (id) => !titleOf(id),
  /** Opens an empty draft: the one nothing was written in yet, or a new one. */
  start(place) {
    const texts = previews();
    const empty = (id) => !titleOf(id, texts);
    const id =
      open && entries.has(open) && empty(open)
        ? open
        : ([...entries.keys()].find(empty) ?? newId());
    entries.set(id, { ...place, createdAt: Date.now() });
    show(id);
    return id;
  },
  show,
  leave() {
    open = arrived = null;
  },
  place(place) {
    if (entries.has(open)) Object.assign(entries.get(open), place);
  },
  /** The draft with something in it that was left in this project and group. */
  left(projectId, groupId) {
    for (const [id, entry] of entries)
      if (entry.projectId === projectId && entry.groupId === groupId && titleOf(id)) return id;
  },
  hold(id, what) {
    if (what) held.set(id, what);
    else held.delete(id);
    adopt();
  },
  restore(saved) {
    for (const { id, projectId, groupId, detached, createdAt } of Array.isArray(saved) ? saved : [])
      if (typeof id === "string" && !entries.has(id))
        entries.set(id, {
          projectId: projectId ?? null,
          groupId: groupId ?? null,
          detached: detached === true,
          createdAt: Number(createdAt) || 0,
        });
    adopt();
  },
  snapshot() {
    const texts = previews();
    return [...entries]
      .filter(([id]) => id === open || titleOf(id, texts))
      .map(([id, entry]) => ({ id, ...entry }));
  },
  /** The unsent drafts, newest first. */
  list() {
    const texts = previews();
    return [...entries]
      .map(([id, { projectId, createdAt }]) => ({
        id,
        projectId,
        createdAt,
        title: id === open ? arrived : titleOf(id, texts),
      }))
      .filter(({ title }) => title)
      .toSorted((a, b) => b.createdAt - a.createdAt);
  },
  /** The composers that hold something unsent. */
  written: () => [...new Set([...Object.keys(previews()), ...held.keys()])],
  /** Which of `threads` have something unsent in their composer, apart from the open one. */
  unsent(threads, selection) {
    const texts = previews();
    return new Set(
      [...Object.keys(texts), ...held.keys()].filter(
        (id) => id !== selection && threads.has(id) && (texts[id] || files(id)),
      ),
    );
  },
  discard(id) {
    forget();
    discarded = { id, entry: entries.get(id) };
    undoTimer = setTimeout(forget, UNDO_LASTS);
    entries.delete(id);
  },
  discarded: () => discarded,
  undo() {
    const { id, entry } = discarded;
    entries.set(id, entry);
    forget();
  },
  forget,
};
