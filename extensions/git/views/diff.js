const ui = require("./view");
const { box, button, col, icon, label, radius, row } = ui;
const reviews = new Map();
let fixtures;

function counts(stat) {
  if (!stat || !(stat.additions || stat.deletions)) return box({});
  return row({ gap: 8, shrink: false }, [
    stat.additions ? label("+" + stat.additions, "reference", { color: "status-success" }) : null,
    stat.deletions ? label("−" + stat.deletions, "reference", { color: "status-danger" }) : null,
  ]);
}

function gitPath(raw) {
  if (!raw.startsWith('"')) return raw;
  try {
    const quoted = raw.replace(/%|\\(?:[0-3][0-7]{2}|.)/g, (token) => {
      if (token === "%") return "%25";
      if (token === "\\a") return "%07";
      if (token === "\\v") return "%0b";
      if (token.length === 4)
        return "%" + parseInt(token.slice(1), 8).toString(16).padStart(2, "0");
      return token;
    });
    return decodeURIComponent(JSON.parse(quoted));
  } catch {
    return null;
  }
}

function destination(raw) {
  const path = gitPath(raw);
  return path?.startsWith("b/") ? path.slice(2) : null;
}

function parse(source) {
  const metadata = new Map((source.files ?? []).map((entry) => [entry.path, entry]));
  const files = [];
  let additions = 0;
  let deletions = 0;
  let file;
  let oldLine;
  let newLine;
  for (const line of source.diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const header = line.match(/^diff --git (?:"(?:\\.|[^"\\])*"|a\/.*?) ("?b\/.*)$/);
      const path = header && destination(header[1]);
      file = {
        path,
        named: false,
        additions: 0,
        deletions: 0,
        firstAddedLine: undefined,
        lines: [],
      };
      files.push(file);
      oldLine = undefined;
      continue;
    }
    if (!file) continue;
    if (oldLine === undefined) {
      if (line === "+++ /dev/null" || line.startsWith("deleted file mode ")) file.deleted = true;
      else if (line.startsWith("+++ ")) file.path = destination(line.slice(4).split("\t")[0]);
      else if (line.startsWith("rename from ")) file.previousPath = gitPath(line.slice(12));
      else if (line.startsWith("rename to ")) file.path = gitPath(line.slice(10));
      else if (line.startsWith("index ")) file.blob = line.match(/\.\.([0-9a-f]+)/)?.[1];
      else if (line.startsWith("copy to ")) file.path = gitPath(line.slice(8));
    }
    if (line.startsWith("@@ ")) {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        file.lines.push({ header: line });
        continue;
      }
    }
    const mark = line[0];
    if (oldLine === undefined || (mark !== " " && mark !== "-" && mark !== "+")) continue;
    const before = mark === "+" ? null : oldLine++;
    const after = mark === "-" ? null : newLine++;
    if (mark === "+") {
      file.additions++;
      additions++;
      if (file.firstAddedLine === undefined) file.firstAddedLine = after;
    } else if (mark === "-") {
      file.deletions++;
      deletions++;
    }
    file.lines.push({ mark, text: line.slice(1), before, after });
  }
  for (const entry of files) {
    const path = entry.path;
    const resolved = path && path.split("/").every((part) => part && part !== "." && part !== "..");
    entry.canOpen = resolved && !entry.deleted && metadata.get(path)?.changeType !== "deleted";
    entry.named = !!resolved;
    if (!resolved) entry.path = "Unknown file";
  }
  source.parsed = files;
  source.totals = { additions, deletions };
  return files;
}

const FILES_PER_READ = 32;
const FILES_MOST = 640;

/** The next files a cut patch leaves out, counting the last one it shows, which may end early. */
function missing(source) {
  if (!source.truncated || source.partial || !source.files) return [];
  const parsed = source.parsed ?? parse(source);
  source.whole ??= new Set(parsed.slice(0, -1).map((file) => file.path));
  if (source.whole.size >= FILES_MOST) return [];
  return source.files.filter(({ path }) => !source.whole.has(path)).slice(0, FILES_PER_READ);
}

