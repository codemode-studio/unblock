const ui = require("./view");
const { row, col, box, label, icon, iconButton, radius } = ui;

const states = new Map();
let changedRef;
let changedFiles = new Set();
let changedDirs = new Set();

function symbol(path) {
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return "image";
  if (/\.md$/i.test(path)) return "markdown";
  if (/\.(tsx?|jsx?|rs|css|sh|toml|json)$/.test(path)) return "code";
  return "file";
}

function reveal(expanded, path) {
  let slash = path.indexOf("/");
  while (slash >= 0) {
    expanded.add(path.slice(0, slash));
    slash = path.indexOf("/", slash + 1);
  }
}

function modifiedSets(changed) {
  if (changed === changedRef) return { files: changedFiles, dirs: changedDirs };
  changedRef = changed;
  changedFiles = new Set();
  changedDirs = new Set();
  for (const { path } of changed) {
    changedFiles.add(path);
    reveal(changedDirs, path);
  }
  return { files: changedFiles, dirs: changedDirs };
}

function computeVisible(state, workspace, trimmed) {
  if (trimmed) return workspace.searchEntries(state.query);
  const entries = [];
  let truncated = false;
  let pending;
  function visit(directory, depth) {
    const result = workspace.listEntries(directory);
    if (result.error || (result.loading && !pending)) pending = result;
    if (result.truncated) truncated = true;
    if (
      state.revealing &&
      result.entries.some(
        (item) =>
          item.ignored &&
          (item.path === state.revealing || state.revealing.startsWith(item.path + "/")),
      )
    )
      state.ignored = true;
    for (const item of result.entries) {
      if (item.ignored && !state.ignored) continue;
      entries.push({ ...item, depth });
      if (item.kind === "directory" && state.expanded.has(item.path)) visit(item.path, depth + 1);
    }
  }
  visit("", 0);
  if (!pending) state.revealing = null;
  return {
    entries,
    truncated,
    loading: pending?.loading,
    error: pending?.error,
    retry: pending?.retry,
  };
}

function visibleSnapshot(state, workspace) {
  const trimmed = state.query.trim();
  const dataVersion = workspace.live ? workspace.revision : workspace.listEntries("");
  const cached = state.cache;
  if (
    cached &&
    cached.query === trimmed &&
    cached.ignored === state.ignored &&
    cached.expandedVersion === state.expandedVersion &&
    cached.revealing === state.revealing &&
    cached.changed === workspace.changed &&
    cached.dataVersion === dataVersion
  ) {
    return cached;
  }
  const result = computeVisible(state, workspace, trimmed);
  const resolvedDataVersion = workspace.live ? workspace.revision : dataVersion;
  const tail = [];
  if (result.error) tail.push({ kind: "error", error: result.error, retry: result.retry });
  else if (!result.loading && !result.entries.length) tail.push({ kind: "empty" });
  if (result.truncated)
    tail.push({ kind: "truncated", text: "Refine your search to see more files." });
  const next = {
    id: (cached?.id ?? 0) + 1,
    query: trimmed,
    ignored: state.ignored,
    expandedVersion: state.expandedVersion,
    revealing: state.revealing,
    changed: workspace.changed,
    dataVersion: resolvedDataVersion,
    result,
    tail,
  };
  state.cache = next;
  return next;
}

function entryRow(item, state, modified, choose) {
  const { path, kind, ignored, depth } = item;
  const directory = kind === "directory";
  const expanded = directory && state.expanded.has(path);
  const isModified = directory ? modified.dirs.has(path) : modified.files.has(path);
  const split = path.lastIndexOf("/") + 1;
  const color = ignored ? "text-weaker" : isModified ? "status-warning" : "text-strong";
  const glyph = directory ? "folder" : symbol(path);
  const tone = ignored ? "icon-weaker" : glyph === "code" ? "text-interactive" : "icon-base";
  const selected = state.selected === path;
  return row(
    {
      key: "entry-" + path,
      role: "button",
      label: path,
      selected,
      focusable: true,
      w: "full",
      h: 32,
      shrink: false,
      radius: radius.lg,
      align: "center",
      pl: 8 + Math.min(6, depth ?? 0) * 16,
      pr: 10,
      gap: 8,
      fill: selected ? "surface-1" : undefined,
      hover: "surface-hover",
      onPress: () => choose(item),
    },
    [
      depth === undefined
        ? null
        : row({ w: 10, shrink: false, center: true }, [
            directory ? icon(expanded ? "down" : "right", "icon-weak", 11) : null,
          ]),
      icon(glyph, tone, 16),
      label(path.slice(split), "control", { truncate: true, color, weight: directory ? 500 : 400 }),
      depth === undefined && split
        ? label(path.slice(0, split - 1), "meta", { truncate: true, grow: 1, minW: 0 })
        : box({ grow: 1 }),
      isModified
        ? directory
          ? box({ w: 6, h: 6, radius: 3, fill: color, shrink: false })
          : label("M", "reference", { color })
        : null,
    ],
  );
}

