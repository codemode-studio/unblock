const rpc = require("./rpc");
const files = require("./files");
const code = require("./code");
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

  function read(id, fields) {
    const result = { entries: [], loading: true, requestId: null };
    function start() {
      dropRequest(result);
      result.loading = true;
      result.error = null;
      const requestId = call("command.invoke", id, { cwd, ...fields });
      result.requestId = requestId;
      requests.set(requestId, result);
      workspace.revision++;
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
    revision: 0,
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
      if (search?.query === query) return search.result;
      if (search?.result.loading) dropRequest(search.result);
      const result = read("projects.searchEntries", { query });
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
      const result = requests.get(frame.id);
      if (!result) return false;
      requests.delete(frame.id);
      result.requestId = null;
      result.loading = false;
      if (frame.error) result.error = rpc.reason(frame.error, "Could not read this checkout.");
      else Object.assign(result, frame.result);
      workspace.revision++;
      return true;
    },
    render(input, open) {
      const context = { ...input, workspace, open };
      if (tab.kind === "files") return files(context);
      file ??= read("projects.readFile", { relativePath: tab.path });
      if (file.error)
        return col({ w: "full", pad: 16, gap: 10 }, [
          label(file.error, "body", { key: "file-error", wrap: true, color: "status-danger" }),
          button({ key: "file-retry", title: "Try again", compact: true, onPress: file.retry }),
        ]);
      return code(context);
    },
  };
};