/** `source` with the `asked` files that `answers` holds, or marked partial when it holds none. */
function grown(source, asked, answers = []) {
  const kept = source.parsed.filter((file) => source.whole.has(file.path));
  const added = answers.flatMap((answer) => parse({ ...answer, files: source.files }));
  const parsed = [...kept, ...added];
  const read = new Set(added.map(({ path }) => path));
  const whole = new Set(source.whole);
  for (const { path } of asked) if (read.has(path)) whole.add(path);
  if (whole.size === source.whole.size) return { ...source, partial: true };
  const totals = { additions: 0, deletions: 0 };
  for (const { additions, deletions } of source.files) {
    totals.additions += additions;
    totals.deletions += deletions;
  }
  const cut = answers.some((answer) => answer.truncated);
  return {
    ...source,
    parsed,
    whole,
    totals,
    lost: source.lost || cut,
    truncated: source.lost || cut || whole.size < source.files.length,
  };
}

function reviewOf(threadId) {
  if (!reviews.has(threadId)) {
    const { preview, lastTurn } = fixtures[threadId] ?? {};
    const sources = [...(preview?.sources ?? [])];
    if (lastTurn)
      sources.push({
        id: "last-turn",
        title: "Last turn",
        diff: lastTurn.diff,
        truncated: lastTurn.diff.endsWith("\n\n[truncated]"),
      });
    reviews.set(threadId, {
      sources,
      source: sources[0],
      menu: false,
      folded: new Set(),
      foldVersion: 0,
      editing: null,
      drafts: new Map(),
    });
  }
  return reviews.get(threadId);
}

function pendingComparison() {
  const bar = (w) => box({ w, h: 8, radius: radius.sm, fill: "border-weak" });
  return col(
    {
      key: "diff-loading",
      role: "status",
      label: "Loading changes",
      grow: 1,
      w: "full",
      px: 12,
      enter: "none",
      exit: "none",
    },
    [
      row({ w: "full", h: 44, align: "center" }, [bar(112)]),
      box(
        {
          w: "full",
          radius: radius.lg,
          shadow: "ring",
          fill: "bg-base",
        },
        [
          col({ w: "full", radius: radius.lg, clip: true }, [
            row({ w: "full", h: 38, px: 12, align: "center", fill: "surface-1" }, [bar(88)]),
            col({ w: "full", pad: 16, gap: 14 }, [bar(148), bar(200), bar(112)]),
          ]),
        ],
      ),
    ],
  );
}

function toolbar(state, refresh) {
  const { sources, source } = state;
  const dismiss = () => {
    state.menu = false;
  };
  return row({ w: "full", pl: 8, pr: 12, h: 44, gap: 10, align: "center", shrink: false }, [
    ui.tooltip({ text: source.title, side: "bottom" }, [
      row(
        {
          ...ui.control,
          h: ui.toolbarLayout.size,
          px: 10,
          key: "diff-scope",
          role: "button",
          label: source.title,
          focusable: true,
          fill: "surface-hover",
          hover: "surface-2",
          onPress: () => {
            state.menu = !state.menu;
          },
        },
        [
          icon(source.kind === "commit" ? "commit" : "branch", "text-weak", 14),
          label(source.title, "control", { color: "text-strong", truncate: true, maxW: 160 }),
          icon("down", "text-weak", 12),
        ],
      ),
    ]),
    box({ grow: 1 }),
    label(source.parsed.length + (source.parsed.length === 1 ? " file" : " files"), "meta"),
    counts(source.totals),
    refresh,
    state.menu
      ? ui.anchored(
          { anchor: "diff-scope", side: "bottom", align: "start", gap: 4, onDismiss: dismiss },
          [
            ui.menu(
              { key: "diff-menu", label: "Compare changes", width: 284 },
              sources.map((option) =>
                ui.menuItem({
                  key: "scope-" + option.id,
                  title: option.title,
                  marked: source === option,
                  symbol:
                    option.kind === "commit"
                      ? "commit"
                      : option.kind === "branch-range"
                        ? "branch"
                        : option.kind === "working-tree"
                          ? "folder"
                          : "clock",
                  detail: option.kind === "commit" ? option.headRef : undefined,
                  onPress: () => {
                    state.source = option;
                    dismiss();
                  },
                }),
              ),
            ),
          ],
        )
      : null,
  ]);
}

