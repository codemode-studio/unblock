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

/** Counts every drawn line and file that differs from the last, so equal versions draw the same. */
let versions = 0;

function parseFile(patch) {
  const [first, ...rest] = patch.split("\n");
  const header = first.match(/^(?:"(?:\\.|[^"\\])*"|a\/.*?) ("?b\/.*)$/);
  const file = {
    patch,
    path: header && destination(header[1]),
    additions: 0,
    deletions: 0,
    firstAddedLine: undefined,
    lines: [],
    nextLine: 0,
    version: ++versions,
  };
  let oldLine;
  let newLine;
  for (const line of rest) {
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
      if (file.firstAddedLine === undefined) file.firstAddedLine = after;
    } else if (mark === "-") file.deletions++;
    file.lines.push({ mark, text: line.slice(1), before, after });
  }
  file.named = !!file.path?.split("/").every((part) => part && part !== "." && part !== "..");
  if (!file.named) file.path = "Unknown file";
  return file;
}

const signOf = (line) => (line.header ? "@@" : line.mark + line.text);

function onlyPlaces(lines, from, to) {
  const places = new Map();
  for (let i = from; i < to; i++) {
    const sign = signOf(lines[i]);
    places.set(sign, places.has(sign) ? null : i);
  }
  return places;
}

/** Calls `pair` with the places of the lines of `from` and `to` that are the same line, in order. */
function pairLines(from, to, pair) {
  const between = (a, aEnd, b, bEnd) => {
    while (a < aEnd && b < bEnd && signOf(from[a]) === signOf(to[b])) pair(a++, b++);
    while (a < aEnd && b < bEnd && signOf(from[aEnd - 1]) === signOf(to[bEnd - 1]))
      pair(--aEnd, --bEnd);
    if (a === aEnd || b === bEnd) return;
    const places = onlyPlaces(from, a, aEnd);
    let last = a;
    let next = b;
    for (const [sign, at] of onlyPlaces(to, b, bEnd)) {
      const was = places.get(sign);
      if (at == null || was == null || was < last) continue;
      between(last, was, next, at);
      pair(was, at);
      last = was + 1;
      next = at + 1;
    }
    if (last > a) return between(last, aEnd, next, bEnd);
    for (let i = 0; a + i < aEnd && b + i < bEnd; i++) pair(a + i, b + i);
  };
  between(0, from.length, 0, to.length);
}

/** Gives the lines of `file` the ids they had in `previous`, and their versions if they look the same. */
function keepLines(file, previous) {
  if (previous) {
    file.nextLine = previous.nextLine;
    pairLines(previous.lines, file.lines, (from, to) => {
      const was = previous.lines[from];
      const line = file.lines[to];
      line.id = was.id;
      const same =
        was.header === line.header &&
        was.mark === line.mark &&
        was.text === line.text &&
        was.before === line.before &&
        was.after === line.after;
      if (same) line.version = was.version;
    });
  }
  for (const line of file.lines) {
    line.id ??= file.nextLine++;
    line.version ??= ++versions;
  }
}

/** Puts `files` in `source`, each under the id and number it has in `previous`. */
function place(source, files, previous) {
  const taken = new Map();
  const known = new Map(previous?.parsed.map((file) => [file.id, file]));
  source.nextFile = previous?.nextFile ?? 0;
  source.totals = { additions: 0, deletions: 0 };
  source.parsed = files.map((file) => {
    const again = taken.get(file.path) ?? 0;
    taken.set(file.path, again + 1);
    const id = again ? file.path + "\n" + again : file.path;
    const was = known.get(id);
    if (file.id === undefined) keepLines(file, was);
    source.totals.additions += file.additions;
    source.totals.deletions += file.deletions;
    return Object.assign(file, { id, number: was?.number ?? source.nextFile++ });
  });
}

