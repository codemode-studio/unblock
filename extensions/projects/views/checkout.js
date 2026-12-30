const rpc = require("./rpc");
const files = require("./files");
const code = require("./code");
const readFile = require("./file-parts");
const { col, label, button } = require("./view");

module.exports = function checkout({ threadId, cwd, tab }, call) {
  const requests = new Map();
  const directories = new Map();
  let search;
  let file;

  function dropRequest(result) {
    if (!result?.requestId) return;
    requests.delete(result.requestId);
    result.requestId = null;
  }

  /** Asks `id` for `result`, which `landed` puts the answer in. */
  function ask(result, id, fields, landed) {
    dropRequest(result);
    result.error = null;
    result.loading = !result.loaded;
    result.retry = () => ask(result, id, fields, landed);
    result.requestId = call("command.invoke", id, { cwd, ...fields });
    requests.set(result.requestId, { result, landed });
    workspace.revision++;
  }

  /** Entries a page at a time: `more` asks for the next, unless there is none or it was asked for. */
  function list(id, fields) {
    const result = { entries: [] };
    ask(result, id, fields, (page) => Object.assign(result, page));
    result.more = () => {
      if (result.requestId || result.error || !result.nextCursor) return false;
      ask(result, id, { ...fields, cursor: result.nextCursor }, ({ entries, ...page }) => {
        const listed = new Set(result.entries.map(({ path }) => path));
        result.entries = result.entries.concat(entries.filter(({ path }) => !listed.has(path)));
        result.nextCursor = undefined;
        Object.assign(result, page);
      });
      return true;
    };
    return result;
  }

  const workspace = {
    changed: [],
    documents: new Map(),
    cwd,
    live: true,
    revision: 0,
    listEntries(directoryPath) {
      if (!directories.has(directoryPath))
        directories.set(
          directoryPath,
          list("projects.listEntries", directoryPath ? { directoryPath } : {}),
        );
      return directories.get(directoryPath);
    },
    searchEntries(text) {
      const query = text.trim();
      if (query.length > 256) return { entries: [], error: "Search is limited to 256 characters." };
      if (search?.query === query) return search.result;
      if (search?.result.loading) dropRequest(search.result);
      const result = list("projects.searchEntries", { query });
      search = { query, result };
      return result;
    },
    readFile() {
      return file;
    },
  };

  return {
    threadId,
    cwd,
    id: tab.id,
    receive(frame) {
      const request = requests.get(frame.id);
      if (!request) return false;
      const { result, landed } = request;
      requests.delete(frame.id);
      result.requestId = null;
      result.loading = false;
      if (frame.error) result.error = rpc.reason(frame.error, "Could not read this checkout.");
      else {
        result.loaded = true;
        landed(frame.result);
      }
      workspace.revision++;
      return true;
    },
    render(input, open) {
      const context = { ...input, workspace, open };
      if (tab.kind === "files") return files(context);
      file ??= readFile((result, part, landed) =>
        ask(result, "projects.readFile", { relativePath: tab.path, ...part }, landed),
      );
      if (file.error && !file.loaded)
        return col({ w: "full", pad: 16, gap: 10 }, [
          label(file.error, "body", { key: "file-error", wrap: true, color: "status-danger" }),
          button({ key: "file-retry", title: "Try again", compact: true, onPress: file.retry }),
        ]);
      return code(context);
    },
  };
};
