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
  let file;
  let oldLine;
  let newLine;
  for (const line of source.diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const header = line.match(/^diff --git (?:"(?:\\.|[^"\\])*"|a\/.*?) ("?b\/.*)$/);
      const path = header && destination(header[1]);
      file = { path, additions: 0, deletions: 0, lines: [] };
      files.push(file);
      oldLine = undefined;
      continue;
    }
    if (!file) continue;
    if (oldLine === undefined) {
      if (line === "+++ /dev/null" || line.startsWith("deleted file mode ")) file.deleted = true;
      else if (line.startsWith("+++ ")) file.path = destination(line.slice(4).split("\t")[0]);
      else if (line.startsWith("rename to ")) file.path = gitPath(line.slice(10));
      else if (line.startsWith("copy to ")) file.path = gitPath(line.slice(8));
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      file.lines.push({ header: line });
      continue;
    }
    if (oldLine === undefined || ![" ", "-", "+"].includes(line[0])) continue;
    const mark = line[0];
    if (mark === "+") file.additions++;
    if (mark === "-") file.deletions++;
    file.lines.push({
      mark,
      text: line.slice(1),
      before: mark === "+" ? null : oldLine++,
      after: mark === "-" ? null : newLine++,
    });
  }
  for (const entry of files) {
    const path = entry.path;
    const resolved = path && path.split("/").every((part) => part && part !== "." && part !== "..");
    entry.canOpen = resolved && !entry.deleted && metadata.get(path)?.changeType !== "deleted";
    if (!resolved) entry.path = "Unknown file";
  }
  return files;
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
      row({ w: "full", h: 52, align: "center" }, [bar(112)]),
      col(
        {
          w: "full",
          clip: true,
          radius: radius.lg,
          shadow: "ring",
          fill: "bg-base",
        },
        [
          row({ w: "full", h: 38, px: 12, align: "center", fill: "surface-1" }, [bar(88)]),
          col({ w: "full", pad: 16, gap: 14 }, [bar(148), bar(200), bar(112)]),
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
  return row({ w: "full", px: 12, h: 52, gap: 10, align: "center", shrink: false }, [
    row(
      {
        ...ui.control,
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
    { key: "editing-" + anchor.id, w: "full", gap: 10, pad: 12, fill: "surface-1", shrink: false },
    [
      ui.textField({
        id,
        placeholder: "Add a comment",
        maxLines: 5,
        autoFocus: true,
        transient: true,
        initial: state.drafts.get(anchor.id) ?? "",
        onChange: ({ text }) => state.drafts.set(anchor.id, text),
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

function lineView(state, file, line, index, { threadId, comments, open }) {
  if (line.header)
    return [
      row(
        {
          key: "hunk-" + index + "-" + line.header,
          w: "full",
          h: 28,
          shrink: false,
          px: 12,
          align: "center",
          fill: "surface-1",
        },
        [label(line.header, "reference", { truncate: true })],
      ),
    ];
  const { before, after, mark, text } = line;
  const side = after === null ? "old" : "new";
  const number = after ?? before;
  const key = "diff-line-" + index + "-" + side + "-" + number;
  const id = threadId + "-" + state.source.id + "-" + key;
  const tone = mark === "+" ? "status-success" : mark === "-" ? "status-danger" : null;
  const selected = state.editing === id;

  const item = row(
    {
      key,
      ...(comments
        ? {
            role: "button",
            label: "Comment on " + file.path + " line " + number,
            focusable: true,
            hover: "surface-hover",
            onPress: () => {
              state.editing = selected ? null : id;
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
  if (!selected) return [item];
  return [
    item,
    editor(state, comments, { id, path: file.path, number, side, source: state.source.title }),
  ];
}

function fileView(state, file, index, input) {
  const id = state.source.id + "/" + file.path;
  const folded = state.folded.has(id);
  const split = file.path.lastIndexOf("/") + 1;
  return col(
    {
      key: "file-" + index,
      w: "full",
      shrink: false,
      clip: true,
      radius: radius.lg,
      shadow: "ring",
      fill: "bg-base",
    },
    [
      row(
        {
          key: "diff-file-" + index,
          role: "button",
          label: file.path,
          focusable: true,
          onPress: () => (folded ? state.folded.delete(id) : state.folded.add(id)),
          w: "full",
          h: 38,
          px: 10,
          gap: 8,
          shrink: false,
          align: "center",
          hover: "surface-hover",
          fill: "surface-1",
        },
        [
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
                    line: file.lines.find((line) => line.mark === "+")?.after,
                  }),
              })
            : null,
        ],
      ),
      folded ? null : box({ w: "full", h: 1, fill: "border-weak" }),
      ...(!folded
        ? file.lines.length
          ? file.lines.flatMap((line) => lineView(state, file, line, index, input))
          : [label("No text changes", "control", { pad: 12 })]
        : []),
    ],
  );
}

module.exports = {
  initialize(data) {
    fixtures = data;
    reviews.clear();
  },
  counts,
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
        row({ w: "full", px: 12, h: 52, align: "center", justify: "end" }, [refresh]),
        label(state.error, "body", {
          key: "diff-error",
          color: "status-danger",
          px: 12,
          wrap: true,
        }),
      ]);
    }
    if (input.tab.branchRange && state.serial !== input.tab.serial) {
      state.source = state.sources.find((source) => source.kind === "branch-range") ?? state.source;
    }
    state.serial = input.tab.serial;
    const source = state.source;
    if (!source) return col({ grow: 1, w: "full", center: true }, [label("No changes", "body")]);
    source.parsed ??= parse(source);
    source.totals ??= source.parsed.reduce(
      (sum, file) => ({
        additions: sum.additions + file.additions,
        deletions: sum.deletions + file.deletions,
      }),
      { additions: 0, deletions: 0 },
    );
    return col({ key: "diff-view", w: "full", grow: 1, minH: 0 }, [
      toolbar(state, refresh),
      col(
        {
          key: "changes-" + threadId + "-" + source.id,
          w: "full",
          grow: 1,
          minH: 0,
          scrollY: true,
          px: 12,
          pb: 16,
          gap: 12,
        },
        [
          source.truncated
            ? label("This diff was truncated.", "control", { color: "status-warning" })
            : null,
          !source.parsed.length ? label("No changes", "body", { key: "diff-empty", pt: 24 }) : null,
          ...source.parsed.map((file, index) => fileView(state, file, index, input)),
        ],
      ),
    ]);
  },
};
