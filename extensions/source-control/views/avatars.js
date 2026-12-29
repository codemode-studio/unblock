const kept = new Map();
const asked = new Map();

/** The picture at `url` once the kernel has read it, which it is asked for the first time. */
function pictureAt(call, url) {
  if (!url) return undefined;
  if (!kept.has(url)) {
    kept.set(url, null);
    asked.set(call("command.invoke", "source-control.avatar", { url }), url);
  }
  return kept.get(url) ?? undefined;
}

/** Whether `frame` answered for a picture. */
function receive(frame) {
  const url = asked.get(frame.id);
  if (!url) return false;
  asked.delete(frame.id);
  kept.set(url, frame.result?.image ?? null);
  return true;
}

function offline() {
  asked.clear();
  for (const [url, picture] of kept) if (!picture) kept.delete(url);
}

module.exports = { pictureAt, receive, offline };
