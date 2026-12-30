const ui = require("./view");
const { box, col, row, label, rich, iconButton, radius } = ui;
const documents = new Map();
const keywords = new Set(
  "as async await break const continue default else enum export false fn for from function if impl import in let match mod mut new null of pub return self struct true type undefined use yield".split(
    " ",
  ),
);

function highlight(text) {
  if (!text) return [" "];
  if (text.length > 2048) return [text];
  const pieces =
    text.match(
      /\/\/.*|# .*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[a-zA-Z_][a-zA-Z_0-9]*|[\d.]+|[ \t]+|./gu,
    ) ?? [];
  if (pieces.length > 384) return [text];
  return pieces.map((token, index) => {
    const first = token[0];
    if (token.startsWith("//") || token.startsWith("# "))
      return { text: token, color: "text-weaker" };
    if (first === '"' || first === "'") return { text: token, color: "status-success" };
    if (keywords.has(token)) return { text: token, color: "text-interactive" };
    if (/^[0-9A-Z]/.test(first)) return { text: token, color: "status-warning" };
    if (pieces[index + 1] === "(" && /^[a-z_]/.test(first))
      return { text: token, color: "text-interactive" };
    return token;
  });
}

function markdown(input, doc) {
  const cwd = input.cwd ?? input.project?.workspaceRoot;
  const width = Math.max(240, (input.width ?? 520) - 44);
  const text = doc.body ?? doc.lines.join("\n");
  return col(
    {
      key: "markdown-preview",
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      px: 22,
      py: 14,
    },
    [
      ui.markdown({
        id: doc.key,
        text,
        cwd,
        ...(input.linked ? { elsewhere: true, images: input.linked.within(text, cwd) } : {}),
        maxWidth: width,
        onLink: ({ href }) => {
          const location = href.match(/(?::|#L)([1-9]\d*)$/);
          const path = location ? href.slice(0, location.index) : href;
          if (!path.startsWith("http://") && !path.startsWith("https://")) {
            input.open({
              kind: "code",
              path: path.replace(/^\.\//, ""),
              line: location ? Number(location[1]) : null,
            });
          }
        },
      }),
    ],
  );
}

/** The longest piece of a line one row holds. A longer line goes on in the rows after it. */
const ROW_MOST = 10_000;
/** How many rows before the last one read the next part of the file is asked for. */
const ROWS_AHEAD = 100;

function linesOf(text) {
  const lines = text.split("\n");
  if (lines.length > 1 && !lines.at(-1)) lines.pop();
  return text.includes("\r\n")
    ? lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    : lines;
}

const matchesIn = (lines, query, from = 0) => {
  const needle = query.toLowerCase();
  return lines.flatMap((line, index) =>
    index >= from && line.toLowerCase().includes(needle) ? [index + 1] : [],
  );
};

/** Puts `body` in `doc`, keeping what was made of it when it only goes on from what it had. */
function write(doc, body) {
  const before = doc.body;
  doc.body = body;
  if (!before || !body?.startsWith(before)) {
    doc.lines = linesOf(body ?? "");
    doc.long = longIn(doc.lines);
    doc.highlighted = [];
    doc.find = null;
    return;
  }
  const open = before.endsWith("\n") ? "" : doc.lines.pop();
  const from = doc.lines.length;
  doc.lines = doc.lines.concat(linesOf(open + body.slice(before.length)));
  doc.long = doc.long.filter(({ line }) => line < from).concat(longIn(doc.lines, from));
  doc.highlighted.length = Math.min(doc.highlighted.length, from);
  const { find } = doc;
  if (find?.query)
    find.matches = find.matches
      .filter((line) => line <= from)
      .concat(matchesIn(doc.lines, find.query, from));
}

/** The lines from `from` on that are too long for one row, and where the piece of each row starts. */
function longIn(lines, from = 0) {
  const long = [];
  for (let line = from; line < lines.length; line++) {
    const text = lines[line];
    if (text.length <= ROW_MOST) continue;
    const starts = [0];
    while (text.length - starts.at(-1) > ROW_MOST) {
      const next = starts.at(-1) + ROW_MOST;
      const splits = /[\ud800-\udbff]/.test(text[next - 1]);
      starts.push(splits ? next - 1 : next);
    }
    long.push({ line, starts });
  }
  return long;
}

/** The line the row `index` draws and, of one too long for a row, which piece. */
function rowAt({ lines, long }, index) {
  let extra = 0;
  for (const { line, starts } of long) {
    const piece = index - extra - line;
    if (piece < 0) break;
    if (piece < starts.length)
      return {
        line,
        from: starts[piece],
        text: lines[line].slice(starts[piece], starts[piece + 1]),
      };
    extra += starts.length - 1;
  }
  return { line: index - extra, from: 0, text: lines[index - extra] };
}

/** The first row of `line`. */
const rowOf = ({ long }, line) =>
  long.reduce((first, each) => (each.line < line ? first + each.starts.length - 1 : first), line);

function codeRows(doc, file, key, line) {
  const { lines } = doc;
  const rows = rowOf(doc, lines.length);
  const gutterWidth = Math.max(40, 16 + String(lines.length).length * 8);
  return ui.virtualRows(
    { instantHeight: true },
    {
      key,
      scrollY: false,
      rowKey: String,
      growsAtEnd: true,
      count: rows + (file.error ? 1 : 0),
      estimatedRowHeight: 21,
      version: [key, line ?? 0, doc.revision ?? 0, doc.body?.length ?? 0],
      ...(line ? { scrollToIndex: rowOf(doc, line - 1) } : {}),
      renderRow(i) {
        if (i === rows)
          return row({ w: "full", pad: 12, gap: 8, align: "center", shrink: false }, [
            label(file.error, "control", { color: "status-danger", grow: 1, wrap: true }),
            ui.button({
              key: "code-retry",
              title: "Try again",
              compact: true,
              onPress: file.retry,
            }),
          ]);
        const asksMore = i >= rows - ROWS_AHEAD && file.more?.();
        const { line: index, from, text } = rowAt(doc, i);
        const active = index + 1 === line;
        const spans =
          text.length === lines[index].length
            ? (doc.highlighted[index] ??= highlight(text))
            : [text];
        const drawn = row(
          {
            key: "code-line-" + (index + 1) + (from ? "-" + from : ""),
            w: "full",
            align: "start",
            shrink: false,
            pr: 12,
            gap: 12,
            fill: active ? "surface-selected" : undefined,
          },
          [
            from
              ? box({ w: gutterWidth, shrink: false })
              : row(
                  {
                    key: "line-number-" + (index + 1),
                    w: gutterWidth,
                    h: 21,
                    shrink: false,
                    align: "center",
                    justify: "end",
                    role: "button",
                    label: "Select line " + (index + 1),
                    hover: "surface-hover",
                    onPress: () => {
                      doc.line = active ? null : index + 1;
                      doc.find = null;
                    },
                  },
                  [
                    label(String(index + 1), "reference", {
                      color: active ? "text-interactive" : "text-weaker",
                    }),
                  ],
                ),
            rich(spans, {
              grow: 1,
              minW: 0,
              size: 13,
              lineHeight: 21,
              mono: true,
              wrap: true,
              color: "text-strong",
              selectable: true,
            }),
          ],
        );
        return asksMore ? ui.rowWithCalls({}, [drawn]) : drawn;
      },
    },
  );
}

const nameOf = (path) => path.split("/").pop() || path;
const within = (root, rel) => (rel.startsWith("/") ? rel : root.replace(/\/$/, "") + "/" + rel);

/** The folder and file this tab shows on this machine, or the `node` to show until it is here. */
function placeOf(input, file) {
  const root = input.cwd ?? input.project?.workspaceRoot;
  const rel = file?.relativePath ?? input.tab.path ?? "";
  if (!input.linked) return { root, rel };
  const { file: copy, node } = input.linked.bring({ path: within(root, rel) });
  if (!copy) return { node };
  const name = nameOf(copy.path);
  return { root: copy.path.slice(0, -name.length - 1), rel: name };
}

/** The video, recording or PDF this tab shows, which only opens from its place on this machine. */
function mediaOf(input, file) {
  const kind = file?.binary ? ui.mediaKind(file.relativePath ?? input.tab.path ?? "") : null;
  const { root, rel } = kind ? placeOf(input, file) : {};
  return root ? { kind, path: within(root, rel) } : null;
}

const isPage = (doc) => doc.html && !doc.source;

/** Whether the start of a file is all this tab shows. A page is drawn from the file itself. */
const isCut = (doc, file) => Boolean(file?.truncated) && !isPage(doc);

/** How much of a file that is read a part at a time shows so far. */
const cutLabel = ({ nextOffset, contents }) =>
  label(
    "Showing the first " +
      Math.max(1, Math.round((nextOffset ?? contents.length) / 1024 / 1024)) +
      " MiB",
    "meta",
    { px: 14, pb: 8 },
  );

/** What a page is drawn from: the file when its text is read in parts, else that text. */
function pageOf(input, doc, file) {
  const folder = input.cwd ?? input.project?.workspaceRoot;
  if (!(file.inParts ?? file.truncated) || input.tab.side === "old")
    return { html: doc.body ?? doc.lines.join("\n"), cwd: input.linked ? undefined : folder };
  const { root, rel, node } = placeOf(input, file);
  if (node) return { node };
  return {
    src: rel.replace(/[%?#]/g, encodeURIComponent),
    cwd: rel.startsWith("/") ? rel.slice(0, rel.lastIndexOf("/")) || "/" : root,
  };
}

const modelPath = (input, file) =>
  within(input.cwd ?? input.project?.workspaceRoot, file.relativePath ?? input.tab.path);

function content(input, doc, file, line, find) {
  if (!file) return label("File unavailable", "body", { pad: 16 });
  const named = file.relativePath ?? input.tab.path ?? "";
  const isModel = ui.fileKind(named) === "model" && (file.binary || !doc.source);
  const isImage = file.binary && ui.fileKind(named) === "image";
  const drawn = isImage || (file.binary && ui.mediaKind(named));
  const { root, rel, node } = drawn ? placeOf(input, file) : {};
  if (node) return node;
  const panelW = Math.max(240, Math.round(input.width ?? 480));
  const chromeH = 44 + (find ? 44 : 0) + (isCut(doc, file) ? 24 : 0);
  const panelH = Math.max(120, Math.round((input.height ?? 520) - chromeH));
  if (isModel) {
    const { file: model, node: waiting } = input.modelAt({ path: modelPath(input, file) });
    if (!model) return waiting;
    return box({ key: "binary-preview", w: "full", grow: 1, minH: 0, clip: true }, [
      ui.htmlPage({
        id: "code-3d-" + doc.key,
        title: nameOf(named),
        model: model.path,
        revision: model.modifiedAt,
        width: panelW,
        height: panelH,
        wheelZooms: true,
      }),
    ]);
  }
  if (file.binary) {
    const maxW = Math.max(240, panelW - 32);
    const maxH = Math.max(220, panelH - 64);
    const media = mediaOf(input, file);
    if (media)
      return ui.mediaViewer({
        id: "code-" + doc.key,
        ...media,
        name: nameOf(named),
        revision: doc.revision ?? 0,
        width: panelW,
        height: panelH,
      });
    if (!isImage)
      return ui.emptyState({
        key: "binary-preview",
        symbol: "file",
        title: "Binary file",
        detail: file.byteLength + " bytes",
      });
    return col({ key: "binary-preview", w: "full", grow: 1, minH: 0, center: true, gap: 16 }, [
      ui.image(
        {
          src: rel,
          cwd: root,
          maxW,
          maxH,
          radius: radius.lg,
          zoomable: true,
          alt: named,
        },
        [label("No preview for this file", "body")],
      ),
      label(file.byteLength + " bytes", "meta"),
    ]);
  }
  if (doc.markdown && !doc.source) return markdown(input, doc);
  if (isPage(doc)) {
    const { node: waiting, ...page } = pageOf(input, doc, file);
    if (waiting) return waiting;
    return box({ key: "html-preview", w: "full", grow: 1, minH: 0, clip: true }, [
      ui.webSurface({
        id: "code-html-" + doc.key,
        kind: "html",
        title: nameOf(input.tab.path),
        ...page,
        width: panelW,
        height: panelH,
        open: true,
        chromeless: true,
        revision: doc.revision ?? 0,
      }),
    ]);
  }
  return codeRows(doc, file, doc.key, line);
}

module.exports = (input) => {
  const { threadId, tab, workspace, open } = input;
  const { path } = tab;
  const file = workspace.readFile(path);
  const key = "source-" + threadId + "-" + path + "-" + (tab.side ?? "new");
  const cache = workspace.documents ?? documents;
  const body = tab.side === "old" ? workspace.fileContents(path)?.oldContents : file?.contents;
  let doc = cache.get(key);
  if (!file?.loading && (!doc || doc.body !== body)) {
    if (!doc) {
      doc = { key, markdown: /\.md$/i.test(path), html: /\.html?$/i.test(path) };
      cache.set(key, doc);
    }
    write(doc, body);
  }
  doc ??= { lines: [], long: [] };
  if (doc.serial !== tab.serial) {
    doc.serial = tab.serial;
    if (tab.line) {
      doc.line = null;
      doc.seeking = tab.line;
      doc.source = true;
      doc.find = null;
    }
  }
  if (doc.seeking) {
    if (doc.seeking <= doc.lines.length) doc.line = doc.seeking;
    else file?.more?.();
    if (doc.line || !file?.nextOffset || file.error) doc.seeking = null;
  }
  const find = doc.find;
  const isModel = ui.fileKind(file?.relativePath ?? path) === "model";
  const canTogglePreview = doc.markdown || doc.html || (isModel && !file?.binary);
  const preview = canTogglePreview && !doc.source;
  const webPreview = isPage(doc) || (isModel && (file?.binary || !doc.source));
  const line = find?.query ? find.matches[find.index] : doc.line;
  const media = mediaOf(input, file);
  const copiesPath = doc.body === undefined || Boolean(file?.truncated);
  if (input.bare)
    return col({ key: "code-view", exit: "none", w: "full", grow: 1, minH: 0 }, [
      isCut(doc, file) ? cutLabel(file) : null,
      file?.loading ? null : content(input, doc, file, line, null),
    ]);
  return col({ key: "code-view", exit: "none", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      iconButton({
        key: "code-reveal",
        title: "Reveal in Files",
        symbol: "folder",
        onPress: () => open({ kind: "files", reveal: path }),
      }),
      label(path, "reference", {
        grow: 1,
        minW: 0,
        truncate: true,
        color: "text-weak",
        selectable: true,
      }),
      tab.side === "old" ? label("Before", "meta") : null,
      file?.loading
        ? null
        : ui.toolbarActions([
            media ? ui.openMediaButton({ key: "code-open", ...media }) : null,
            webPreview
              ? iconButton({
                  key: "code-reload",
                  title: "Reload preview",
                  symbol: "reload",
                  onPress: () => {
                    doc.revision = (doc.revision ?? 0) + 1;
                    if (doc.html) file?.reload?.();
                    if (isModel) input.renewModel(modelPath(input, file ?? {}));
                  },
                })
              : null,
            canTogglePreview
              ? iconButton({
                  key: "code-preview",
                  title: preview
                    ? "View source"
                    : doc.html
                      ? "Preview HTML"
                      : isModel
                        ? "Preview 3D"
                        : "Preview Markdown",
                  symbol: preview ? "code" : "eye",
                  onPress: () => {
                    doc.source = !doc.source;
                    doc.find = null;
                  },
                })
              : null,
            doc.body !== undefined
              ? ui.findButton("code-find", "Find in file", find, (next) => {
                  doc.source = true;
                  doc.find = next;
                })
              : null,
            ui.copyText({ text: copiesPath ? path : doc.body }, [
              iconButton({
                key: "code-copy",
                title: copiesPath ? "Copy path" : "Copy file contents",
                symbol: "copy",
                onPress: () => {},
              }),
            ]),
          ]),
    ]),
    find
      ? ui.findBar(key, find, doc.lines, () => {
          doc.find = null;
        })
      : null,
    isCut(doc, file) ? cutLabel(file) : null,
    file?.loading ? null : content(input, doc, file, line, find),
  ]);
};
