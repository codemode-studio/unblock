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
      /\/\/.*|# .*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[a-zA-Z_][a-zA-Z_0-9]*|[\d.]+|[ \t]+|./g,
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

function codeRows(doc, key, line) {
  const { lines } = doc;
  doc.highlighted ??= [];
  const gutterWidth = Math.max(40, 16 + String(lines.length).length * 8);
  return ui.virtualRows(
    { instantHeight: true },
    {
      key,
      scrollY: false,
      count: lines.length,
      estimatedRowHeight: 21,
      version: [key, line ?? 0, doc.revision ?? 0],
      ...(line ? { scrollToIndex: line - 1 } : {}),
      rowKey: (i) => "line-" + key + "-" + (i + 1),
      renderRow(i) {
        const active = i + 1 === line;
        const spans = (doc.highlighted[i] ??= highlight(lines[i]));
        return row(
          {
            key: "code-line-" + (i + 1),
            w: "full",
            align: "start",
            shrink: false,
            pr: 12,
            gap: 12,
            fill: active ? "surface-selected" : undefined,
          },
          [
            row(
              {
                key: "line-number-" + (i + 1),
                w: gutterWidth,
                h: 21,
                shrink: false,
                align: "center",
                justify: "end",
                role: "button",
                label: "Select line " + (i + 1),
                hover: "surface-hover",
                onPress: () => {
                  doc.line = active ? null : i + 1;
                  doc.find = null;
                },
              },
              [
                label(String(i + 1), "reference", {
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
      },
    },
  );
}

const isModelPath = (path) => /\.(blend|glb|gltf|stl|obj)$/i.test(path);
const isImagePath = (path) => /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(path);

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

/** What a page is drawn from: the file when its text was too long to read, else that text. */
function pageOf(input, doc, file) {
  const folder = input.cwd ?? input.project?.workspaceRoot;
  if (!file.truncated || input.tab.side === "old")
    return { html: doc.body ?? doc.lines.join("\n"), cwd: input.linked ? undefined : folder };
  const { root, rel, node } = placeOf(input, file);
  if (node) return { node };
  return {
    src: rel.replace(/[%?#]/g, encodeURIComponent),
    cwd: rel.startsWith("/") ? rel.slice(0, rel.lastIndexOf("/")) || "/" : root,
  };
}

function content(input, doc, file, line, find) {
  if (!file) return label("File unavailable", "body", { pad: 16 });
  const named = file.relativePath ?? input.tab.path ?? "";
  const isBlend = /\.blend$/i.test(named);
  const isModel = isModelPath(named) && (file.binary || !doc.source);
  const isImage = file.binary && isImagePath(named);
  const drawn = isModel || isImage || (file.binary && ui.mediaKind(named));
  const { root, rel, node } = drawn ? placeOf(input, file) : {};
  if (node) return node;
  const panelW = Math.max(240, Math.round(input.width ?? 480));
  const chromeH = 44 + (find ? 44 : 0) + (isCut(doc, file) ? 24 : 0);
  const panelH = Math.max(120, Math.round((input.height ?? 520) - chromeH));
  if (isModel) {
    return box({ key: "binary-preview", w: "full", grow: 1, minH: 0, clip: true }, [
      ui.webSurface({
        id: "code-3d-" + doc.key,
        kind: isBlend ? "blender" : "3d",
        title: nameOf(named),
        src: rel,
        cwd: root,
        width: panelW,
        height: panelH,
        open: true,
        chromeless: true,
        revision: doc.revision ?? 0,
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
  return codeRows(doc, doc.key, line);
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
    const lines = (body ?? "").replace(/\r?\n$/, "").split(/\r?\n/);
    if (doc) {
      doc.lines = lines;
      doc.body = body;
      doc.highlighted = [];
      doc.find = null;
    } else {
      doc = {
        key,
        lines,
        body,
        markdown: /\.md$/i.test(path),
        html: /\.html?$/i.test(path),
      };
      cache.set(key, doc);
    }
  }
  doc ??= { lines: [] };
  if (doc.serial !== tab.serial) {
    doc.serial = tab.serial;
    if (tab.line) {
      doc.line = tab.line <= doc.lines.length ? tab.line : null;
      doc.source = true;
      doc.find = null;
    }
  }
  const find = doc.find;
  const isModel = isModelPath(file?.relativePath ?? path);
  const canTogglePreview = doc.markdown || doc.html || (isModel && !file?.binary);
  const preview = canTogglePreview && !doc.source;
  const webPreview = isPage(doc) || (isModel && (file?.binary || !doc.source));
  const line = find?.query ? find.matches[find.index] : doc.line;
  const media = mediaOf(input, file);
  if (input.bare)
    return col({ key: "code-view", exit: "none", w: "full", grow: 1, minH: 0 }, [
      isCut(doc, file) ? label("Showing the first 1 MiB", "meta", { px: 14, pb: 8 }) : null,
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
                    if (doc.html) file?.retry?.();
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
            ui.copyText({ text: doc.body ?? path }, [
              iconButton({
                key: "code-copy",
                title: doc.body === undefined ? "Copy path" : "Copy file contents",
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
    isCut(doc, file) ? label("Showing the first 1 MiB", "meta", { px: 14, pb: 8 }) : null,
    file?.loading ? null : content(input, doc, file, line, find),
  ]);
};