/** The files of the patch of `source`, the very ones of `previous` that it leaves as they were. */
function filesOf(source, previous) {
  const stats = new Map((source.files ?? []).map((entry) => [entry.path, entry]));
  if (previous) previous.patches ??= new Map(previous.parsed.map((file) => [file.patch, file]));
  const patches = ("\n" + source.diff.replace(/\n$/, "")).split("\ndiff --git ").slice(1);
  return patches.map((patch) => {
    const file = previous?.patches.get(patch) ?? parseFile(patch);
    const stat = stats.get(file.path);
    file.canOpen = file.named && !file.deleted && stat?.changeType !== "deleted";
    file.fingerprint = stat?.fingerprint;
    return file;
  });
}

const FILES_PER_READ = 32;
const FILES_MOST = 640;

/** `source` with `files` besides those it has whole, in the order Git lists them. */
function withFiles(source, files, previous) {
  const kept = source.parsed.filter((file) => source.whole.has(file.path));
  const whole = new Set([...source.whole, ...files.map(({ path }) => path)]);
  const order = new Map(source.files.map(({ path }, index) => [path, index]));
  const next = {
    ...source,
    whole,
    patches: undefined,
    truncated: source.lost || whole.size < source.files.length,
  };
  place(
    next,
    [...kept, ...files].toSorted((a, b) => (order.get(a.path) ?? -1) - (order.get(b.path) ?? -1)),
    previous,
  );
  next.totals = { additions: 0, deletions: 0 };
  for (const { additions, deletions } of source.files) {
    next.totals.additions += additions;
    next.totals.deletions += deletions;
  }
  return next;
}

/** Reads the patch of `source`, which takes the place of `previous`. */
function parse(source, previous) {
  place(source, filesOf(source, previous), previous);
  if (!source.truncated || !source.files) return source;
  source.whole = new Set(source.parsed.slice(0, -1).map((file) => file.path));
  const stats = new Map(source.files.map((entry) => [entry.path, entry]));
  const unchanged = (previous?.parsed ?? []).filter(
    ({ path, fingerprint }) =>
      fingerprint &&
      !source.whole.has(path) &&
      (previous.whole?.has(path) ?? true) &&
      stats.get(path)?.fingerprint === fingerprint,
  );
  return unchanged.length ? withFiles(source, unchanged, previous) : source;
}

/** The next files a cut patch leaves out, counting the last one it shows, which may end early. */
function missing(source) {
  if (!source.truncated || source.partial || !source.files) return [];
  if (!source.parsed) parse(source);
  if (source.whole.size >= FILES_MOST) return [];
  return source.files.filter(({ path }) => !source.whole.has(path)).slice(0, FILES_PER_READ);
}

