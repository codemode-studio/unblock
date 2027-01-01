const rpc = require("./rpc");

/** The checkout a new thread starts from: its branch and changes as they are, and switching it. */
module.exports = ({ call, interrupt, changed }) => {
  let current = null;

  const same = (place) =>
    current ? current.folder === place?.folder && current.link === place.link : !place;

  const ask = (method, id, input) =>
    call(method, id, { folder: current.folder, ...input }, undefined, current.link);

  function askBranches(query) {
    current.branches = {
      query,
      refs: current.branches?.refs ?? [],
      key: ask("command.invoke", "git.refs", {
        limit: 50,
        ...(query.trim() && { query: query.trim() }),
      }),
    };
  }

  function change(id, input) {
    if (!current.changing) current.changing = ask("command.invoke", id, input);
  }

  function follow(place) {
    if (same(place)) return;
    if (current?.stream) interrupt(current.stream);
    current = place && { ...place, status: null, branches: null, changing: null };
    if (current) current.stream = ask("stream.subscribe", "git.status", { omitFiles: true });
  }

  return {
    follow,
    /** What is known of `place`, or null before it answers and where there is no repository. */
    status: (place) => (place && same(place) ? current.status : null),
    branches() {
      if (!current.branches) askBranches("");
      const { refs, query, key, error } = current.branches;
      return {
        refs,
        query,
        error,
        loading: !!key,
        search: (text) => current && askBranches(text),
        choose: ({ name, current: open }) => open || change("git.switch", { name }),
        create: (name) => change("git.createBranch", { name, switch: true }),
      };
    },
    forgetBranches() {
      if (current) current.branches = null;
    },
    disconnect() {
      current = null;
    },
    receive(frame) {
      if (!current) return false;
      if (frame.id === current.stream) {
        if (!frame.chunk) {
          current.stream = null;
          current.status = null;
          return true;
        }
        for (const { item } of frame.result) {
          if (!item.local) continue;
          const { isRepo, refName, isDefaultRef, hasWorkingTreeChanges, workingTree } = item.local;
          current.status = isRepo
            ? {
                branch: refName,
                isDefault: isDefaultRef,
                changes: hasWorkingTreeChanges
                  ? { additions: workingTree.insertions, deletions: workingTree.deletions }
                  : null,
              }
            : null;
        }
        return true;
      }
      if (current.branches?.key && frame.id === current.branches.key) {
        current.branches.key = null;
        if (frame.error)
          current.branches.error = rpc.reason(frame.error, "Could not read the branches.");
        else current.branches.refs = frame.result.refs;
        return true;
      }
      if (current.changing && frame.id === current.changing) {
        current.changing = null;
        changed(frame.error && rpc.reason(frame.error, "Could not switch the branch."));
        return true;
      }
      return false;
    },
  };
};
