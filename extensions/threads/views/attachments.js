const read = require("@unblock/readPicked");
const chunk = require("@unblock/pickedChunk");
const release = require("@unblock/releasePicked");
const { reason, interrupted } = require("./rpc");
const pageNotes = require("./page-notes");

const chunkSize = 160 * 1024;
const MOST = 100;
/** An upload shorter than this never shows as one, so its tile doesn't change as it appears. */
const SLOW_MS = 400;

/**
 * The files of each message being written. One with a `pick` is still the window's to read: it
 * waits, uploads or has failed. One that is `pending` was uploaded before a restart, and is checked.
 * One that is `held` belongs to the queued message being edited.
 */
const files = new Map();
/** The files each message lost with their bytes, by name. */
const missingFiles = new Map();
const errors = new Map();
const checks = new Map();
/** How to reach the machine each message goes to, while it can be reached. */
const calls = new Map();
/** The upload on its way. The window reads one file at a time. */
let current = null;

/** Files of a queued message being edited are kept apart from every draft, and until it closes. */
const QUEUED = "queued:";

const listOf = (threadId) => files.get(threadId) ?? [];
const waits = (file) => file.pick && !file.failed;

function pendingFiles(list) {
  return list
    .filter((file) => typeof file?.id === "string" && file.id && typeof file.name === "string")
    .slice(0, MOST)
    .map(({ id, name }) => ({ id, name, pending: true }));
}

function markMissing(threadId, name) {
  const names = missingFiles.get(threadId) ?? [];
  names.push(name);
  missingFiles.set(threadId, names);
}

function drop(threadId, file) {
  const list = listOf(threadId);
  const index = list.indexOf(file);
  if (index >= 0) list.splice(index, 1);
  if (file.pick) release(file.pick);
  if (current?.file !== file) return;
  current = null;
  next();
}

const two = (value) => String(value).padStart(2, "0");

function stamped({ name, pasted }) {
  if (!pasted) return name;
  const now = new Date();
  const parts = [now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes()];
  const at = [now.getFullYear(), ...parts.map(two), two(now.getSeconds())].join("-");
  return name.replace(/(\.\w+)$/, "-" + at + "$1");
}

function next() {
  if (current) return;
  for (const [threadId, list] of files) {
    const call = calls.get(threadId);
    const file = call && list.find(waits);
    if (file) return start({ threadId, file, call });
  }
}

function fail(upload, message) {
  if (upload !== current) return;
  upload.file.failed = message;
  current = null;
  next();
}

const notAttached = ({ name }, why) => `${name} wasn’t attached. ${why}`;

/** Sends one file. One that can't be read is let go of, since trying again would end the same. */
async function start(upload) {
  current = upload;
  const { file } = upload;
  setTimeout(() => {
    if (current === upload) file.slow = true;
  }, SLOW_MS);
  try {
    const info = await read(file.pick);
    if (upload !== current) return;
    upload.key = upload.call("command.invoke", "threads.attachmentBegin", {
      ...info,
      name: file.name,
    });
  } catch (e) {
    if (upload !== current) return;
    errors.set(upload.threadId, notAttached(file, e.message ?? "Choose it again."));
    drop(upload.threadId, file);
  }
}

function checked(frame, { threadId, file }) {
  const failure = frame.error?.data?.[0]?.error?._tag ?? frame.error?._tag;
  if (interrupted(frame.error) || failure === "KernelStopping") return;
  if (failure === "ConnectionBusy" && !file.retried) {
    file.key = null;
    file.retried = true;
    return;
  }
  const list = files.get(threadId);
  const index = list?.indexOf(file) ?? -1;
  if (index < 0) return;
  const saved = frame.result?.attachment;
  if (!frame.error && saved?.id === file.id && saved.name === file.name) {
    list[index] = { ...saved, path: frame.result.path };
  } else {
    list.splice(index, 1);
    markMissing(threadId, file.name);
  }
}

function uploaded({ threadId, file }, { attachment, path }) {
  const lost = missingFiles.get(threadId);
  const found = lost?.indexOf(attachment.name) ?? -1;
  if (found >= 0) lost.splice(found, 1);
  if (lost && !lost.length) missingFiles.delete(threadId);
  const list = listOf(threadId);
  list[list.indexOf(file)] = { ...attachment, path };
  release(file.pick);
  current = null;
  next();
}

function receive(frame) {
  const check = checks.get(frame.id);
  if (check) {
    checks.delete(frame.id);
    checked(frame, check);
    return true;
  }
  const upload = current;
  if (!upload?.key || frame.id !== upload.key) return false;
  if (frame.error) {
    if (interrupted(frame.error)) current = null;
    else fail(upload, reason(frame.error, "The upload failed."));
    return true;
  }
  const { attachment, attachmentId, missing } = frame.result;
  if (attachment) {
    uploaded(upload, frame.result);
    return true;
  }
  if (attachmentId) {
    upload.attachmentId = attachmentId;
    upload.missing = missing;
    upload.total = missing.length;
  }
  upload.file.sent = 1 - upload.missing.length / Math.max(1, upload.total);
  const index = upload.missing.shift();
  const input = { attachmentId: upload.attachmentId };
  upload.key =
    index === undefined
      ? upload.call("command.invoke", "threads.attachmentFinish", input)
      : upload.call("command.invoke", "threads.attachmentChunk", {
          ...input,
          index,
          data: chunk(index * chunkSize, chunkSize),
        });
  return true;
}

