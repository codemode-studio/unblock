const read = require("@unblock/readPicked");
const chunk = require("@unblock/pickedChunk");
const { reason } = require("./rpc");
const chunkSize = 160 * 1024;
const files = new Map();
let batch;
const errors = new Map();

function clear() {
  batch = null;
  chunk();
}

function fail(threadId, message) {
  errors.set(threadId, message);
  clear();
}

function advance(next) {
  if (++next.index === next.count) return clear();
  next.key = null;
  start(next);
}

async function start(next) {
  try {
    const info = await read(next.index);
    if (next !== batch) return;
    next.key = next.call("command.invoke", "threads.attachmentBegin", info);
  } catch (e) {
    if (next !== batch) return;
    errors.set(next.threadId, e.message ?? "Choose the file again.");
    advance(next);
  }
}

function receive(frame) {
  if (!batch?.key || frame.id !== batch.key) return false;
  if (frame.error) {
    fail(batch.threadId, reason(frame.error, "Unable to attach the file. Choose it again."));
    return true;
  }
  const { attachment, attachmentId, missing } = frame.result;
  if (attachment) {
    const list = files.get(batch.threadId) ?? [];
    list.push(attachment);
    files.set(batch.threadId, list);
    advance(batch);
  } else {
    if (attachmentId) {
      batch.attachmentId = attachmentId;
      batch.missing = missing;
    }
    const index = batch.missing.shift();
    const input = { attachmentId: batch.attachmentId };
    batch.key =
      index === undefined
        ? batch.call("command.invoke", "threads.attachmentFinish", input)
        : batch.call("command.invoke", "threads.attachmentChunk", {
            ...input,
            index,
            data: chunk(index * chunkSize, chunkSize),
          });
  }
  return true;
}

module.exports = {
  receive,
  dismiss: (threadId) => errors.delete(threadId),
  controls(threadId, call, busy) {
    const list = files.get(threadId) ?? [];
    const uploading = batch?.threadId === threadId;
    const locked = busy || uploading;
    return {
      busy: locked,
      uploading,
      attachments: list,
      removeAttachment: locked ? undefined : (index) => list.splice(index, 1),
      attachmentError: errors.get(threadId),
      dismissAttachmentError: () => errors.delete(threadId),
      pick:
        busy || batch
          ? undefined
          : (result) => {
              if (result.error) return fail(threadId, result.error);
              if (!result.count) return;
              if (result.count + list.length > 100)
                return fail(threadId, "Attach up to 100 files per message.");
              errors.delete(threadId);
              batch = { threadId, call, count: result.count, index: 0 };
              start(batch);
            },
    };
  },
  take(threadId) {
    errors.delete(threadId);
    const list = files.get(threadId);
    files.delete(threadId);
    return list;
  },
  restore({ threadId, attachments }) {
    if (attachments?.length) files.set(threadId, [...attachments]);
  },
  offline() {
    const message = "Connection lost. Attach the files again.";
    if (batch) errors.set(batch.threadId, message);
    for (const [id, list] of files) if (list.length) errors.set(id, message);
    files.clear();
    clear();
  },
};
