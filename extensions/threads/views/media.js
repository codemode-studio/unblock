const {
  audioStrip,
  fileKind,
  htmlPage,
  iconButton,
  mediaBlock,
  mediaKind,
  pdfCover,
  divider,
  box,
  col,
  row,
  icon,
  label,
  lacks,
  radius,
} = require("./view");

const REMOTE = /^(?:(?!file:)[a-z][a-z\d+.-]+:|\/\/)/i;
const LINK =
  /!?\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const TEXT = /\.(md|markdown|txt|csv|tsv)$/i;
const DEFINITION = /^ {0,3}\[[^\]]+\]:\s*\S/;

const kindOf = (path) => {
  const kind = fileKind(path);
  if (kind === "image" || kind === "model") return kind;
  return mediaKind(path) ?? (TEXT.test(path) ? "text" : null);
};

const COMMAS = /,(?:"((?:[^"]|"")*)"|([^,]*))/g;
const TABS = /\t(?:"((?:[^"]|"")*)"|([^\t]*))/g;
/** A link or emphasis in Markdown, for what it says. */
const MARKS = /!?\[([^\]]*)\]\([^)]*\)|\*\*|__|`/g;

const AUDIO_HEIGHT = 56;
const MODEL_HEIGHT = 420;
const MODEL_BESIDE_HEIGHT = 270;
const MODEL_GAP = 4;
const docWidth = 240;
const docHeight = 132;
const docLines = 8;

/** The files a line of Markdown shows when it is made of nothing else, or null. */
function filesOn(line) {
  if (!/^ {0,3}!?\[/.test(line)) return null;
  const files = [];
  const rest = line.replace(LINK, (_, title, angled, plain) => {
    const path = angled ?? plain;
    files.push({ title: title.trim(), path, kind: REMOTE.test(path) ? null : kindOf(path) });
    return "";
  });
  return files.length && !rest.trim() && files.every(({ kind }) => kind) ? files : null;
}

/**
 * Markdown as its text and the files it shows on lines of their own, in order. Files with nothing
 * but blank lines between them are together. The line a reply is still `streaming` can turn out to
 * be a sentence that starts with a link.
 */
function split(markdown, streaming) {
  const text = markdown ?? "";
  if (!text.includes("](")) return [{ text }];
  const parts = [];
  let fence = null;
  let blank = [];
  const last = () => parts.at(-1);
  const write = (line) => {
    if (!last()?.lines) parts.push({ lines: [] });
    else last().lines.push(...blank);
    blank = [];
    last().lines.push(line);
  };
  const written = text.split("\n");
  const open = streaming && !written.at(-1).startsWith("!") ? written.length - 1 : -1;
  for (const [index, line] of written.entries()) {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && !line.trim().slice(mark.length)) fence = null;
      write(line);
      continue;
    }
    if (mark) fence = mark;
    const files = mark || index === open ? null : filesOn(line);
    if (files) {
      if (!last()?.files) parts.push({ files: [] });
      last().files.push(...files);
      blank = [];
    } else if (line.trim()) write(line);
    else blank.push(line);
  }
  if (!parts.some(({ files }) => files)) return [{ text }];
  const definitions = written.filter((line) => DEFINITION.test(line));
  return parts.map(({ lines, files }) =>
    files
      ? { files }
      : {
          text: [
            ...lines,
            ...(definitions.length ? ["", ...definitions.filter((l) => !lines.includes(l))] : []),
          ].join("\n"),
        },
  );
}

/** A file that is gone, or that this thread may not show. */
const lostLine = ({ key, title, failed }) =>
  row({ key, w: "full", h: 20, gap: 8, align: "center" }, [
    icon("file", "icon-weaker", 14),
    label(failed ?? title, "meta", { truncate: true, minW: 0 }),
    failed ? null : label("Unavailable", "meta", { color: "text-weaker", shrink: false }),
  ]);

const line = (text, props) =>
  label(text, "count", { color: "text-weak", wrap: false, shrink: false, ...props });

const cellsOf = (written, comma) =>
  [...(comma + written).matchAll(comma === "," ? COMMAS : TABS)].map(
    ([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain,
  );

/** How a text or a table starts, small. */
function sheet({ path, at }) {
  const written = at.head.split(/\r?\n/).filter((text) => text.trim());
  const table = path.match(/\.(csv|tsv)$/i)?.[1].toLowerCase();
  if (table) {
    const rows = written.slice(0, 7).map((text) => cellsOf(text, table === "csv" ? "," : "\t"));
    const columns = Math.min(4, Math.max(...rows.map((cells) => cells.length)));
    const cell = (docWidth - 20 - 8 * (columns - 1)) / columns;
    return col(
      { w: "full" },
      rows.flatMap((cells, index) => [
        row(
          { w: "full", h: 20, px: 10, gap: 8, align: "center", shrink: false },
          Array.from({ length: columns }, (_, column) =>
            box({ w: cell, shrink: false }, [
              line(cells[column] ?? "", {
                truncate: true,
                ...(index ? { tabular: true } : { color: "text-strong", weight: 500 }),
              }),
            ]),
          ),
        ),
        divider(),
      ]),
    );
  }
  const plain = /\.txt$/i.test(path);
  return col(
    { w: "full", px: 12, py: 10, gap: plain ? 0 : 4 },
    written.slice(0, docLines).map((text) => {
      if (plain) return line(text);
      const heading = /^#{1,6}\s/.test(text);
      return line(
        text.replace(/^\s*(#{1,6}|>)\s+/, "").replace(MARKS, (_, linked) => linked ?? ""),
        { wrap: true, w: "full", ...(heading && { color: "text-strong", weight: 500 }) },
      );
    }),
  );
}

/** A document as a small picture of how it starts, with its name beneath. */
function document(file, open) {
  const { key, kind, title, at } = file;
  const symbol = { audio: "audio", model: "grid" }[kind] ?? "file";
  const face = icon(symbol, "icon-weaker", 20);
  const bare = row({ w: "full", h: docHeight, center: true }, [face]);
  const drawn =
    kind === "pdf" && at?.path && !at.held
      ? pdfCover({ id: key, path: at.path, revision: at.revision, width: docWidth }, bare)
      : at?.head?.trim()
        ? sheet(file)
        : bare;
  return col(
    {
      key,
      role: "button",
      label: "Open " + title,
      focusable: true,
      onPress: () => open(file),
      w: docWidth,
      gap: 6,
      shrink: false,
    },
    [
      box(
        {
          w: docWidth,
          h: docHeight,
          radius: radius.lg,
          clip: true,
          fill: "surface-1",
          border: "border-base",
          borderWidth: 0.5,
          hover: "surface-hover",
        },
        [drawn],
      ),
      label(title, "meta", { truncate: true, minW: 0 }),
    ],
  );
}

const recording = ({ key, title, at }) =>
  col({ key, w: "full", gap: 2, shrink: false }, [
    at
      ? audioStrip(
          { id: key, path: at.path, revision: at.revision },
          label("This recording can’t be played here", "meta"),
        )
      : box({ h: AUDIO_HEIGHT }),
    label(title, "meta", { truncate: true, minW: 0 }),
  ]);

/** A 3D model, live on the thread's own background. */
const model = (file, width, height, open) =>
  col({ key: "model-" + file.key, w: width, gap: 4, shrink: false }, [
    box({ w: width, h: height, hoverGroup: true, hoverTransition: 0.15 }, [
      file.at
        ? htmlPage({
            id: file.key,
            title: file.title,
            model: file.at.path,
            revision: file.at.revision,
            width,
            height,
          })
        : null,
      box({ pin: { top: 8, right: 8 }, revealOnHover: true, hoverTransition: 0.15 }, [
        iconButton({
          key: file.key,
          title: "Open full screen",
          symbol: "expand",
          fill: "surface-floating",
          border: "border-base",
          borderWidth: 0.5,
          onPress: () => open(file),
        }),
      ]),
    ]),
    label(file.title, "meta", { w: "full", truncate: true, textAlign: "center" }),
    file.at?.without?.length ? row({ w: "full", center: true }, [lacks(file.at.without)]) : null,
  ]);

/** Models two beside each other, the first of an odd number across the whole width. */
function models(files, width, open) {
  const odd = files.length % 2;
  const half = Math.floor((width - MODEL_GAP) / 2);
  const pairs = files
    .slice(odd)
    .flatMap((file, index, rest) => (index % 2 ? [] : [[file, rest[index + 1]]]));
  return [
    ...files.slice(0, odd).map((file) => model(file, width, MODEL_HEIGHT, open)),
    ...pairs.map((pair) =>
      row(
        { key: "models-" + pair[0].key, w: "full", gap: MODEL_GAP },
        pair.map((file) => model(file, half, MODEL_BESIDE_HEIGHT, open)),
      ),
    ),
  ];
}

/**
 * Files next to each other in a message: its images and videos as one block, then its 3D models,
 * then what can be heard, then the documents, then a line for each that is gone. A file's `at` is where it is on
 * this machine, undefined until it is there and null when it can't be. `open` hears which to show
 * larger.
 */
function group({ id, files, width, height, end, captions, open }) {
  const there = files.filter(({ at }) => at !== null);
  const visual = there.filter(({ kind }) => kind === "image" || kind === "video");
  const heard = there.filter(({ kind, at }) => kind === "audio" && !at?.held);
  const live = there.filter(({ kind, at }) => kind === "model" && !at?.held);
  const documents = there.filter((file) => ![visual, heard, live].flat().includes(file));
  return col({ w: "full", gap: 12, align: end ? "end" : "start" }, [
    visual.length
      ? mediaBlock({
          id,
          width,
          height,
          end,
          captions,
          items: visual.map((file) => ({
            index: files.indexOf(file),
            kind: file.kind,
            key: file.key,
            name: file.title,
            ...(file.at?.held
              ? { held: true }
              : file.at && {
                  path: file.kind === "image" ? file.at.src : file.at.path,
                  cwd: file.at.cwd,
                  revision: file.at.revision,
                }),
          })),
          onOpen: ({ index }) => open(files[index]),
        })
      : null,
    ...models(live, width, open),
    ...heard.map(recording),
    documents.length
      ? row(
          { w: "full", wrap: true, gap: 12 },
          documents.map((file) => document(file, open)),
        )
      : null,
    ...files.filter(({ at }) => at === null).map(lostLine),
  ]);
}

module.exports = { split, group };