function editor(state, comments, anchor) {
  const cancel = () => {
    state.drafts.delete(anchor.id);
    state.editing = null;
  };
  const id = "comment-" + anchor.id;
  return col(
    {
      key: "editing-" + anchor.id,
      role: "textbox",
      w: "full",
      gap: 10,
      pad: 12,
      fill: "surface-1",
      shrink: false,
    },
    [
      ui.textField({
        id,
        placeholder: "Add a comment",
        maxLines: 5,
        autoFocus: true,
        transient: true,
        initial: state.drafts.get(anchor.id) ?? "",
        onChange: ({ text }) => {
          state.drafts.set(anchor.id, text);
          state.draftVersion = (state.draftVersion ?? 0) + 1;
        },
        onEscape: cancel,
        onSubmit: ({ text }) => {
          comments.push({ ...anchor, text });
          cancel();
        },
      }),
      ui.dialogActions([
        button({
          key: "comment-cancel",
          compact: true,
          title: "Cancel",
          quiet: true,
          onPress: cancel,
        }),
        ui.submitField({ field: id }, [
          button({ key: "comment-add", compact: true, title: "Add comment", primary: true }),
        ]),
      ]),
    ],
  );
}

function buildRows(state, source, threadId) {
  const foldVersion = state.foldVersion ?? 0;
  const cached = state.rowCache;
  if (
    cached &&
    cached.source === source &&
    cached.foldVersion === foldVersion &&
    cached.threadId === threadId
  ) {
    return cached;
  }
  const rows = [];
  const headerRows = [];
  const rowIndexByComment = new Map();
  if (source.truncated) rows.push({ kind: "truncated", rowKey: "diff-truncated" });
  const totalFiles = source.parsed.length;
  for (let index = 0; index < totalFiles; index++) {
    const file = source.parsed[index];
    const foldId = source.id + "/" + file.path;
    const folded = state.folded.has(foldId);
    const isLastFile = index === totalFiles - 1;
    headerRows.push(rows.length);
    rows.push({
      kind: "header",
      rowKey: "diff-file-row-" + index,
      file,
      index,
      foldId,
      folded,
      isLastFile,
    });
    if (folded) continue;
    if (!file.lines.length) {
      rows.push({ kind: "no-text", rowKey: "diff-empty-file-" + index, index, isLastFile });
      continue;
    }
    const totalLines = file.lines.length;
    for (let lineIndex = 0; lineIndex < totalLines; lineIndex++) {
      const line = file.lines[lineIndex];
      const isLastLine = lineIndex === totalLines - 1;
      if (line.header) {
        rows.push({
          kind: "hunk",
          rowKey: "diff-hunk-" + index + "-" + lineIndex,
          file,
          index,
          line,
          isLastLine,
          isLastFile,
        });
      } else {
        const side = line.after === null ? "old" : "new";
        const number = line.after ?? line.before;
        const lineKey = "diff-line-" + index + "-" + side + "-" + number;
        const commentId = threadId + "-" + source.id + "-" + lineKey;
        rowIndexByComment.set(commentId, rows.length);
        rows.push({
          kind: "line",
          rowKey: "diff-row-" + index + "-" + lineIndex,
          file,
          index,
          line,
          side,
          number,
          lineKey,
          commentId,
          isLastLine,
          isLastFile,
        });
      }
    }
  }
  const next = {
    id: (cached?.id ?? 0) + 1,
    source,
    foldVersion,
    threadId,
    rows,
    headerRows,
    rowIndexByComment,
    rowVersions: Array.from({ length: rows.length }, () => 0),
    editing: state.editing ?? null,
    draftVersion: state.draftVersion ?? 0,
  };
  state.rowCache = next;
  return next;
}

function cardCorners(position) {
  const top = position === "single" || position === "top" ? radius.lg : 0;
  const bottom = position === "single" || position === "bottom" ? radius.lg : 0;
  return [top, top, bottom, bottom];
}

function cardSlice(position, isLastFile, fill, children) {
  const corners = cardCorners(position);
  const [top, , bottom] = corners;
  return col({ w: "full", px: 12, pb: bottom ? (isLastFile ? 16 : 12) : 0, shrink: false }, [
    col({ w: "full", shrink: false, corners, clip: true, fill }, [
      ...children,
      box({
        pin: {
          left: 0,
          right: 0,
          top: top ? 0 : -radius.lg,
          bottom: bottom ? 0 : -radius.lg,
        },
        radius: radius.lg,
        border: "border-base",
        borderWidth: 0.5,
      }),
    ]),
  ]);
}

