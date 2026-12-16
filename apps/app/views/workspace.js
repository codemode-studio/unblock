function match(path, query) {
  const lower = path.toLowerCase();
  const start = lower.lastIndexOf("/") + 1;
  let score = 0;
  let next = 0;
  for (const letter of query) {
    const at = lower.indexOf(letter, next);
    if (at < 0) return null;
    if (at === start || !at || "/-_.".includes(lower[at - 1])) score += 12;
    if (next && at === next) score += 8;
    if (at >= start) score += 5;
    next = at + 1;
  }
  return score;
}

function search(directories, value, limit) {
  const query = value.trim().toLowerCase().replace(/\s+/g, "");
  const found = [];
  for (const directory of Object.values(directories)) {
    for (const entry of directory.entries) {
      if (entry.kind !== "file" || entry.ignored) continue;
      const score = match(entry.path, query);
      if (score !== null) found.push({ score, entry });
    }
  }
  found.sort((a, b) => b.score - a.score || a.entry.path.length - b.entry.path.length);
  return {
    entries: found.slice(0, limit).map((item) => item.entry),
    truncated: found.length > limit,
  };
}

const empty = { entries: [], truncated: false };

module.exports = (snapshots, changes, { threadId, project }) => {
  const { directories, files } = snapshots.projects[project?.id] ?? { directories: {}, files: {} };
  const sources = changes[threadId]?.preview.sources ?? [];
  const revisions = snapshots.revisions[threadId];
  return {
    changed: sources.find((source) => source.kind === "working-tree")?.files ?? empty.entries,
    listEntries: (directory) => directories[directory] ?? empty,
    searchEntries: (query) => search(directories, query, 50),
    readFile: (path) => {
      const file = files[path];
      const contents = revisions?.[path]?.newContents;
      return contents != null && file?.contents !== contents ? { ...file, contents } : file;
    },
    fileContents: (path) => revisions?.[path],
  };
};
