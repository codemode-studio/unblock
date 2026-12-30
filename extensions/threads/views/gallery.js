const ui = require("./view");
const { ago } = require("./issue");
const { box, col, row, icon, iconButton, label, radius } = ui;

const inset = 12;
const gap = 8;
const toolbarHeight = 44;
const footerHeight = 56;
/** How many entries before the last one shown the next ones are asked for. */
const ahead = 40;
const states = new Map();
const isText = (entry) =>
  entry.kind === "file" &&
  !/\.(pdf|xlsx?|docx?|pptx?|od[tsp]|rtf|epub|zip|tar|gz|tgz|7z)$/i.test(entry.path);
const mediaOf = (entry) =>
  entry.kind === "video" || entry.kind === "audio"
    ? entry.kind
    : entry.kind === "file" && ui.mediaKind(entry.path) === "pdf"
      ? "pdf"
      : null;
const symbols = { image: "image", video: "play", audio: "audio", html: "globe", model: "grid" };
const symbolOf = (entry) => symbols[entry.kind] ?? "file";
const folderOf = (path) => path.slice(0, Math.max(1, path.lastIndexOf("/")));

const source = (entry) =>
  entry.path.replace(/[%?#]/g, encodeURIComponent) +
  (entry.modifiedAt == null ? "" : "?" + entry.modifiedAt);

function sizeOf(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
}

function detail(entry, now) {
  return [
    entry.from === "user" ? "You" : "Agent",
    ago(entry.at, now),
    entry.sizeBytes == null ? null : sizeOf(entry.sizeBytes),
  ]
    .filter(Boolean)
    .join(" · ");
}

const focusOnOpen = (key, child) => ui.shortcuts({ keys: [], focus: key, onPress() {} }, [child]);

function stateOf(threadId) {
  if (!states.has(threadId))
    states.set(threadId, { tab: "media", path: null, left: null, query: "", field: 0, focus: 0 });
  return states.get(threadId);
}

function named(entry, missing) {
  return col({ w: "full", h: "full", center: true, gap: 4, px: 8 }, [
    icon(symbolOf(entry), "icon-weaker", 16),
    label(entry.name, "meta", { w: "full", truncate: true, textAlign: "center" }),
    missing ? label("Unavailable", "meta", { color: "text-weaker" }) : null,
  ]);
}

/** Where `entry` is on this machine, once it is. */
const here = ({ linked }, entry) => (linked ? linked.bring(entry, symbolOf(entry)).file : entry);

function tile(input, entry, width, height, choose) {
  const missing = entry.sizeBytes == null;
  const picture = entry.kind === "image" && !missing ? here(input, entry) : null;
  return ui.tooltip({ text: entry.name }, [
    row(
      {
        key: "gallery-" + entry.path,
        role: "button",
        label: missing ? entry.name + ", unavailable" : entry.name,
        focusable: true,
        onPress: () => choose(entry),
        w: width,
        h: height,
        shrink: false,
        center: true,
        clip: true,
        radius: radius.lg,
        fill: "bg-weak",
        border: "border-base",
        borderWidth: 0.5,
        hover: "surface-hover",
      },
      [
        picture
          ? ui.image(
              {
                src: source(picture),
                cwd: folderOf(picture.path),
                maxW: width,
                maxH: height,
                radius: radius.lg,
                cover: true,
                alt: entry.name,
              },
              [named(entry, false)],
            )
          : named(entry, missing),
      ],
    ),
  ]);
}

function fileRow(entry, now, choose) {
  const missing = entry.sizeBytes == null;
  return row(
    {
      key: "gallery-" + entry.path,
      role: "button",
      label: missing ? entry.name + ", unavailable" : entry.name,
      focusable: true,
      onPress: () => choose(entry),
      w: "full",
      h: 44,
      px: 10,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      press: "surface-press",
    },
    [
      icon(symbolOf(entry), missing ? "icon-weaker" : "icon-base", 16),
      col({ grow: 1, minW: 0 }, [
        label(entry.name, "control", { truncate: true }),
        label(detail(entry, now) + (missing ? " · Unavailable" : ""), "meta", { truncate: true }),
      ]),
    ],
  );
}

function tryAgain(message, retry, key) {
  return col({ w: "full", pad: 16, gap: 10, shrink: false }, [
    label(message, "body", { key: key + "-error", wrap: true, color: "status-danger" }),
    ui.button({ key: key + "-retry", title: "Try again", compact: true, onPress: retry }),
  ]);
}

function list(input, state, listed) {
  const { threadId, now } = input;
  const { entries } = listed;
  const choose = (entry) => {
    state.path = entry.path;
  };
  const files = state.tab === "files";
  const available = Math.max(0, (input.width ?? 520) - 2 * inset);
  const columns = files ? 1 : Math.max(2, Math.floor((available + gap) / (140 + gap)));
  const width = Math.floor((available - (columns - 1) * gap) / columns);
  const height = Math.round(width * 0.75);
  const rows = Math.ceil(entries.length / columns);
  const count = rows + (listed.moreError ? 1 : 0);
  const left = entries.findIndex(({ path }) => path === state.left);
  const drawn = ui.virtualRows(
    { instantHeight: true },
    {
      key: "gallery-" + state.tab + "-" + (listed.query && "find-" + listed.query + "-") + threadId,
      scrollY: false,
      shrink: false,
      count,
      estimatedRowHeight: files ? 44 : height + gap,
      version: [listed.version, input.linked?.version ?? 0, columns, width, files ? now : ""],
      ...(left >= 0 ? { scrollToIndex: Math.floor(left / columns) } : {}),
      rowKey: (index) =>
        index < rows ? "gallery-row-" + entries[index * columns].path : "gallery-more",
      renderRow(index) {
        if (index === rows) return tryAgain(listed.moreError, listed.retry, "gallery-more");
        const asked = input.linked?.asked;
        const asksMore = (index + 1) * columns > entries.length - ahead && listed.more();
        const line = files
          ? box({ w: "full", px: 4, shrink: false }, [fileRow(entries[index], now, choose)])
          : row(
              { w: "full", px: inset, pb: index === rows - 1 ? inset : gap, gap, shrink: false },
              entries
                .slice(index * columns, (index + 1) * columns)
                .map((entry) => tile(input, entry, width, height, choose)),
            );
        return asksMore || input.linked?.asked !== asked ? ui.rowWithCalls({}, [line]) : line;
      },
    },
  );
  return left < 0 ? drawn : focusOnOpen("gallery-" + state.left, drawn);
}

function openButton(key, input, entry) {
  const kind = mediaOf(entry);
  const file = kind && here(input, entry);
  return file ? ui.openMediaButton({ key, path: file.path, kind }) : null;
}

/** Whether an attachment opens over the thread. */
const opensOver = (entry) =>
  isText(entry) || ["html", "model"].includes(entry.kind) || !!mediaOf(entry);

/** The keys that go to the entries beside `entry`, and the buttons that do. */
function steps(entries, entry, go, name) {
  const index = entries.indexOf(entry);
  const step = (by, title, key) => {
    const next = entries[index + by];
    return iconButton({
      key,
      title,
      symbol: "left",
      rotate: by > 0 ? 180 : undefined,
      color: next ? "icon-base" : "icon-weaker",
      onPress: next ? () => go(next) : undefined,
    });
  };
  return {
    turn(by) {
      if (entries[index + by]) go(entries[index + by]);
    },
    buttons:
      entries.length > 1
        ? [step(-1, "Previous", name + "-previous"), step(1, "Next", name + "-next")]
        : [],
  };
}

function modal({ entry, among, go, linked, modelAt, room, readText, focusReturn, close }) {
  const audio = entry.kind === "audio";
  const width = audio ? 560 : Math.min(1120, room.width - 80);
  const height = audio ? 180 : Math.min(800, room.height - 80);
  const { turn, buttons } = steps(among, entry, go, "file-preview");
  const shown = ui.dialog(
    {
      key: "file-preview",
      title: entry.name,
      width,
      height,
      headerDivider: true,
      flush: true,
      trailingHeader: [openButton("file-preview-open", { linked }, entry), ...buttons],
      focusReturn,
      onDismiss: close,
    },
    [
      ui.audioKeys({ id: "preview" }, [
        col({ key: "file-" + entry.path, w: "full", grow: 1, minH: 0 }, [
          content(
            { threadId: "preview", linked, modelAt, readText, dialog: true },
            entry,
            width,
            height - 53,
          ),
        ]),
      ]),
    ],
  );
  return ui.shortcuts(
    {
      key: "file-preview-keys",
      keys: ["left", "right"],
      within: "file-preview",
      onPress: ({ index }) => turn(index ? 1 : -1),
    },
    [shown],
  );
}

function content(input, entry, width, height) {
  if (entry.sizeBytes == null)
    return ui.emptyState({ symbol: symbolOf(entry), title: entry.name, detail: "Unavailable" });
  if (entry.kind === "model") {
    const { file, node } = input.modelAt(entry);
    if (!file) return node;
    return ui.htmlPage({
      id: "gallery-" + input.threadId + "-" + entry.path,
      title: entry.name,
      model: file.path,
      revision: file.modifiedAt,
      width,
      height,
      wheelZooms: true,
      dialog: input.dialog,
    });
  }
  if (input.linked && !isText(entry) && !entry.drawn) {
    const { file, node } = input.linked.bring(entry, symbolOf(entry));
    if (!file) return node;
    entry = file;
  }
  const cwd = folderOf(entry.path);
  if (entry.kind === "image")
    return col({ w: "full", grow: 1, minH: 0, center: true }, [
      ui.image(
        {
          src: entry.drawn?.src ?? source(entry),
          cwd: entry.drawn?.cwd ?? cwd,
          maxW: width - 2 * inset,
          maxH: height - 2 * inset,
          radius: radius.lg,
          zoomable: true,
          framed: true,
          alt: entry.name,
        },
        [
          ui.emptyState({
            symbol: "image",
            title: entry.name,
            action:
              !entry.drawn && entry.path.startsWith("/")
                ? ui.openMedia({ path: entry.path }, [
                    ui.button({ key: "media-open", title: "Open image" }),
                  ])
                : undefined,
          }),
        ],
      ),
    ]);
  if (entry.kind === "html")
    return box({ w: "full", grow: 1, minH: 0, clip: true }, [
      ui.webSurface({
        id: "gallery-" + input.threadId + "-" + entry.path,
        kind: "html",
        title: entry.name,
        src: entry.path.split("/").pop().replace(/[%?#]/g, encodeURIComponent),
        cwd,
        width,
        height,
        open: true,
        chromeless: true,
        revision: entry.modifiedAt,
      }),
    ]);
  const kind = mediaOf(entry);
  if (kind)
    return ui.mediaViewer({
      id: input.threadId,
      path: entry.path,
      kind,
      name: entry.name,
      revision: entry.modifiedAt ?? 0,
      width,
      height,
    });
  const text = isText(entry) ? input.readText?.(entry, { width, height }) : null;
  if (text) return text;
  return ui.emptyState({
    symbol: symbolOf(entry),
    title: entry.name,
    action: ui.openFolder({ folder: folderOf(entry.path) }, [
      ui.button({ key: "gallery-folder", title: "Open folder" }),
    ]),
  });
}

function preview(input, state, entries, entry) {
  const width = Math.max(240, Math.round(input.width ?? 520));
  const panelHeight = Math.max(240, Math.round(input.height ?? 520));
  const height = panelHeight - toolbarHeight - footerHeight - 1;
  const go = (next) => {
    state.path = next.path;
  };
  const back = () => {
    state.left = entry.path;
    state.path = null;
  };
  const { turn, buttons } = steps(entries, entry, go, "gallery");
  return ui.shortcuts(
    {
      key: "gallery-keys",
      keys: ["left", "right", "escape"],
      within: "gallery-preview",
      onPress: ({ index }) => (index === 2 ? back() : turn(index ? 1 : -1)),
    },
    [
      focusOnOpen(
        "gallery-preview",
        ui.audioKeys({ id: input.threadId }, [
          col({ key: "gallery-preview", focusable: true, w: "full", h: panelHeight }, [
            ui.toolbar([
              iconButton({
                key: "gallery-back",
                title: "Back to gallery",
                symbol: "left",
                onPress: back,
              }),
              box({ grow: 1 }),
              ui.toolbarActions([
                entry.sizeBytes == null ? null : openButton("gallery-open", input, entry),
                ...buttons,
              ]),
            ]),
            col({ key: "gallery-content", w: "full", grow: 1, minH: 0 }, [
              content(input, entry, width, height),
            ]),
            ui.divider(),
            row({ w: "full", h: footerHeight, px: inset, gap: 8, align: "center", shrink: false }, [
              col({ grow: 1, minW: 0 }, [
                label(entry.name, "control", { weight: 500, truncate: true }),
                label(detail(entry, input.now), "meta", { truncate: true }),
              ]),
              ui.copyText({ text: entry.path }, [
                ui.button({
                  key: "gallery-copy",
                  title: "Copy path",
                  ...(width < 420 ? { symbol: "copy" } : {}),
                  onPress: () => {},
                }),
              ]),
            ]),
          ]),
        ]),
      ),
    ],
  );
}

module.exports = (input) => {
  const { threadId, lists } = input;
  const state = stateOf(threadId);
  if (!lists.isReady()) return null;
  const query = state.query.trim();
  const listed = lists.shown(state.tab, query);
  const { entries } = listed;
  const at = state.path && entries ? entries.findIndex(({ path }) => path === state.path) : -1;
  if (at >= 0) {
    if (at >= entries.length - ahead) listed.more();
    return preview(input, state, entries, entries[at]);
  }
  if (!query && lists.isEmpty())
    return ui.emptyState({ symbol: "image", title: "No media or files" });
  const files = state.tab === "files";
  function clear() {
    if (state.query) {
      state.query = "";
      state.field++;
      state.left = null;
    } else state.focus++;
  }
  function body() {
    if (listed.error) return tryAgain(listed.error, listed.refresh, "gallery");
    if (!entries) return null;
    if (entries.length) return list(input, state, listed);
    if (listed.query)
      return ui.emptyState({
        key: "gallery-empty",
        symbol: "find",
        title: files ? "No matching files" : "No matching media",
      });
    return ui.emptyState({
      symbol: files ? "file" : "image",
      title: files ? "No files" : "No media",
    });
  }
  return col({ key: "gallery-view", exit: "none", w: "full", grow: 1, minH: 0 }, [
    row({ w: "full", h: 48, px: inset, gap, align: "center", shrink: false }, [
      ui.segments(
        [
          { key: "media", title: "Media" },
          { key: "files", title: "Files" },
        ],
        state.tab,
        (tab) => {
          state.tab = tab;
          state.path = null;
          state.left = null;
        },
      ),
      ui.searchField(
        {
          id: "gallery-query-" + threadId + "-" + state.field,
          focusRequest: state.focus,
          placeholder: files ? "Find files" : "Find media",
          autoFocus: state.field > 0,
          initial: state.query,
          downTo: entries?.length ? "gallery-" + entries[0].path : undefined,
          onChange: ({ text }) => {
            state.query = text;
            state.left = null;
          },
          onEscape: clear,
        },
        state.query ? clear : null,
        false,
        true,
      ),
    ]),
    body(),
  ]);
};
module.exports.opensOver = opensOver;
module.exports.modal = modal;
module.exports.sourceOf = (entry) => ({ src: source(entry), cwd: folderOf(entry.path) });