/** `source` with the files that `answers` holds, or marked partial when it holds none. */
function grown(source, answers = [], previous = source) {
  const added = answers
    .flatMap((answer) => filesOf(answer, previous))
    .filter(({ path }) => !source.whole.has(path));
  if (!added.length) return { ...source, partial: true };
  const lost = source.lost || answers.some((answer) => answer.truncated);
  return withFiles({ ...source, lost }, added, previous);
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

function fileRows(file, folded, isLastFile, sourceId) {
  const { number: index } = file;
  const rows = [
    {
      kind: "header",
      rowKey: "diff-file-row-" + index,
      file,
      index,
      foldId: sourceId + "/" + file.id,
      folded,
      isLastFile,
    },
  ];
  if (folded) return rows;
  if (!file.lines.length) {
    rows.push({ kind: "no-text", rowKey: "diff-empty-file-" + index, index, isLastFile });
    return rows;
  }
  const lastLine = file.lines.at(-1);
  for (const line of file.lines) {
    const isLastLine = line === lastLine;
    const about = { file, index, line, isLastLine, isLastFile };
    if (line.header) {
      rows.push({ kind: "hunk", rowKey: "diff-hunk-" + index + "-" + line.id, ...about });
      continue;
    }
    const side = line.after === null ? "old" : "new";
    const number = line.after ?? line.before;
    rows.push({
      kind: "line",
      rowKey: "diff-row-" + index + "-" + line.id,
      ...about,
      side,
      number,
      lineKey: "diff-line-" + index + "-" + side + "-" + number,
    });
  }
  return rows;
}

const rowVersion = ({ kind, line, isLastLine, isLastFile }) =>
  kind === "no-text" ? +isLastFile : line ? line.version * 4 + isLastLine * 2 + isLastFile : 0;

function buildRows(state, source) {
  const foldVersion = state.foldVersion ?? 0;
  const cached = state.rowCache;
  if (cached?.source === source && cached.foldVersion === foldVersion) return cached;
  const previous = cached?.source.id === source.id ? cached : null;
  const rows = [];
  const rowVersions = [];
  const files = new Map();
  const add = (entry, version) => {
    rows.push(entry);
    rowVersions.push(version);
  };
  if (source.truncated) add({ kind: "truncated", rowKey: "diff-truncated" }, 0);
  for (const file of source.parsed) {
    const folded = state.folded.has(source.id + "/" + file.id);
    const isLastFile = file === source.parsed.at(-1);
    let part = previous?.files.get(file.id);
    if (part?.file !== file || part.folded !== folded || part.isLastFile !== isLastFile) {
      const drawn = fileRows(file, folded, isLastFile, source.id);
      part = { file, folded, isLastFile, rows: drawn, versions: drawn.map(rowVersion) };
    }
    files.set(file.id, { ...part, at: rows.length });
    part.rows.forEach((entry, index) => add(entry, part.versions[index]));
  }
  const moved =
    previous?.rows.length === rows.length &&
    rows.some((entry, index) => entry.rowKey !== previous.rows[index].rowKey);
  state.rowCache = {
    order: previous && !moved ? previous.order : ++versions,
    source,
    foldVersion,
    rows,
    rowVersions,
    files,
  };
  return state.rowCache;
}

/** Sets the versions of the rows that also show what someone ticks and writes. */
function versionRows(state, cache, commit) {
  const { source, rows, rowVersions, files } = cache;
  for (const { file, folded, isLastFile, at } of files.values()) {
    const ticks = commit && file.named ? [commit.ticked(file.path), !!commit.tick] : [];
    rowVersions[at] = [file.version, folded, isLastFile, file.canOpen, ...ticks];
  }
  const { editing } = state;
  if (cache.written !== undefined) rowVersions[cache.written] = rowVersion(rows[cache.written]);
  cache.written = undefined;
  if (editing?.source !== source.id) return;
  const part = files.get(editing.file);
  const at = part && !part.folded ? part.rows.findIndex((each) => isEdited(state, each)) : -1;
  if (at < 0) return;
  cache.written = part.at + at;
  rowVersions[cache.written] = [rowVersion(rows[cache.written]), state.draftVersion ?? 0];
}

const isEdited = ({ editing }, { file, line }) =>
  !!line && editing?.file === file.id && editing.line === line.id;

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
  const { file, index, line, side, number, lineKey, isLastFile } = entry;
  const { before, after, mark, text } = line;
  const { comments, open } = input;
  const tone = mark === "+" ? "status-success" : mark === "-" ? "status-danger" : null;
  const selected = isEdited(state, entry);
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
              state.editing = selected
                ? null
                : { source: state.source.id, file: file.id, line: line.id };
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
          id: [input.threadId, state.source.id, index, line.id].join("-"),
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
  parse,
  missing,
  grown,
  render(input) {
    const { threadId } = input;
    const state = input.state ?? reviewOf(threadId);
    if (state.loading && !state.source && !state.error) return pendingComparison();
    const refresh = input.refresh
      ? ui.iconButton({
          key: "diff-refresh",
          title: "Refresh changes",
          symbol: "reload",
          onPress: state.loading ? undefined : input.refresh,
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
    const cache = buildRows(state, source);
    versionRows(state, cache, commit);
    const { rows, rowVersions } = cache;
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
          version: [cache.order, Boolean(input.comments), Boolean(input.open)],
          rowKey: (i) => rows[i].rowKey,
          rowVersions,
          renderRow: (i) => renderDiffRow(state, rows[i], input, commit),
        },
      ),
      commit?.bar(),
    ]);
  },
};
