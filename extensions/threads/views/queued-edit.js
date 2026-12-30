const attachments = require("./attachments");

/** The queued message each thread's composer holds in place of its own draft. */
const edits = new Map();
let opened = 0;

const filesOf = (entry) => entry.message?.attachments ?? [];
const contentOf = (entry) => JSON.stringify([entry.text, filesOf(entry).map(({ id }) => id)]);

function filesChanged(edit) {
  return attachments.ids(edit.files).join() !== edit.original.join();
}

const isDirty = (edit) => edit.text !== edit.base || filesChanged(edit);

function begin(threadId, entry) {
  end(threadId);
  const edit = {
    runId: entry.runId,
    field: "queued-edit-" + ++opened,
    files: attachments.queuedKey(entry.runId),
    base: entry.text,
    text: entry.text,
    original: filesOf(entry).map(({ id }) => id),
    content: contentOf(entry),
    changed: false,
    left: false,
    sent: null,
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
  if (!entry) {
    if (edit.saved) return "saved";
    if (edit.sent) return null;
    if (!isDirty(edit)) return "gone";
    edit.left = true;
    attachments.release(edit.files);
    return null;
  }
  const content = contentOf(entry);
  if (content === edit.content) return null;
  if (edit.saved || entry.text === edit.tried?.text) return "saved";
  edit.content = content;
  if (isDirty(edit)) edit.changed = true;
  else begin(threadId, entry);
  return null;
}

/** What to save as `text` and the files, or null when that is what the message already says. */
function changes(threadId, text) {
  const edit = edits.get(threadId);
  const files = attachments.ids(edit.files, text);
  const refiled = files.join() !== edit.original.join();
  if (text === edit.base.trim() && !refiled) return null;
  return { runId: edit.runId, text, ...(refiled ? { attachments: files } : {}) };
}

function sending(threadId, input) {
  Object.assign(edits.get(threadId), { sent: input, tried: input });
}

function settle(threadId, failed) {
  const edit = edits.get(threadId);
  if (!edit?.sent) return;
  if (failed) edit.sent = null;
  else edit.saved = true;
}

module.exports = {
  begin,
  changes,
  end,
  follow,
  isDirty,
  of: (threadId) => edits.get(threadId),
  sending,
  settle,
  /** Whose files the composer of `threadId` takes. */
  filesKey: (threadId) => edits.get(threadId)?.files ?? threadId,
};
