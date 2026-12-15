const rpc = require("./rpc");
const files = require("./files");
const code = require("./code");
const { col, label, button } = require("./view");

module.exports = function checkout({ threadId, cwd, tab }, call) {
  const requests = new Map();
  const directories = new Map();
  let search;
  let file;

  function read(id, fields) {
    const result = { entries: [], loading: true };
    function start() {
      result.loading = true;
      result.error = null;
      requests.set(call("command.invoke", id, { cwd, ...fields }), result);
    }
    result.retry = start;
    start();
    return result;
  }

  const workspace = {
    changed: [],
    documents: new Map(),
    cwd,
    live: true,
    listEntries(directoryPath) {
      if (!directories.has(directoryPath))
        directories.set(
          directoryPath,
          read("projects.listEntries", directoryPath ? { directoryPath } : {}),
        );
      return directories.get(directoryPath);
    },
    searchEntries(text) {
      const query = text.trim();
      if (query.length > 256) return { entries: [], error: "Search is limited to 256 characters." };
      if (search?.query !== query)
        search = { query, result: read("projects.searchEntries", { query }) };
      return search.result;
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
      const result = requests.get(frame.id);
      if (!result) return false;
      requests.delete(frame.id);
      result.loading = false;
      if (frame.error) result.error = rpc.reason(frame.error, "Could not read this checkout.");
      else Object.assign(result, frame.result);
      return true;
    },
    render(input, open) {
      const context = { ...input, workspace, open };
      if (tab.kind === "files") return files(context);
      file ??= read("projects.readFile", { relativePath: tab.path });
      if (file.loading || file.error)
        return col({ w: "full", pad: 16, gap: 10 }, [
          label(file.error ?? "Loading file…", "body", {
            key: file.error ? "file-error" : "file-loading",
            wrap: true,
            color: file.error ? "status-danger" : "text-weak",
          }),
          file.error
            ? button({ key: "file-retry", title: "Try again", onPress: file.retry })
            : null,
        ]);
      return code(context);
    },
  };
};
