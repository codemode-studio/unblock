const { sourceOf } = require("./gallery");
const { button, emptyState } = require("./view");

const REMOTE = /^(?:(?!file:)[a-z][a-z\d+.-]+:|\/\/)/i;
const IMAGE = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))[^()\n]*\)/g;

const keyOf = (path, as) => (as === "model" ? "model:" + path : path);

const written = (path) =>
  path.startsWith("file:") ? path : path.replace(/[%?#]/g, encodeURIComponent);

/** What draws `shown` as an image: undefined until the kernel answers, null when there is none. */
function drawn(shown) {
  shown.image = true;
  return shown.file && sourceOf(shown.file);
}

/** Where the files a thread shows are on this machine, which the kernel says for each path. */
module.exports = function createShownFiles({ call, machineOf, labelOf, isDraft, changed }) {
  const threads = new Map();
  const web = new Map();
  let version = 0;
  let asked = 0;

  function ask(shown) {
    if (shown.key) {
      shown.stale = true;
      return;
    }
    asked++;
    shown.stale = false;
    shown.key = call("command.invoke", shown.command, shown.input(), undefined, null);
  }

  /**
   * The file at `path` as Markdown writes it, asked for the first time it is wanted: a "page" the
   * thread shows by its id, a "model" as one file, or any other as it is.
   */
  function shownAt(threadId, path, as, glance) {
    if (!threads.has(threadId)) threads.set(threadId, new Map());
    const files = threads.get(threadId);
    const known = keyOf(path, as);
    let shown = files.get(known);
    if (!shown) {
      shown = {
        command: "threads.file",
        glance,
        input() {
          const machine = machineOf(threadId);
          return {
            ...(!isDraft(threadId) && { threadId }),
            path,
            ...(as && { [as]: true }),
            ...(machine && { machine, ...(shown.glance && { glance: true }) }),
          };
        },
      };
      files.set(known, shown);
      ask(shown);
    }
    return shown;
  }

  /** What a file on `machine` shows until it is here, or why it didn't come. */
  function waiting(shown, { name, path }, machine, symbol) {
    const title = name ?? path.split("/").pop();
    if (shown.key)
      return emptyState({
        symbol,
        title,
        detail: machine ? `Copying from ${labelOf(machine)}…` : undefined,
      });
    return emptyState({
      symbol,
      title,
      detail: shown.error,
      action: button({ key: "file-again", title: "Try again", onPress: () => ask(shown) }),
    });
  }

  /** `entry` with its place on this machine as `file`, or the `node` to show until then or if it `failed`. */
  function bring(threadId, entry, symbol = "file", as) {
    const shown = shownAt(threadId, written(entry.path), as);
    if (shown.glance && (shown.key || shown.file?.held)) ask(shown);
    shown.glance = false;
    const { file } = shown;
    if (!file || file.held)
      return { node: waiting(shown, entry, machineOf(threadId), symbol), failed: !shown.key };
    if (entry.modifiedAt && ![file.modifiedAt, shown.wanted].includes(entry.modifiedAt)) {
      shown.wanted = entry.modifiedAt;
      ask(shown);
    }
    return { file: { ...entry, ...file } };
  }

  /**
   * The sources of the images in Markdown, by the address of each: empty while one is on its way.
   * The web's are there only once the person asked for them.
   */
  function within(threadId, text, folder) {
    const sources = {};
    if (!text.includes("![")) return sources;
    for (const [, angled, plain] of text.matchAll(IMAGE)) {
      const path = angled ?? plain;
      if (REMOTE.test(path)) continue;
      const from = folder && !/^(?:[/~]|file:)/.test(path) ? written(folder) + "/" + path : path;
      const source = drawn(shownAt(threadId, from));
      sources[path] = source === undefined ? {} : source;
    }
    for (const [url, shown] of web) {
      const source = shown.key ? {} : drawn(shown);
      if (source !== undefined) sources[url] = source;
    }
    return sources;
  }

  const every = function* () {
    for (const files of threads.values()) yield* files.values();
    yield* web.values();
  };

  return {
    /** The HTML file at `path`, or of the page with that id: undefined until it is here, null when it can't be. */
    page(threadId, path, byId) {
      const shown = shownAt(threadId, byId ? path : written(path), byId ? "page" : undefined);
      shown.image = !byId;
      return shown.file;
    },
    /**
     * The file at `path` as the thread shows it: undefined until it is here, null when it can't
     * be. A large one on another machine is `held` there until it is opened.
     */
    file(threadId, path) {
      const shown = shownAt(threadId, written(path), undefined, true);
      shown.image = true;
      const { file } = shown;
      if (!file) return file;
      const { held, head, modifiedAt } = file;
      return { path: file.path, held, head, revision: modifiedAt, ...sourceOf(file) };
    },
    /**
     * The 3D model at `path` as one file: undefined until it is here, and `failed` with why when
     * it can't be.
     */
    model(threadId, path) {
      const shown = shownAt(threadId, written(path), "model", true);
      shown.image = true;
      const { file, error } = shown;
      if (!file) return file === null ? { failed: error } : undefined;
      const { held, modifiedAt, without } = file;
      return { path: file.path, held, revision: modifiedAt, without };
    },
    /** `entry`, a 3D model the person opened, as `file`, or the `node` to show until then. */
    bringModel: (threadId, entry) => bring(threadId, entry, "grid", "model"),
    image: (threadId, path) => drawn(shownAt(threadId, written(path))),
    /** How to show the files of a thread on another machine, or null for one that runs here. */
    linked: (threadId) =>
      machineOf(threadId)
        ? {
            bring: (entry, symbol) => bring(threadId, entry, symbol),
            within: (text, folder) => within(threadId, text, folder),
            get asked() {
              return asked;
            },
            get version() {
              return version;
            },
          }
        : null,
    /** Asks for the file at `path` again if it was asked for, now whole, since it can have come or changed. */
    renew(threadId, path) {
      for (const as of [undefined, "model"]) {
        const shown = threads.get(threadId)?.get(keyOf(written(path), as));
        if (!shown) continue;
        shown.glance = false;
        ask(shown);
      }
    },
    /** How many times it has called the kernel. */
    get asked() {
      return asked;
    },
    get version() {
      return version;
    },
    within,
    /** Loads the image at `url`, which tells its site, so only when the person asks. */
    load(url) {
      const shown = web.get(url) ?? { command: "threads.webImage", input: () => ({ url }) };
      if (shown.key) return;
      web.set(url, shown);
      ask(shown);
      version++;
      changed();
    },
    /**
     * Asks for the images shown in `threadId` again, whose files can have come or changed. An
     * answer on its way is too old once a run `ended`.
     */
    again(threadId, { ended = false } = {}) {
      for (const shown of threads.get(threadId)?.values() ?? [])
        if (shown.image && (ended || !shown.key)) ask(shown);
    },
    /** Whether `frame` answered for a file. */
    receive({ id, result, error }, reason) {
      const shown = every().find(({ key }) => key === id);
      if (!shown) return false;
      shown.key = null;
      const before = shown.file;
      if (error) {
        shown.file ??= null;
        shown.error = reason(error, "Could not get this file.");
      } else shown.file = result;
      if (!before || before.path !== shown.file.path || before.modifiedAt !== shown.file.modifiedAt)
        version++;
      if (shown.stale) ask(shown);
      return true;
    },
    disconnect() {
      for (const shown of every()) shown.key = null;
    },
  };
};
