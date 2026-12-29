const { sourceOf } = require("./gallery");

const REMOTE = /^(?:(?!file:)[a-z][a-z\d+.-]+:|\/\/)/i;
const IMAGE = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))[^()\n]*\)/g;

/** Where the images a thread shows are on this machine, which the kernel says for each path. */
module.exports = function createImages({ call, machineOf }) {
  const threads = new Map();
  let version = 0;
  let asked = 0;

  function ask(threadId, path, image) {
    asked++;
    const machine = machineOf(threadId);
    image.key = call(
      "command.invoke",
      "threads.image",
      { threadId, path, ...(machine && { machine }) },
      undefined,
      null,
    );
  }

  /** The source of the image at `path`: undefined until the kernel answers, null when there is none. */
  function find(threadId, path) {
    if (!threads.has(threadId)) threads.set(threadId, new Map());
    const images = threads.get(threadId);
    let image = images.get(path);
    if (!image) {
      image = { key: null, source: undefined };
      images.set(path, image);
      ask(threadId, path, image);
    }
    return image.source;
  }

  return {
    find,
    /** How many times it has called the kernel. */
    get asked() {
      return asked;
    },
    get version() {
      return version;
    },
    /** The sources of the images Markdown shows from files, by the path of each as written. */
    within(threadId, text) {
      const sources = {};
      if (text.includes("!["))
        for (const [, angled, plain] of text.matchAll(IMAGE)) {
          const path = angled ?? plain;
          if (REMOTE.test(path)) continue;
          const source = find(threadId, path);
          sources[path] = source === undefined ? {} : source;
        }
      return sources;
    },
    /** Asks for every image shown in `threadId` again, since its file can have come or changed. */
    again(threadId) {
      for (const [path, image] of threads.get(threadId) ?? [])
        if (!image.key) ask(threadId, path, image);
    },
    /** Whether `frame` answered for an image. */
    receive({ id, result, error }) {
      for (const images of threads.values())
        for (const image of images.values()) {
          if (image.key !== id) continue;
          image.key = null;
          const source = error ? (image.source ?? null) : sourceOf(result);
          if (source?.src !== image.source?.src || image.source === undefined) version++;
          image.source = source;
          return true;
        }
      return false;
    },
    disconnect() {
      for (const images of threads.values()) for (const image of images.values()) image.key = null;
    },
  };
};