function tailRow(item) {
  if (item.kind === "error")
    return row({ w: "full", pad: 12, gap: 8, align: "center", shrink: false }, [
      label(item.error, "control", {
        key: "files-error",
        color: "status-danger",
        grow: 1,
        wrap: true,
      }),
      item.retry
        ? ui.button({ key: "files-retry", title: "Try again", compact: true, onPress: item.retry })
        : null,
    ]);
  return label(item.text, "control", { pad: 12, shrink: false });
}

function files({ threadId, tab, workspace, open }) {
  const id = workspace.live ? threadId + "@" + workspace.cwd : threadId;
  if (!states.has(id)) {
    const expanded = new Set();
    for (const { path } of workspace.changed) reveal(expanded, path);
    states.set(id, {
      expanded,
      expandedVersion: 0,
      ignored: false,
      query: "",
      field: 0,
      focus: 0,
      selected: null,
      revealed: null,
      revealing: null,
      scrollTo: null,
      cache: null,
    });
  }
  const state = states.get(id);
  function clear() {
    if (state.query) {
      state.query = "";
      state.field++;
    } else {
      state.focus++;
    }
  }
  if (tab.reveal && state.revealed !== tab.serial) {
    state.revealed = tab.serial;
    state.selected = tab.reveal;
    reveal(state.expanded, tab.reveal);
    state.expandedVersion++;
    state.revealing = tab.reveal;
    state.scrollTo = tab.reveal;
    clear();
  }
  const query = state.query;
  const snapshot = visibleSnapshot(state, workspace);
  const { entries, loading } = snapshot.result;
  const { tail } = snapshot;
  const modified = modifiedSets(workspace.changed);
  let scrollToIndex = -1;
  if (state.scrollTo && !snapshot.query) {
    scrollToIndex = entries.findIndex((item) => item.path === state.scrollTo);
    if (scrollToIndex >= 0 || !loading) state.scrollTo = null;
  }
  function choose({ path, kind }) {
    if (kind === "directory") {
      if (state.query.trim()) {
        reveal(state.expanded, path);
        state.expanded.add(path);
        state.expandedVersion++;
        state.scrollTo = path;
        clear();
        return;
      }
      if (state.expanded.has(path)) state.expanded.delete(path);
      else state.expanded.add(path);
      state.expandedVersion++;
    } else {
      state.selected = path;
      open({ kind: "code", path, symbol: symbol(path) });
    }
  }
  const totalCount = entries.length + tail.length;
  return col({ key: "files-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.searchField(
        {
          id: "files-query-" + threadId + "-" + state.field,
          focusRequest: state.focus,
          placeholder: "Find files",
          autoFocus: true,
          initial: state.query,
          downTo: entries.length ? "entry-" + entries[0].path : undefined,
          onChange: ({ text }) => {
            state.query = text;
            state.scrollTo = null;
          },
          onSubmit:
            loading || !entries.length
              ? undefined
              : ({ text }) => {
                  if (state.query !== query || loading) {
                    state.query = text;
                    state.field++;
                    return;
                  }
                  const before = state.field;
                  choose(entries[0]);
                  if (state.field === before) state.field++;
                },
          onEscape: clear,
        },
        state.query ? clear : null,
        false,
        true,
      ),
      ui.toolbarActions([
        iconButton({
          key: "files-ignored",
          title: state.ignored ? "Hide ignored files" : "Show ignored files",
          symbol: "eye",
          pressed: state.ignored,
          onPress: () => {
            state.ignored = !state.ignored;
            clear();
          },
        }),
        iconButton({
          key: "files-collapse",
          title: "Collapse all folders",
          symbol: "collapse-all",
          onPress: () => {
            state.expanded.clear();
            state.expandedVersion++;
            clear();
          },
        }),
      ]),
    ]),
    tail[0]?.kind === "empty"
      ? ui.emptyState({
          key: "files-empty",
          symbol: snapshot.query ? "find" : "folder",
          title: snapshot.query ? "No matching files" : "No files",
        })
      : ui.virtualRows(
          { instantHeight: true },
          {
            key: "file-tree-" + threadId,
            scrollY: false,
            shrink: false,
            count: totalCount,
            estimatedRowHeight: 32,
            version: [threadId, snapshot.id, state.selected ?? ""],
            ...(scrollToIndex >= 0 ? { scrollToIndex } : {}),
            rowKey: (i) =>
              i < entries.length
                ? "file-row-" + entries[i].path
                : "file-tail-" + tail[i - entries.length].kind,
            renderRow(i) {
              const isLast = i === totalCount - 1;
              const inner =
                i < entries.length
                  ? entryRow(entries[i], state, modified, choose)
                  : tailRow(tail[i - entries.length]);
              return box({ w: "full", px: 8, pb: isLast ? 10 : 0, shrink: false }, [inner]);
            },
          },
          [box({ h: 4, shrink: false })],
        ),
  ]);
}

module.exports = files;