function sentWith(list, text) {
  const noted = pageNotes.picturesIn(text);
  return list.filter(({ name }) => !pageNotes.isPicture(name) || noted.has(name));
}

function failedOf(list) {
  const failed = list.filter((file) => file.failed);
  if (failed.length > 1) return failed.length + " files weren’t attached.";
  return failed.length ? notAttached(failed[0], failed[0].failed) : null;
}

module.exports = {
  receive,
  pending: pendingFiles,
  snapshot() {
    const result = [];
    for (const threadId of new Set([...files.keys(), ...missingFiles.keys()])) {
      if (threadId.startsWith(QUEUED)) continue;
      const all = listOf(threadId);
      const list = all.filter((file) => !file.pick).map(({ id, name }) => ({ id, name }));
      const missing = [
        ...(missingFiles.get(threadId) ?? []),
        ...all.filter((file) => file.pick).map(({ name }) => name),
      ];
      if (list.length || missing.length) result.push({ threadId, list, missing });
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
    const list = listOf(threadId);
    if (unavailable) calls.delete(threadId);
    else {
      calls.set(threadId, call);
      next();
    }
    if (!busy) {
      for (const file of list) {
        if (!file.pending || file.key) continue;
        file.key = call("command.invoke", "threads.attachmentFinish", { attachmentId: file.id });
        checks.set(file.key, { threadId, file });
      }
    }
    const uploading = list.some(waits);
    const checking = list.some((file) => file.pending);
    const lost = missingFiles.get(threadId);
    // A page note in the text stands for its picture, which shows itself only to be tried again.
    const shown = list.filter(
      (file) => file.failed || ((!waits(file) || file.slow) && !pageNotes.isPicture(file.name)),
    );
    return {
      busy: busy || uploading || checking || !!lost || list.some((file) => file.failed),
      uploading,
      attachments: shown,
      removeAttachment: busy ? undefined : (index) => drop(threadId, shown[index]),
      retryAttachment: unavailable
        ? undefined
        : (index) => {
            shown[index].failed = null;
            next();
          },
      attachmentError:
        errors.get(threadId) ??
        failedOf(list) ??
        (lost ? "Attach " + (lost.filter(Boolean).join(", ") || "the files") + " again." : null),
      dismissAttachmentError: () => {
        errors.delete(threadId);
        missingFiles.delete(threadId);
        for (const file of list.filter((each) => each.failed)) drop(threadId, file);
      },
      pick:
        unavailable || uploading
          ? undefined
          : ({ error, files: picked = [] }) => {
              if (error) return errors.set(threadId, error);
              if (picked.length + list.length > MOST) {
                for (const { pick } of picked) release(pick);
                return errors.set(threadId, "Attach up to 100 files per message.");
              }
              errors.delete(threadId);
              for (const file of picked) list.push({ pick: file.pick, name: stamped(file) });
              files.set(threadId, list);
              next();
            },
    };
  },
  /** Lets go of what the draft held, in the shape `load` takes back. */
  discard(threadId) {
    const kept = module.exports.snapshot().filter((entry) => entry.threadId === threadId);
    for (const file of listOf(threadId).filter((each) => each.pick)) drop(threadId, file);
    files.delete(threadId);
    missingFiles.delete(threadId);
    errors.delete(threadId);
    return kept;
  },
  /** Keeps the files of the message `from` under `to`, with those that one has. */
  rename(from, to) {
    for (const entries of [files, missingFiles]) {
      const moved = entries.get(from);
      if (!moved) continue;
      entries.set(to, [...(entries.get(to) ?? []), ...moved]);
      entries.delete(from);
    }
    if (current?.threadId === from) current.threadId = to;
  },
  /** Adds the picture `file` of a page note under `name`. */
  attach(threadId, { pick }, name) {
    files.set(threadId, [...listOf(threadId), { pick, name }]);
    next();
  },
  /** The files to send with `text`, without the pictures of page notes taken out of it. */
  take(threadId, text) {
    errors.delete(threadId);
    const list = files.get(threadId);
    files.delete(threadId);
    return list && sentWith(list, text ?? "");
  },
  queuedKey: (runId) => QUEUED + runId,
  hold(key, list) {
    files.set(
      key,
      list.map((file) => ({ ...file, held: true })),
    );
  },
  /** Knows the files `sent` by the ids they are `stored` under in the queued message. */
  settle(key, sent, stored) {
    files.set(
      key,
      listOf(key).map((file) => {
        const index = sent.indexOf(file);
        return index < 0 ? file : { ...stored[index], held: true };
      }),
    );
  },
  /** Leaves the files a queued message took with it, and keeps those added to it since. */
  release(key) {
    files.set(
      key,
      listOf(key).filter((file) => !file.held),
    );
  },
  /** The files under `key`, only those that go with `text` when it is given. */
  of(key, text) {
    const list = listOf(key);
    return text === undefined ? list : sentWith(list, text);
  },
  restore({ threadId, attachments }) {
    if (attachments?.length) files.set(threadId, [...attachments, ...listOf(threadId)]);
  },
  /** Files the window still holds go up again once the machine answers. */
  offline() {
    checks.clear();
    calls.clear();
    current = null;
    for (const [id, list] of files)
      files.set(
        id,
        list.flatMap((file) => (file.pick || file.held ? [file] : pendingFiles([file]))),
      );
  },
};