function commitBox(commit, { path }, index) {
  const ticked = commit.ticked(path);
  return row(
    {
      key: "commit-file-" + index,
      role: "checkbox",
      label: "Commit " + path,
      selected: ticked,
      focusable: !!commit.tick,
      onPress: commit.tick ? () => commit.tick(path) : undefined,
      w: 24,
      h: 24,
      ml: -5,
      mr: -3,
      center: true,
      shrink: false,
      radius: radius.md,
      hover: commit.tick ? "surface-press" : undefined,
    },
    [ui.optionIndicator(true, ticked)],
  );
}

function renderDiffRow(state, entry, input, commit) {
  if (entry.kind === "truncated")
    return col({ w: "full", px: 12, pb: 12, shrink: false }, [
      label("This diff was truncated.", "control", { color: "status-warning" }),
    ]);
  if (entry.kind === "header") {
    const { file, index, foldId, folded, isLastFile } = entry;
    const split = file.path.lastIndexOf("/") + 1;
    const position = folded ? "single" : "top";
    const headerRow = row(
      {
        key: "diff-file-" + index,
        role: "button",
        label: file.path,
        focusable: true,
        onPress: () => {
          if (folded) state.folded.delete(foldId);
          else state.folded.add(foldId);
          state.foldVersion = (state.foldVersion ?? 0) + 1;
        },
        w: "full",
        h: 38,
        px: 10,
        gap: 8,
        shrink: false,
        align: "center",
        hover: "surface-hover",
        fill: "surface-1",
        corners: cardCorners(position),
      },
      [
        commit && file.named ? commitBox(commit, file, index) : null,
        icon(folded ? "right" : "down", "icon-base", 12),
        label(file.path.slice(split), "control", {
          color: "text-strong",
          weight: 500,
          truncate: true,
        }),
        label(split ? file.path.slice(0, split - 1) : "", "meta", {
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        counts(file),
        input.open && file.canOpen
          ? ui.iconButton({
              key: "open-file-" + index,
              title: "Open " + file.path,
              symbol: "open-file",
              size: 24,
              onPress: () =>
                input.open({
                  kind: "code",
                  path: file.path,
                  line: file.firstAddedLine,
                }),
            })
          : null,
      ],
    );
    return cardSlice(
      position,
      isLastFile,
      "bg-base",
      folded ? [headerRow] : [headerRow, ui.divider()],
    );
  }
  if (entry.kind === "no-text") {
    return cardSlice("bottom", entry.isLastFile, "bg-base", [
      label("No text changes", "control", { pad: 12 }),
    ]);
  }
  const position = entry.isLastLine ? "bottom" : "middle";
  if (entry.kind === "hunk") {
    return cardSlice(position, entry.isLastFile, "bg-base", [
      row(
        {
          key: "hunk-" + entry.index + "-" + entry.line.header,
          w: "full",
          h: 28,
          shrink: false,
          px: 12,
          align: "center",
          fill: "surface-1",
        },
        [label(entry.line.header, "reference", { truncate: true })],
      ),
    ]);
  }
  const { file, index, line, side, number, lineKey, commentId, isLastFile } = entry;
  const { before, after, mark, text } = line;
  const { comments, open } = input;
  const tone = mark === "+" ? "status-success" : mark === "-" ? "status-danger" : null;
  const selected = state.editing === commentId;
  const item = row(
    {
      key: lineKey,
      ...(comments
        ? {
            role: "button",
            label: "Comment on " + file.path + " line " + number,
            focusable: true,
            hover: "surface-hover",
            onPress: () => {
              state.editing = selected ? null : commentId;
            },
          }
        : {}),
      w: "full",
      shrink: false,
      px: 8,
      py: 3,
      gap: 6,
      align: "start",
      fill: selected ? "surface-press" : tone ? tone + "-bg" : undefined,
    },
    [
      ...[before, after].map((n, column) => {
        const revision = column ? "new" : "old";
        return row(
          {
            w: 26,
            h: 16,
            shrink: false,
            justify: "end",
            ...(n && open && file.canOpen && (comments || column)
              ? {
                  role: "button",
                  key: "open-line-" + index + "-" + revision + "-" + n,
                  label: "Open " + file.path + " at line " + n,
                  hover: "surface-press",
                  radius: radius.sm,
                  onPress: () => open({ kind: "code", path: file.path, side: revision, line: n }),
                }
              : {}),
          },
          [label(String(n ?? ""), "reference")],
        );
      }),
      label(mark, "reference", { w: 10, color: tone ?? "text-weaker" }),
      label(text || " ", "reference", {
        grow: 1,
        minW: 0,
        wrap: true,
        color: tone ? "text-strong" : "text-weak",
      }),
    ],
  );
  const children = selected
    ? [
        item,
        editor(state, comments, {
          id: commentId,
          path: file.path,
          number,
          side,
          source: state.source.title,
        }),
      ]
    : [item];
  return cardSlice(position, isLastFile, "bg-base", children);
}

module.exports = {
  initialize(data) {
    fixtures = data;
    reviews.clear();
  },
  counts,
  missing,
  grown,
  render(input) {
    const { threadId } = input;
    const state = input.state ?? reviewOf(threadId);
    if (state.key && !state.source && !state.error) return pendingComparison();
    const refresh = input.refresh
      ? ui.iconButton({
          key: "diff-refresh",
          title: "Refresh changes",
          symbol: "reload",
          onPress: state.key ? undefined : input.refresh,
        })
      : null;
    if (state.error) {
      return col({ key: "diff-view", grow: 1, w: "full" }, [
        row({ w: "full", pl: 8, pr: 12, h: 44, align: "center", justify: "end" }, [refresh]),
        label(state.error, "body", {
          key: "diff-error",
          color: "status-danger",
          px: 12,
          wrap: true,
        }),
      ]);
    }
    const asked = input.tab.branchRange
      ? "branch-range"
      : input.tab.uncommitted
        ? "working-tree"
        : null;
    if (asked && state.serial !== input.tab.serial) {
      state.source = state.sources.find((source) => source.kind === asked) ?? state.source;
    }
    state.serial = input.tab.serial;
    const source = state.source;
    if (!source) return ui.emptyState({ symbol: "diff", title: "No changes" });
    if (!source.parsed) parse(source);
    const commit = source.kind === "working-tree" ? input.commit?.() : null;
    if (!source.parsed.length && !source.truncated)
      return col({ key: "diff-view", w: "full", grow: 1, minH: 0 }, [
        toolbar(state, refresh),
        ui.emptyState({ key: "diff-empty", symbol: "diff", title: "No changes" }),
        commit?.bar(),
      ]);
    const cache = buildRows(state, source, threadId);
    if (cache.editing !== state.editing) {
      const prev = cache.editing ? cache.rowIndexByComment.get(cache.editing) : undefined;
      if (prev !== undefined) cache.rowVersions[prev]++;
      const next = state.editing ? cache.rowIndexByComment.get(state.editing) : undefined;
      if (next !== undefined) cache.rowVersions[next]++;
      cache.editing = state.editing ?? null;
      cache.draftVersion = state.draftVersion ?? 0;
    } else if (state.editing && cache.draftVersion !== (state.draftVersion ?? 0)) {
      const current = cache.rowIndexByComment.get(state.editing);
      if (current !== undefined) cache.rowVersions[current]++;
      cache.draftVersion = state.draftVersion ?? 0;
    }
    const { rows, rowVersions } = cache;
    if (commit) {
      for (const index of cache.headerRows) {
        const entry = rows[index];
        const drawn = commit.ticked(entry.file.path) + "/" + !!commit.tick;
        if (entry.commit !== drawn) rowVersions[index]++;
        entry.commit = drawn;
      }
    }
    return col({ key: "diff-view", w: "full", grow: 1, minH: 0 }, [
      toolbar(state, refresh),
      ui.virtualRows(
        { instantHeight: true },
        {
          key: "changes-" + threadId + "-" + source.id,
          scrollY: false,
          shrink: false,
          count: rows.length,
          estimatedRowHeight: 24,
          version: [threadId, source.id, cache.id, Boolean(input.comments), Boolean(input.open)],
          rowKey: (i) => rows[i].rowKey,
          rowVersions,
          renderRow: (i) => renderDiffRow(state, rows[i], input, commit),
        },
      ),
      commit?.bar(),
    ]);
  },
};
