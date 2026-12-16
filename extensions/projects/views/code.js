const ui = require("./view");
const { col, row, label, rich, iconButton, radius } = ui;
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

function parseMarkdown(lines) {
  const blocks = [];
  let code = null;
  for (const line of lines) {
    if (line.startsWith("```")) {
      if (code) {
        blocks.push({ kind: "code", text: code.join("\n") });
        code = null;
      } else code = [];
    } else if (code) code.push(line);
    else if (line.match(/^#{1,6} /)) {
      blocks.push({
        kind: "heading",
        first: line.startsWith("# "),
        text: line.replace(/^#+ /, ""),
      });
    } else if (line.trim()) {
      const spans = line
        .replace(/^[-*] /, "•  ")
        .split("`")
        .flatMap((part, i) =>
          i % 2
            ? [{ text: part, mono: true, size: 13, color: "markdown-code" }]
            : part
                .split("**")
                .map((piece, k) =>
                  k % 2 ? { text: piece, weight: 600, color: "markdown-strong" } : piece,
                ),
        );
      blocks.push({ kind: "paragraph", spans });
    }
  }
  return blocks;
}

function markdown(doc) {
  doc.markdownBlocks ??= parseMarkdown(doc.lines);
  const blocks = doc.markdownBlocks.map((block, index) => {
    if (block.kind === "code")
      return col({ w: "full", pad: 12, radius: radius.lg, fill: "bg-weak", shrink: false }, [
        label(block.text, "reference", {
          wrap: true,
          selectable: true,
          color: "markdown-code",
        }),
      ]);
    if (block.kind === "heading")
      return label(block.text, block.first ? "title" : "card", {
        selectable: true,
        wrap: true,
        color: "markdown-heading",
        pt: index ? 10 : 0,
      });
    return rich(block.spans, {
      w: "full",
      selectable: true,
      wrap: true,
      ...ui.type.body,
      color: "text-strong",
    });
  });
  return col(
    {
      key: "markdown-preview",
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      px: 22,
      py: 14,
      gap: 10,
    },
    blocks,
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
      version: [key, line ?? 0],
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

function content(input, doc, file, line) {
  if (!file) return label("File unavailable", "body", { pad: 16 });
  if (file.binary) {
    const size = Math.min(64, (input.width ?? 340) - 64, (input.height ?? 415) - 132);
    return col({ key: "binary-preview", w: "full", grow: 1, minH: 0, center: true, gap: 16 }, [
      input.workspace.live
        ? label("Binary file", "body")
        : ui.image(
            {
              src: input.project.workspaceRoot + "/" + file.relativePath,
              size: Math.max(size, 32),
            },
            [label("No preview for this file", "body")],
          ),
      label(file.byteLength + " bytes", "meta"),
    ]);
  }
  if (doc.markdown && !doc.source) return markdown(doc);
  return codeRows(doc, doc.key, line);
}

module.exports = (input) => {
  const { threadId, tab, workspace, open } = input;
  const { path } = tab;
  const file = workspace.readFile(path);
  const key = "source-" + threadId + "-" + path + "-" + (tab.side ?? "new");
  const cache = workspace.documents ?? documents;
  if (!cache.has(key)) {
    const body = tab.side === "old" ? workspace.fileContents(path)?.oldContents : file?.contents;
    const lines = (body ?? "").replace(/\r?\n$/, "").split(/\r?\n/);
    if (!file?.loading) cache.set(key, { key, lines, body, markdown: /\.md$/i.test(path) });
  }
  const doc = cache.get(key) ?? { lines: [] };
  if (doc.serial !== tab.serial) {
    doc.serial = tab.serial;
    if (tab.line) {
      doc.line = tab.line <= doc.lines.length ? tab.line : null;
      doc.source = true;
      doc.find = null;
    }
  }
  const find = doc.find;
  const preview = doc.markdown && !doc.source;
  const line = find?.query ? find.matches[find.index] : doc.line;
  return col({ key: "code-view", w: "full", grow: 1, minH: 0 }, [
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
            doc.markdown
              ? iconButton({
                  key: "code-preview",
                  title: preview ? "View source" : "Preview Markdown",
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
    file?.truncated ? label("Showing the first 1 MiB", "meta", { px: 14, pb: 8 }) : null,
    file?.loading ? null : content(input, doc, file, line),
  ]);
};
