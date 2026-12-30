const attachments = require("./attachments");

/** The queued message each thread's composer holds in place of its own draft. */
const edits = new Map();
let opened = 0;

const idsOf = (files) => files.map((file) => file.id ?? file.pick);
const filesOf = (entry) => entry.message?.attachments ?? [];
const contentOf = (entry) => JSON.stringify([entry.text, idsOf(filesOf(entry))]);
const writtenIn = (edit) => JSON.stringify([edit.text, idsOf(attachments.of(edit.files))]);

const isDirty = (edit) => writtenIn(edit) !== JSON.stringify([edit.base, edit.original]);

/** Whether `entry` says what was last saved. A file that was added has a new id in it. */
function isSaved(entry, { original, tried }) {
  const files = filesOf(entry);
  return (
    tried?.text === entry.text &&
    tried.files.length === files.length &&
    tried.files.every(({ id, name }, index) =>
      original.includes(id) ? files[index].id === id : files[index].name === name,
    )
  );
}

function begin(threadId, entry) {
  end(threadId);
  const edit = {
    runId: entry.runId,
    field: "queued-edit-" + ++opened,
    files: attachments.queuedKey(entry.runId),
    base: entry.text,
    text: entry.text,
    wrap: entry.wrap,
    original: idsOf(filesOf(entry)),
    content: contentOf(entry),
    changed: false,
    left: false,
    sent: false,
    tried: null,
    saved: false,
  };
  attachments.hold(edit.files, filesOf(entry));
  edits.set(threadId, edit);
}

function end(threadId) {
  const edit = edits.get(threadId);
  if (!edit) return;
  attachments.discard(edit.files);
  edits.delete(threadId);
}

/** Follows the queue. Says how the edit ended, if it did: `saved`, or `gone` with nothing to keep. */
function follow(threadId, entries) {
  const edit = edits.get(threadId);
  if (!edit || edit.left) return null;
  const entry = entries.find(({ runId }) => runId === edit.runId);
  const untouched = edit.tried?.written === writtenIn(edit);
  if (!entry) {
    if (edit.saved && untouched) return "saved";
    if (edit.sent && !edit.saved) return null;
    if (!isDirty(edit)) return "gone";
    edit.left = true;
    attachments.release(edit.files);
    return null;
  }
  const content = contentOf(entry);
  if (content === edit.content) return null;
  const saved = isSaved(entry, edit);
  if ((saved || edit.saved) && untouched) return "saved";
  edit.content = content;
  if (saved) {
    const files = filesOf(entry);
    attachments.settle(edit.files, edit.tried.files, files);
    Object.assign(edit, { base: entry.text, original: idsOf(files), tried: null });
  } else if (isDirty(edit)) edit.changed = true;
  else begin(threadId, entry);
  if (saved || edit.saved) edit.sent = edit.saved = false;
  return null;
}

/** What to save as `typed` and the files, or null when that is what the message already says. */
function save(threadId, typed) {
  const edit = edits.get(threadId);
  const files = attachments.of(edit.files, typed);
  const ids = idsOf(files);
  const refiled = ids.join() !== edit.original.join();
  const retyped = typed !== edit.base.trim();
  if (!retyped && !refiled) return null;
  const text = retyped ? typed : edit.base;
  edit.sent = true;
  edit.tried = { text, files, written: writtenIn(edit) };
  return {
    runId: edit.runId,
    text: edit.wrap?.(text) ?? text,
    ...(refiled ? { attachments: ids } : {}),
  };
}

function settle(threadId, failed) {
  const edit = edits.get(threadId);
  if (!edit?.sent) return;
  if (failed) edit.sent = false;
  else edit.saved = true;
}

module.exports = {
  begin,
  end,
  follow,
  isDirty,
  of: (threadId) => edits.get(threadId),
  save,
  settle,
  /** Whose files the composer of `threadId` takes. */
  filesKey: (threadId) => edits.get(threadId)?.files ?? threadId,
};
