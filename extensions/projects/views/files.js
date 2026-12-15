const ui = require("./view");
const { row, col, box, label, icon, iconButton, radius } = ui;

const states = new Map();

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

function visibleEntries(state, workspace) {
  if (state.query.trim()) return workspace.searchEntries(state.query);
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

function entryRow(item, state, changed, choose) {
  const { path, kind, ignored, depth } = item;
  const directory = kind === "directory";
  const expanded = state.expanded.has(path);
  const modified = changed.some((file) =>
    directory ? file.path.startsWith(path + "/") : file.path === path,
  );
  const split = path.lastIndexOf("/") + 1;
  const color = ignored ? "text-weaker" : modified ? "status-warning" : "text-strong";
  const glyph = directory ? "folder" : symbol(path);
  const tone = ignored ? "icon-weaker" : glyph === "code" ? "text-interactive" : "icon-base";
  return row(
    {
      key: "entry-" + path,
      role: "button",
      label: path,
      selected: state.selected === path,
      focusable: true,
      w: "full",
      h: 32,
      shrink: false,
      radius: radius.lg,
      align: "center",
      pl: 8 + Math.min(6, depth ?? 0) * 16,
      pr: 10,
      gap: 8,
      fill: state.selected === path ? "surface-1" : undefined,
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
      modified
        ? directory
          ? box({ w: 6, h: 6, radius: 3, fill: color, shrink: false })
          : label("M", "reference", { color })
        : null,
    ],
  );
}

function files({ threadId, tab, workspace, open }) {
  const id = workspace.live ? threadId + "@" + workspace.cwd : threadId;
  if (!states.has(id)) {
    const expanded = new Set();
    for (const { path } of workspace.changed) reveal(expanded, path);
    states.set(id, { expanded, ignored: false, query: "", field: 0 });
  }
  const state = states.get(id);
  function clear() {
    state.query = "";
    state.field++;
  }
  if (tab.reveal && state.revealed !== tab.serial) {
    state.revealed = tab.serial;
    state.selected = tab.reveal;
    reveal(state.expanded, tab.reveal);
    state.revealing = tab.reveal;
    clear();
  }
  const query = state.query;
  const { entries, truncated, loading, error, retry } = visibleEntries(state, workspace);
  function choose({ path, kind }) {
    if (kind === "directory") {
      if (state.query.trim()) {
        reveal(state.expanded, path);
        state.expanded.add(path);
        clear();
        return;
      }
      if (state.expanded.has(path)) state.expanded.delete(path);
      else state.expanded.add(path);
    } else {
      state.selected = path;
      open({ kind: "code", path, symbol: symbol(path) });
    }
  }
  return col({ key: "files-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.searchField(
        {
          id: "files-query-" + threadId + "-" + state.field,
          placeholder: "Find files",
          autoFocus: true,
          initial: state.query,
          downTo: entries.length ? "entry-" + entries[0].path : undefined,
          onChange: ({ text }) => {
            state.query = text;
          },
          onSubmit: () => {
            if (state.query !== query || loading) return;
            if (entries.length) choose(entries[0]);
            state.field++;
          },
          onEscape: clear,
        },
        state.query ? clear : null,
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
            clear();
          },
        }),
      ]),
    ]),
    col(
      {
        key: "file-tree-" + threadId,
        w: "full",
        minH: 0,
        grow: 1,
        scrollY: true,
        px: 8,
        pt: 4,
        pb: 10,
      },
      [
        ...entries.map((item) => {
          const entry = entryRow(item, state, workspace.changed, choose);
          return item.path === tab.reveal && !state.query
            ? ui.reveal({ target: "entry-" + item.path }, [entry])
            : entry;
        }),
        error
          ? row({ w: "full", pad: 12, gap: 8, align: "center" }, [
              label(error, "control", {
                key: "files-error",
                color: "status-danger",
                grow: 1,
                wrap: true,
              }),
              retry ? ui.button({ key: "files-retry", title: "Try again", onPress: retry }) : null,
            ])
          : loading
            ? label("Loading files…", "control", { key: "files-loading", pad: 12 })
            : !entries.length
              ? label(state.query ? "No matching files" : "No files", "control", { pad: 12 })
              : null,
        truncated ? label("Refine your search to see more files.", "control", { pad: 12 }) : null,
      ],
    ),
  ]);
}

module.exports = files;
