const read = require("@unblock/readPicked");
const chunk = require("@unblock/pickedChunk");
const { reason, interrupted } = require("./rpc");
const chunkSize = 160 * 1024;
const files = new Map();
let batch;
let connection = 0;
const errors = new Map();
const checks = new Map();
const missingFiles = new Map();

function pendingFiles(list) {
  return list
    .filter((file) => typeof file?.id === "string" && file.id && typeof file.name === "string")
    .slice(0, 100)
    .map(({ id, name }) => ({ id, name, pending: true }));
}

function markMissing(threadId, name) {
  const names = missingFiles.get(threadId) ?? [];
  names.push(name);
  missingFiles.set(threadId, names);
}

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
  const check = checks.get(frame.id);
  if (check) {
    checks.delete(frame.id);
    const { threadId, file } = check;
    const failure = frame.error?.data?.[0]?.error?._tag ?? frame.error?._tag;
    if (interrupted(frame.error) || failure === "KernelStopping") return true;
    if (failure === "ConnectionBusy" && !file.retried) {
      file.key = null;
      file.retried = true;
      return true;
    }
    const list = files.get(threadId);
    const index = list?.indexOf(file) ?? -1;
    if (index < 0) return true;
    const saved = frame.result?.attachment;
    if (!frame.error && saved?.id === file.id && saved.name === file.name) {
      list[index] = { ...saved, path: frame.result.path };
    } else {
      list.splice(index, 1);
      markMissing(threadId, file.name);
    }
    return true;
  }
  if (!batch?.key || frame.id !== batch.key) return false;
  if (frame.error) {
    fail(batch.threadId, reason(frame.error, "Unable to attach the file. Choose it again."));
    return true;
  }
  const { attachment, attachmentId, missing, path } = frame.result;
  if (attachment) {
    const list = files.get(batch.threadId) ?? [];
    const lost = missingFiles.get(batch.threadId);
    if (lost) {
      const index = lost.indexOf(attachment.name);
      if (index >= 0) lost.splice(index, 1);
      else if (lost.includes("")) lost.splice(lost.indexOf(""), 1);
      if (!lost.length) missingFiles.delete(batch.threadId);
    }
    list.push({ ...attachment, path });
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
  snapshot() {
    const result = [];
    const ids = new Set([...files.keys(), ...missingFiles.keys()]);
    if (batch) ids.add(batch.threadId);
    for (const threadId of ids) {
      const list = files.get(threadId) ?? [];
      const missing = [...(missingFiles.get(threadId) ?? [])];
      if (batch?.threadId === threadId) missing.push("");
      if (list.length || missing.length)
        result.push({ threadId, list: list.map(({ id, name }) => ({ id, name })), missing });
    }
    return result;
  },
  load(entries) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry?.threadId !== "string" || !entry.threadId) continue;
      if (Array.isArray(entry.list)) files.set(entry.threadId, pendingFiles(entry.list));
      if (Array.isArray(entry.missing))
        for (const name of entry.missing)
          if (typeof name === "string") markMissing(entry.threadId, name);
    }
  },
  requireFiles(threadId, names) {
    missingFiles.set(threadId, [...names]);
  },
  dismissMissing: (threadId) => missingFiles.delete(threadId),
  dismiss: (threadId) => errors.delete(threadId),
  controls(threadId, call, busy, unavailable = busy) {
    const source = connection;
    const list = files.get(threadId) ?? [];
    const uploading = batch?.threadId === threadId;
    const pending = list.filter((file) => file.pending);
    if (!busy) {
      for (const file of pending) {
        if (file.key) continue;
        file.key = call("command.invoke", "threads.attachmentFinish", { attachmentId: file.id });
        checks.set(file.key, { threadId, file });
      }
    }
    const locked = busy || uploading || pending.length > 0;
    const lost = missingFiles.get(threadId);
    return {
      busy: locked || !!lost,
      uploading,
      attachments: list,
      removeAttachment: locked ? undefined : (index) => list.splice(index, 1),
      attachmentError:
        errors.get(threadId) ??
        (lost ? "Attach " + (lost.filter(Boolean).join(", ") || "the files") + " again." : null),
      dismissAttachmentError: () => {
        errors.delete(threadId);
        missingFiles.delete(threadId);
      },
      pick:
        unavailable || batch
          ? undefined
          : (result) => {
              if (source !== connection || batch) return;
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
  /** Lets go of what the draft held, in the shape `load` takes back. */
  discard(threadId) {
    const kept = module.exports.snapshot().filter((entry) => entry.threadId === threadId);
    if (batch?.threadId === threadId) clear();
    files.delete(threadId);
    missingFiles.delete(threadId);
    errors.delete(threadId);
    return kept;
  },
  take(threadId) {
    errors.delete(threadId);
    const list = files.get(threadId);
    files.delete(threadId);
    return list;
  },
  restore({ threadId, attachments }) {
    if (attachments?.length) files.set(threadId, [...attachments, ...(files.get(threadId) ?? [])]);
  },
  offline() {
    connection++;
    checks.clear();
    if (batch) markMissing(batch.threadId, "");
    for (const [id, list] of files) files.set(id, pendingFiles(list));
    clear();
  },
};
