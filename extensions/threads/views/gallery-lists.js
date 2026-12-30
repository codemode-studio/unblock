const rpc = require("./rpc");

const PAGE = 200;
const PAGE_MOST = 500;
let versions = 0;

/**
 * One list, newest first, which `ask` reads a page at a time. Reading it again starts over and
 * goes as far as it had come, and only then takes the place of what it showed.
 */
function listOf(ask, query = "") {
  const list = { entries: null, error: null, moreError: null, version: ++versions, query };
  let key = null;
  let stale = false;
  let wanted = query;
  let cursor = null;
  let reading;

  function next() {
    const left = (reading.again ? (list.entries?.length ?? 0) : 0) - reading.entries.length;
    key = ask({
      limit: Math.min(PAGE_MOST, Math.max(PAGE, left)),
      ...(reading.query && { query: reading.query }),
      ...(reading.cursor && { cursor: reading.cursor }),
    });
  }

  function refresh() {
    stale = key != null;
    if (stale) return;
    reading = { entries: [], query: wanted, again: list.query === wanted };
    next();
  }

  function more() {
    if (key != null || !cursor || list.moreError) return false;
    reading = { entries: list.entries, query: list.query, cursor };
    next();
    return true;
  }

  function failed(error) {
    const first = !reading.cursor || reading.again;
    list[first ? "error" : "moreError"] = rpc.reason(
      error,
      "Could not list this thread's media and files.",
    );
  }

  return Object.assign(list, {
    refresh,
    more,
    retry() {
      list.moreError = null;
      more();
    },
    find(text) {
      if (text === wanted) return;
      wanted = text;
      refresh();
    },
    receive({ id, result, error }) {
      if (id !== key) return false;
      key = null;
      list.version = ++versions;
      if (reading.query !== wanted) stale = true;
      else if (error) failed(error);
      else {
        const seen = new Set(reading.entries.map(({ path }) => path));
        reading.entries = reading.entries.concat(
          result.media.filter(({ path }) => !seen.has(path)),
        );
        reading.cursor = result.nextCursor;
        if (reading.again && reading.cursor && reading.entries.length < list.entries?.length) {
          next();
          return true;
        }
        const { entries, query: answered } = reading;
        Object.assign(list, { entries, query: answered, error: null, moreError: null });
        cursor = reading.cursor;
      }
      if (stale) refresh();
      return true;
    },
    disconnect() {
      key = null;
    },
  });
}

/** What the gallery of a thread lists: its media, its files, and those of either with a name. */
module.exports = function createGalleryLists(ask) {
  const of = (only, query) => listOf((input) => ask({ only, ...input }), query);
  const all = { media: of("media"), files: of("files") };
  let found = null;
  const every = () => [all.media, all.files, ...(found ? [found.list] : [])];
  return {
    /** The list for the tab `only`, of all it has or of what has `query` in its name. */
    shown(only, query) {
      if (!query) {
        found = null;
        return all[only];
      }
      if (found?.only !== only) {
        found = { only, list: of(only, query) };
        found.list.refresh();
      } else found.list.find(query);
      return found.list;
    },
    /** Whether both tabs are known, so that none shows before it is clear there is something. */
    isReady: () => Object.values(all).every(({ entries, error }) => entries || error),
    isEmpty: () => Object.values(all).every(({ entries, error }) => !error && !entries.length),
    refresh: () => every().forEach((list) => list.refresh()),
    receive: (frame) => every().some((list) => list.receive(frame)),
    disconnect: () => every().forEach((list) => list.disconnect()),
  };
};

/** The same for a thread whose `entries` are all here. */
module.exports.fixed = (entries) => ({
  shown: (only, query) => ({
    entries: entries.filter(
      ({ kind, name }) =>
        (kind === "file") === (only === "files") &&
        name.toLowerCase().includes(query.toLowerCase()),
    ),
    query,
    version: 0,
    more: () => false,
  }),
  isReady: () => true,
  isEmpty: () => !entries.length,
});
