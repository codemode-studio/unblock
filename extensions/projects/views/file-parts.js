/** How often a file may change while it is read before the reader is told. */
const CHANGES_MOST = 5;

/**
 * A file read through `ask` a part at a time, from the start: `more` asks for the next part, unless
 * there is none or it was asked for. When the file turns out to have changed since the part before,
 * it is read from the start again as far as it had come, and shows as it was until then.
 */
module.exports = function readFile(ask) {
  const file = {};
  let changes = 0;

  function start(until) {
    ask(file, {}, (first) => grow(first, until));
  }

  /** Reads on from `read`, all there is of the file so far, and shows it once it reaches `until`. */
  function grow(read, until) {
    if (read.nextOffset && read.nextOffset <= until) return next(read, until);
    changes = 0;
    Object.assign(file, { nextOffset: undefined, contents: undefined }, read);
    file.inParts ||= read.truncated;
  }

  function next(read, until) {
    ask(file, { offset: read.nextOffset }, (part) => {
      if (part.modifiedAt === read.modifiedAt && part.byteLength === read.byteLength)
        return grow({ ...part, contents: read.contents + part.contents }, until);
      if (++changes < CHANGES_MOST) return start(Math.max(until, read.nextOffset));
      changes = 0;
      file.error = "This file keeps changing.";
      file.retry = () => start(Math.max(until, read.nextOffset));
    });
  }

  file.more = () => {
    if (file.requestId || file.error || !file.nextOffset) return false;
    next(file, 0);
    return true;
  };
  file.reload = () => {
    file.loaded = false;
    start(0);
  };
  start(0);
  return file;
};
