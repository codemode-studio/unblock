const {
  agentIcon,
  anchored,
  botPortrait,
  backdrop,
  box,
  button,
  chevron,
  citedPassage,
  commentBox,
  col,
  cover,
  copyText,
  dropFiles,
  elapsed,
  feedback,
  fieldAction,
  findBar,
  image,
  markdown,
  motion,
  fileKind,
  mediaKind,
  openUrl,
  pickFiles,
  dialog,
  dialogActions,
  divider,
  fold,
  icon,
  iconButton,
  label,
  menu,
  menuItem,
  radius,
  reveal,
  row,
  toolbarActions,
  selectionToolbar,
  shimmer,
  stopMark,
  submitField,
  swap,
  textField,
  tile,
  toolbarLayout,
  tooltip,
  virtualRows,
  rowWithCalls,
  htmlPage,
  wrapAnywhere,
  videoStill,
  menuLayout,
  segments,
} = require("./view");
const { approval, pending, question } = require("./request");
const {
  branchMenu,
  controls,
  machineMenu,
  machineSymbol,
  machineTitle,
  openModel,
} = require("./pickers");
const { formatResetTime } = require("./usage-limits");
const checkpointsUi = require("./checkpoints");
const { opensOver, sourceOf } = require("./gallery");
const citations = require("./citations");
const pageNotes = require("./page-notes");
const secrets = require("./secrets");
const media = require("./media");
const botMessage = require("./bot-message");
const references = require("./references");
const dock = require("./dock");
const { island, spinner } = require("./island");
const events = require("./events");
const subagents = require("./subagents");
const tags = require("./tags");
const { duration, seconds } = require("./time");

const column = 744;
const botColumn = 640;
const itemGap = 20;
const agentsGap = 2;
const timerGap = 4;
const bubbleGap = 12;
const footerGap = 4;
const aroundComposer = 240;
const doneShows = 2400;
const PEEK_AFTER_MS = 350;
const PROMPT_FOLDS = 160;
let transcripts = {};

const opened = new Set();
const openedTools = new Set();
const collapsedPlans = new Set();
let launches = 0;
let dropOverTarget = null;

function fileDropOverlay() {
  return col(
    {
      key: "file-drop-overlay",
      role: "status",
      label: "Drop files to attach",
      pin: { top: 4, right: 4, bottom: 4, left: 4 },
      center: true,
      radius: Math.max(0, radius.panel - 4),
      border: "border-focus",
      borderWidth: 1.5,
      fill: "surface-hover",
      enter: "none",
      exit: "none",
    },
    [
      row(
        {
          px: 16,
          py: 10,
          gap: 8,
          align: "center",
          radius: radius.panel,
          fill: "surface-floating",
          shadow: "floating",
        },
        [
          icon("attach", "text-interactive", 16),
          label("Drop files to attach", "card", { color: "text-strong" }),
        ],
      ),
    ],
  );
}
const previewedHtml = new Map();
const copiedTimers = new Map();
let answers = new Map();
let runtimeRequests = new Map();
const choices = new Map();
const local = new Map();
const unacknowledged = [];
let patched = 0;
let drawnRows = 0;
let now;
const drafting = {
  from: null,
  projectId: null,
  group: null,
  worktree: undefined,
  open: null,
  started: 0,
};

function bumpRowKey(threadId, key) {
  const derived = stateOf(threadId).derived;
  if (!derived) return;
  const index = derived.rows.findIndex((r) => r.key === key);
  if (index >= 0) derived.rowVersions[index] = ++drawnRows;
}

const redraws = new Map();

/** Draws a row again once a time in it has outgrown its room. */
function redrawIn(threadId, key, inSeconds) {
  clearTimeout(redraws.get(key));
  const timer = setTimeout(() => {
    redraws.delete(key);
    bumpRowKey(threadId, key);
  }, inSeconds * 1000);
  redraws.set(key, timer);
}

function markCopied(actionKey, onUpdate) {
  const prev = copiedTimers.get(actionKey);
  if (prev !== undefined) clearTimeout(prev);
  const timer = setTimeout(() => {
    if (copiedTimers.get(actionKey) === timer) {
      copiedTimers.delete(actionKey);
      onUpdate();
    }
  }, 1600);
  copiedTimers.set(actionKey, timer);
  onUpdate();
}

function formatMessageTime(value) {
  if (value == null || value === "") return "";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  const min = String(d.getMinutes()).padStart(2, "0");
  return h12 + ":" + min + " " + ampm;
}

function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
}

function replyPreview(text) {
  const single = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!single) return "Assistant response";
  return single.length > 140 ? single.slice(0, 139).trimEnd() + "…" : single;
}

function replyQuote(text) {
  const cleaned = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return "";
  const clipped = cleaned.length > 280 ? cleaned.slice(0, 279).trimEnd() + "…" : cleaned;
  return clipped.split("\n").slice(0, 6).join("\n");
}

function formatReplyPrefix(reply) {
  if (!reply?.quote) return "";
  const quote = citations.blockquote(reply.quote);
  return reply.sideChat ? "From a side chat:\n\n" + quote : quote;
}

/** The question behind `/side` or `/btw`, or null for any other message. */
function sideQuestion(message) {
  const command = /^\s*\/(?:side|btw)(?=\s|$)/i;
  if (!command.test(message)) return null;
  // Repeated, the second one would reach the agent, which can have a /btw of its own.
  return message.replace(/^(?:\s*\/btw(?=\s|$))+|^\s*\/side(?=\s|$)/i, "").trim();
}

function lookupMessage(detail, messageId) {
  if (!messageId || !detail?.messages) return null;
  if (typeof detail.messages.get === "function") return detail.messages.get(messageId) ?? null;
  if (Array.isArray(detail.messages)) {
    return detail.messages.find((m) => m.id === messageId) ?? null;
  }
  return null;
}

function lookupRun(detail, runId) {
  if (!runId || !detail?.runs) return null;
  if (typeof detail.runs.get === "function") return detail.runs.get(runId) ?? null;
  if (Array.isArray(detail.runs)) return detail.runs.find((r) => r.id === runId) ?? null;
  return null;
}

function makeReplyTarget(message) {
  return {
    id: message.id,
    messageId: message.messageId ?? message.id,
    preview: replyPreview(message.text),
    quote: replyQuote(message.text),
  };
}

function selectPassage(threadId, messageId, { text, ...place }) {
  const quote = text.replace(/\r\n/g, "\n").trim();
  stateOf(threadId).passage = quote
    ? { preview: replyPreview(quote), quote, cited: { ...place, text: quote, messageId } }
    : null;
}

const passageSurface = {
  radius: radius.panel,
  fill: "surface-floating",
  shadow: "floating",
};

/** Offers what can be done with the passage selected in a reply, over the selection. */
function passageToolbar(thread, state, { sideChat, canSend }) {
  if (state.citing) return citationEditor(thread, state, canSend);
  if (!state.passage) return null;
  const { cited } = state.passage;
  const cites = cited.text.length <= citations.most;
  if (!cites && !sideChat) return null;
  return selectionToolbar({ width: sideChat ? 240 : 80, height: 36 }, [
    row({ key: "passage-toolbar", pad: 4, gap: toolbarLayout.gap, ...passageSurface }, [
      cites
        ? button({
            key: "cite",
            title: "Cite",
            showTitle: true,
            symbol: "quote",
            compact: true,
            quiet: true,
            onPress() {
              state.citing = { ...cited, threadId: thread.threadId, comment: "" };
              state.passage = null;
            },
          })
        : null,
      sideChat
        ? button({
            key: "ask-in-side-chat",
            title: "Ask in side chat",
            showTitle: true,
            symbol: "comment",
            compact: true,
            quiet: true,
            onPress() {
              const quote = state.passage;
              state.passage = null;
              sideChat({ quote });
            },
          })
        : null,
    ]),
  ]);
}

/** Puts `link` where the composer's caret is, or in place of the citation `at`. */
function cite(state, link, at) {
  state.cited = { request: (state.cited?.request ?? 0) + 1, link, at };
}

/** Takes the comment on a passage or on part of a page, then puts it in the composer or sends it. */
function citationEditor(thread, state, canSend) {
  const { at, anchor, note, terminal, ...citing } = state.citing;
  const cancel = () => {
    state.citing = null;
    state.replyFocus++;
  };
  const save = () => {
    const comment = state.citing.comment.trim().slice(0, citations.most);
    const link = note
      ? pageNotes.format({ ...note, comment })
      : terminal
        ? citations.formatTerminal({ ...terminal, comment })
        : citations.format({ ...citing, machine: thread.machine, comment });
    cite(state, link, at);
    cancel();
  };
  const saveAndSend = () => {
    save();
    state.sendRequest++;
  };
  return selectionToolbar({ width: 320, height: 184, anchor, onCancel: cancel, onDismiss: save }, [
    commentBox({
      key: "citation",
      field: "citation-comment-" + thread.threadId,
      label: note ? "Comment on " + note.name : "Cite",
      text: state.citing.comment,
      onText: (text) => {
        if (state.citing) state.citing.comment = text;
      },
      cancel,
      save,
      send: canSend ? saveAndSend : null,
    }),
  ]);
}

let extensionChanges = [];

function patch(threadId, fields) {
  patched++;
  unacknowledged.push({ version: patched, threadId, fields });
}

function patchesSince(since) {
  while (unacknowledged.length && unacknowledged[0].version <= since) unacknowledged.shift();
  if (!unacknowledged.length) return null;
  const dirty = {};
  for (const { threadId, fields } of unacknowledged) {
    const prev = dirty[threadId];
    if (prev?.openPanel && fields.openPanel) {
      const openPanel = Array.isArray(prev.openPanel)
        ? [...prev.openPanel, fields.openPanel]
        : [prev.openPanel, fields.openPanel];
      dirty[threadId] = { ...prev, ...fields, openPanel };
    } else {
      dirty[threadId] = { ...prev, ...fields };
    }
  }
  return { version: patched, patches: dirty };
}

function stateOf(threadId) {
  let state = local.get(threadId);
  if (!state) {
    state = {
      comments: [],
      cited: null,
      fullPage: null,
      citing: null,
      referred: null,
      pageNotes: [],
      secrets: [],
      keptSecret: null,
      sendRequest: 0,
      sendSoon: false,
      adding: false,
      replyTo: null,
      parked: null,
      islandFolds: { toggled: null },
      reopens: 0,
      ran: null,
      done: null,
      replyFocus: 0,
      recalled: null,
      recalls: 0,
      focusNext: false,
      passage: null,
      peek: null,
      peekTimer: null,
      version: 0,
      received: 0,
      listVersion: 0,
      sent: 0,
      derived: null,
    };
    local.set(threadId, state);
  }
  return state;
}

function waitsOn(item) {
  if (item.status !== "waiting") return false;
  if (item.requestId && answers.has(item.requestId)) return false;
  const runtime = item.requestId ? runtimeRequests.get(item.requestId) : undefined;
  if (runtime?.status && runtime.status !== "pending") return false;
  return true;
}

function isLive(item) {
  return item.streaming || item.status === "running" || waitsOn(item);
}

function splitParagraphs(content, cut = 0) {
  const tail = cut ? content.slice(cut) : content;
  const parts = [];
  const separator = /\n\s*\n/g;
  let nextCut = cut;
  let start = 0;
  for (;;) {
    const match = separator.exec(tail);
    const part = tail.slice(start, match?.index).trim();
    if (part) {
      if (parts.length) nextCut = cut + start;
      parts.push(part);
    }
    if (!match) break;
    start = separator.lastIndex;
  }
  return { parts, nextCut };
}

function paragraphs(content) {
  return splitParagraphs(content).parts;
}

function firstLine(content) {
  return content.split("\n")[0];
}

const hidden = new Set(["checkpoint", "run_interrupt_request"]);

function stoppedLabel(status, decision) {
  if (decision === "decline") return "Declined";
  if (decision === "skip") return "Skipped";
  if (status === "interrupted") return "Interrupted";
  if (status === "cancelled" || decision === "cancel") return "Cancelled";
  return null;
}

function approvalLabel(resolution) {
  if (resolution?.note) return "Redirected";
  if (resolution?.label) return resolution.label;
  if (resolution?.decision === "acceptAlways") return "Always approved";
  if (resolution?.decision === "acceptForSession") return "Approved for session";
  if (resolution?.decision === "accept") return "Approved";
  return null;
}

function formatAnswers(map) {
  if (!map || typeof map !== "object") return null;
  const values = Object.values(map).map((value) => {
    if (Array.isArray(value)) return value.length ? value.join(", ") : "None selected";
    return value == null ? "" : String(value);
  });
  const nonEmpty = values.filter((value) => value.length > 0);
  return nonEmpty.length ? nonEmpty.join(" · ") : null;
}

function toolTime(item) {
  return item?.tracking ? elapsed("elapsed-" + item.id, item.startedAt, "reference") : null;
}

function formatToolJson(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isImagePath(path, mimeType) {
  if (mimeType && /^image\//i.test(mimeType)) return true;
  if (!path || typeof path !== "string") return false;
  return fileKind(path.split(/[?#]/)[0]) === "image";
}

function previewKindForPath(path) {
  if (!path || typeof path !== "string") return null;
  const clean = path.split(/[?#]/)[0].toLowerCase();
  const kind = fileKind(clean);
  if (kind === "model") return "model";
  return kind === "page" ? "html" : mediaKind(clean);
}

function stripFencedCode(content) {
  return String(content ?? "").replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "");
}

function linkPath(destination) {
  return destination.trim().replace(/^<|>$/g, "").split(/\s+/)[0];
}

function linksToPreview(content) {
  for (let at = content.indexOf("]("); at >= 0; at = content.indexOf("](", at + 2)) {
    const end = content.indexOf(")", at);
    if (end < 0) return false;
    if (previewKindForPath(linkPath(content.slice(at + 2, end)))) return true;
  }
  return false;
}

function extractMarkdownPreviews(content) {
  if (!content || !linksToPreview(content)) return [];
  const body = stripFencedCode(content);
  const found = [];
  const seen = new Set();
  let surfaces = 0;
  for (const match of body.matchAll(/(!)?\[([^\]\n]*)\]\(([^()\n]+)\)/g)) {
    const isEmbed = !!match[1];
    const alt = (match[2] ?? "").trim();
    const rawDest = linkPath(match[3] ?? "");
    if (!rawDest || seen.has(rawDest)) continue;
    const kind = previewKindForPath(rawDest);
    if (!kind) continue;
    if (kind === "html" && !isEmbed) continue;
    if (mediaCards[kind] ? !isEmbed : surfaces === 4) continue;
    if (!mediaCards[kind]) surfaces++;
    seen.add(rawDest);
    const title = alt || rawDest.split("/").pop() || rawDest;
    found.push({ kind, title, src: rawDest, embed: isEmbed && match[0] });
  }
  return found;
}

/** What a tool answered, out of the envelopes its provider put it in. */
function toolAnswer(value, depth = 0) {
  if (depth > 4) return null;
  const read = parseJsonObject(value) ?? value;
  if (Array.isArray(read))
    return read.map(({ text } = {}) => toolAnswer(text, depth + 1)).find(Boolean) ?? null;
  if (!read || typeof read !== "object") return null;
  const inner = read.structuredContent ?? (Array.isArray(read.content) ? read.content : null);
  return inner ? toolAnswer(inner, depth + 1) : read;
}

const stringOf = (value) => (typeof value === "string" && value ? value : undefined);

function inlineSurfaceForTool(item) {
  if (!item || item.type !== "dynamic_tool") return null;
  const out = toolAnswer(item.output);
  if (!out?.htmlRender) return null;
  const { attachmentId, title, height, heights } = out.htmlRender;
  return {
    title: title || "Page",
    attachmentId: stringOf(attachmentId),
    html: stringOf(out.html),
    height,
    heights,
  };
}

/** Where to load the image at `path` from: as the kernel says, or from the thread's folder without one. */
function imageAt(path, links) {
  const shown = links?.detail?.shownFiles;
  if (!shown) return { src: path, cwd: links?.cwd };
  return shown.image(links.threadId, path) ?? { src: elsewhere(links) ? "" : path };
}

/** Whether the thread runs on another machine, where its paths mean that machine's files. */
const elsewhere = (links) => links?.here === false;
const isUrl = (address) => /^https?:/i.test(address);

const mediaCards = {
  video: { symbol: "play", title: "Video" },
  audio: { symbol: "audio", title: "Audio" },
  pdf: { symbol: "file", title: "PDF" },
  model: { symbol: "grid", title: "3D model" },
};

const cards = {
  ...mediaCards,
  html: { symbol: "globe", title: "Page" },
};

const symbolOf = (name) => mediaCards[mediaKind(name)]?.symbol ?? "file";

/** Whether a file named in a sentence or a list is drawn under it, as those on their own lines are. */
const isDrawn = ({ kind, src }) => mediaCards[kind] && !isUrl(src);

function renderMediaChip(preview, key, links) {
  const cwd = links?.cwd;
  const onWeb = isUrl(preview.src);
  const { symbol, title } = cards[preview.kind];
  const isAbsolute = preview.src.startsWith("/") || preview.src.startsWith("file://");
  const fullPath = onWeb
    ? null
    : isAbsolute
      ? preview.src.replace(/^file:\/\//, "")
      : cwd
        ? cwd.replace(/\/$/, "") + "/" + preview.src.replace(/^\.\//, "")
        : null;
  const shows = fullPath && links.previewFile;
  const card = row(
    {
      key,
      ...(shows
        ? {
            role: "button",
            label: "Open " + preview.title,
            focusable: true,
            onPress: () => links.previewFile(entryAt(fullPath), key),
          }
        : {}),
      w: "full",
      px: 12,
      py: 10,
      gap: 10,
      align: "center",
      fill: "bg-weak",
      border: "border-base",
      borderWidth: 0.5,
      radius: radius.panel,
      hover: shows || onWeb ? "surface-hover" : undefined,
    },
    [
      row(
        {
          w: 30,
          h: 30,
          radius: radius.md,
          fill: "surface-1",
          center: true,
          shrink: false,
        },
        [icon(symbol, "text-interactive", 14)],
      ),
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(preview.title, "control", { color: "text-strong", weight: 500, truncate: true }),
        label(title + " · " + preview.src, "reference", {
          color: "text-weaker",
          truncate: true,
        }),
      ]),
      onWeb ? icon("open-file", "icon-weak", 14) : null,
    ],
  );
  return onWeb ? openUrl({ url: preview.src }, [card]) : card;
}

const pageInset = 16;

/** Where to read the page `spec` names: undefined until the kernel says, null when it can't. */
function pageSource({ html, attachmentId, src }, links) {
  if (html) return { html };
  const shown = links?.detail?.shownFiles;
  if (!shown) return src?.startsWith("/") ? { path: src } : null;
  const file = shown.page(links.threadId, attachmentId ?? src, !!attachmentId);
  return file && { path: file.path, revision: file.modifiedAt };
}

/** How tall a page is at `width` until it says so itself, from what the kernel measured of it. */
function measuredHeight({ height = 320, heights }, width) {
  if (!heights?.length) return height;
  const above = heights.findIndex(([measured]) => measured >= width);
  if (above === -1) return heights.at(-1)[1];
  const below = heights[above][0] === width ? above : Math.max(0, above - 1);
  return Math.max(heights[below][1], heights[above][1]);
}

/** The page `spec` names, live on the thread's own background. */
function pageIn(id, spec, links, width) {
  const source = pageSource(spec, links);
  const { title } = spec;
  const height = Math.max(80, Math.min(2000, measuredHeight(spec, width)));
  const place = { key: "page-" + id, w: "full", maxW: width };
  if (source === undefined) return box({ ...place, h: height });
  if (source === null)
    return row({ ...place, h: 80, center: true }, [
      label("Unable to load " + title, "body", { color: "text-weak" }),
    ]);
  return box({ ...place, hoverGroup: true, hoverTransition: 0.15 }, [
    htmlPage({
      id,
      title,
      ...source,
      width,
      height,
      onFollow: links?.follow,
      onOpenHere: links?.openHere,
    }),
    links?.threadId
      ? box({ pin: { top: 8, right: 8 }, revealOnHover: true, hoverTransition: 0.15 }, [
          iconButton({
            key: "page-full-" + id,
            title: "Open full screen",
            symbol: "expand",
            fill: "surface-floating",
            border: "border-base",
            borderWidth: 0.5,
            onPress: () => {
              stateOf(links.threadId).fullPage = {
                id,
                title,
                source,
                height,
                zoom: 1,
                follow: links.follow,
                openHere: links.openHere,
              };
            },
          }),
        ])
      : null,
  ]);
}

/** The page a person opened over the thread. */
function fullPage(threadId, room) {
  const state = threadId && stateOf(threadId);
  const open = state?.fullPage;
  if (!open) return null;
  const width = Math.round(Math.min(room.width * 0.92, 1176));
  const step = (by) => {
    const zoom = open.zoom + by;
    if (zoom >= 0.5 && zoom <= 2) state.fullPage = { ...open, zoom };
  };
  return dialog(
    {
      key: "full-page",
      title: open.title,
      width,
      flush: true,
      headerDivider: true,
      trailingHeader: [
        iconButton({
          key: "full-page-out",
          title: "Zoom out",
          symbol: "minus",
          onPress: open.zoom > 0.5 ? () => step(-0.25) : undefined,
        }),
        button({
          key: "full-page-zoom",
          title: Math.round(open.zoom * 100) + "%",
          label: "Reset zoom",
          compact: true,
          quiet: true,
          onPress: () => (state.fullPage = { ...open, zoom: 1 }),
        }),
        iconButton({
          key: "full-page-in",
          title: "Zoom in",
          symbol: "plus",
          onPress: open.zoom < 2 ? () => step(0.25) : undefined,
        }),
      ],
      focusReturn: "page-full-" + open.id,
      onDismiss: () => (state.fullPage = null),
    },
    [
      box({ w: "full", pad: pageInset, fill: "bg-base" }, [
        htmlPage({
          id: "full-" + open.id,
          title: open.title,
          ...open.source,
          width: width - 2 * pageInset,
          height: open.height,
          maxHeight: Math.round(Math.min(room.height * 0.86, room.height - 160)),
          zoom: open.zoom,
          dialog: true,
          onFollow: open.follow,
          onOpenHere: open.openHere,
        }),
      ]),
    ],
  );
}

/** The page a tool showed. */
const toolSurface = ({ item, spec }, links, width) =>
  pageIn("tool-surface-" + item.id, spec, links, width);

function hasToolDetail(item) {
  switch (item.type) {
    case "command_execution":
      return !!(item.input || item.output || item.stdout || item.stderr);
    case "file_change":
      return !!(item.diffStr || item.fileName || (item.oldStr != null && item.newStr != null));
    case "file_search":
      return !!(item.pattern || item.results?.length);
    case "web_search":
      return !!(item.query || item.results?.length);
    case "todo_list":
      return !!item.steps?.length;
    case "dynamic_tool":
      return !!(item.input != null || item.output != null || item.viewedImagePath);
    default:
      return false;
  }
}

function toolDetail(item, links) {
  const cwd = links?.cwd;
  const threadId = links?.threadId;
  const openFile = (rawPath, line = null) => {
    if (!cwd || !threadId || !rawPath) return;
    const target = fileTarget(line ? rawPath + ":" + line : rawPath, cwd);
    if (target) patch(threadId, { openPanel: target });
  };
  switch (item.type) {
    case "command_execution": {
      const cmd = item.input ?? "";
      const out = [item.output, item.stdout, item.stderr].filter(Boolean).join("\n").trim();
      const body = [
        cmd ? "$ " + cmd : "",
        out ? (out.length > 8000 ? out.slice(0, 8000) + "\n… (truncated)" : out) : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (!body) return null;
      return col({ w: "full", px: 14, pb: 12, gap: 6 }, [
        renderMarkdown(
          "tool-cmd-" + item.id,
          "```bash\n" + body + "\n```",
          links,
          false,
          column - 32,
        ),
      ]);
    }
    case "file_change": {
      const blocks = [];
      if (item.fileName && cwd && threadId) {
        blocks.push(
          row({ w: "full", gap: 8, align: "center" }, [
            row(
              {
                key: "open-change-" + item.id,
                role: "button",
                label: "Open " + item.fileName,
                focusable: true,
                h: 24,
                px: 8,
                gap: 6,
                align: "center",
                radius: radius.lg,
                fill: "surface-1",
                hover: "surface-2",
                onPress: () => openFile(item.fileName),
              },
              [
                icon("open-file", "icon-weak", 12),
                label("Open file", "meta", { color: "text-strong", weight: 500 }),
              ],
            ),
            row(
              {
                key: "diff-change-" + item.id,
                role: "button",
                label: "View diff for " + item.fileName,
                focusable: true,
                h: 24,
                px: 8,
                gap: 6,
                align: "center",
                radius: radius.lg,
                fill: "surface-1",
                hover: "surface-2",
                onPress: () =>
                  patch(threadId, { openPanel: { kind: "diff", path: item.fileName } }),
              },
              [
                icon("diff", "icon-weak", 12),
                label("View diff", "meta", { color: "text-strong", weight: 500 }),
              ],
            ),
          ]),
        );
      }
      if (item.diffStr) {
        const patchText =
          item.diffStr.length > 8000
            ? item.diffStr.slice(0, 8000) + "\n… (truncated)"
            : item.diffStr;
        blocks.push(
          renderMarkdown(
            "tool-diff-" + item.id,
            "```diff\n" + patchText + "\n```",
            links,
            false,
            column - 32,
          ),
        );
      }
      return blocks.length ? col({ w: "full", px: 14, pb: 12, gap: 8 }, blocks) : null;
    }
    case "file_search": {
      const results = (item.results ?? []).slice(0, 30);
      return col({ w: "full", px: 14, pb: 12, gap: 4 }, [
        item.pattern
          ? label("Pattern: " + item.pattern, "reference", { color: "text-weak", wrap: true })
          : null,
        ...results.map((entry, idx) => {
          const path = typeof entry === "string" ? entry : (entry?.path ?? entry?.file ?? "");
          if (!path) return null;
          return row(
            {
              key: "search-hit-" + item.id + "-" + idx,
              role: "button",
              label: "Open " + path,
              focusable: true,
              w: "full",
              px: 8,
              py: 4,
              gap: 6,
              align: "center",
              radius: radius.lg,
              hover: "surface-hover",
              onPress: () => openFile(path, entry?.line ?? null),
            },
            [
              icon("file", "icon-weaker", 12),
              label(path, "reference", {
                color: "text-interactive",
                truncate: true,
                grow: 1,
                minW: 0,
              }),
            ],
          );
        }),
      ]);
    }
    case "web_search": {
      const results = (item.results ?? []).slice(0, 12);
      return col({ w: "full", px: 14, pb: 12, gap: 4 }, [
        item.query
          ? label("Query: " + item.query, "meta", { color: "text-weak", wrap: true })
          : null,
        ...results.map((entry, idx) => {
          const url = typeof entry === "string" ? entry : entry?.url;
          const name = typeof entry === "string" ? entry : entry?.title || entry?.url || "";
          if (!name) return null;
          const itemRow = row(
            {
              key: "web-hit-" + item.id + "-" + idx,
              w: "full",
              px: 8,
              py: 4,
              gap: 6,
              align: "center",
              radius: radius.lg,
              hover: url ? "surface-hover" : undefined,
            },
            [
              icon("globe", "icon-weaker", 12),
              label(name, "meta", {
                color: url ? "text-interactive" : "text-weak",
                truncate: true,
                grow: 1,
                minW: 0,
              }),
            ],
          );
          return url && /^https?:\/\//i.test(url)
            ? openUrl({ url, onFollow: links?.follow }, [itemRow])
            : itemRow;
        }),
      ]);
    }
    case "todo_list": {
      return col({ w: "full", px: 14, pb: 12, gap: 6 }, [
        item.explanation
          ? label(item.explanation, "meta", { color: "text-weak", wrap: true })
          : null,
        ...(item.steps ?? []).map((step, idx) => {
          const done = step.status === "completed";
          const active = step.status === "in_progress";
          return row({ key: "todo-" + item.id + "-" + idx, w: "full", gap: 8, align: "center" }, [
            icon(
              done ? "done" : active ? "working" : "unread",
              done ? "status-success" : active ? "text-interactive" : "text-weaker",
              14,
            ),
            label(step.step ?? step.title ?? step.text ?? "", "control", {
              color: done ? "text-weak" : "text-strong",
              wrap: true,
              grow: 1,
              minW: 0,
            }),
          ]);
        }),
      ]);
    }
    case "dynamic_tool": {
      const blocks = [];
      if (item.viewedImagePath) {
        blocks.push(
          col({ w: "full", gap: 6 }, [
            image(
              {
                ...imageAt(item.viewedImagePath, links),
                maxW: 360,
                maxH: 240,
                radius: radius.lg,
                zoomable: true,
                alt: item.viewedImagePath,
              },
              [label(item.viewedImagePath, "reference", { color: "text-weak", wrap: true })],
            ),
            label(item.viewedImagePath, "reference", { color: "text-weaker", truncate: true }),
          ]),
        );
      }
      const inputJson = formatToolJson(item.input);
      if (inputJson && inputJson !== "{}") {
        const clipped = inputJson.length > 4000 ? inputJson.slice(0, 4000) + "\n…" : inputJson;
        blocks.push(
          col({ w: "full", gap: 4 }, [
            label("Input", "section"),
            renderMarkdown(
              "tool-in-" + item.id,
              "```json\n" + clipped + "\n```",
              links,
              false,
              column - 32,
            ),
          ]),
        );
      }
      const outputJson = formatToolJson(item.output);
      if (outputJson) {
        const clipped = outputJson.length > 6000 ? outputJson.slice(0, 6000) + "\n…" : outputJson;
        blocks.push(
          col({ w: "full", gap: 4 }, [
            label("Output", "section"),
            renderMarkdown(
              "tool-out-" + item.id,
              (outputJson.startsWith("{") || outputJson.startsWith("[")
                ? "```json\n"
                : "```text\n") +
                clipped +
                "\n```",
              links,
              false,
              column - 32,
            ),
          ]),
        );
      }
      return blocks.length ? col({ w: "full", px: 14, pb: 12, gap: 10 }, blocks) : null;
    }
    default:
      return null;
  }
}

function toolFailed(item) {
  return (
    item.status === "failed" ||
    (item.type === "command_execution" && typeof item.exitCode === "number" && item.exitCode !== 0)
  );
}

function toolRow(item, links, onToggle) {
  const running = item.status === "running" || item.status === "pending";
  const failed = toolFailed(item);
  const resolution = item.requestId ? answers.get(item.requestId) : undefined;
  const linked = item.approval;
  const stopped =
    stoppedLabel(
      item.status,
      item.toolNonExecutionKind === "declined" ? "decline" : resolution?.decision,
    ) ??
    (linked && stoppedLabel(linked.status, answers.get(linked.requestId)?.decision));
  const waiting = waitsOn(item) || (linked && waitsOn(linked));
  const glyph = stopped
    ? icon("close", "text-weaker", 14)
    : resolution
      ? icon("done", "status-success", 14)
      : waiting
        ? icon("attention", "status-warning", 14)
        : running
          ? icon("working", "text-interactive", 14)
          : failed
            ? icon("failed", "status-danger", 14)
            : icon("done", "status-success", 14);
  let title = item.title;
  let meta = null;
  let reply = null;
  switch (item.type) {
    case "command_execution":
      title ??= item.input;
      meta = failed && item.exitCode ? "exit " + item.exitCode : null;
      break;
    case "file_search":
      title ??= "Searched for " + (item.pattern ?? "files");
      meta = item.results ? item.results.length + " found" : null;
      break;
    case "web_search":
      title ??= item.query ? "Searched " + item.query : "Searched the web";
      break;
    case "file_change":
      title ??= item.fileName;
      break;
    case "todo_list": {
      const done = item.steps.filter((step) => step.status === "completed").length;
      title ??= "Updated the plan";
      meta = done + " of " + item.steps.length;
      break;
    }
    case "dynamic_tool":
      title ??= item.viewedImagePath
        ? "Viewed " + item.viewedImagePath.split("/").pop()
        : (item.toolName ?? "Tool call");
      break;
    case "approval_request":
      title = item.prompt?.match(/`([^`]+)`/)?.[1] ?? item.prompt ?? item.title ?? "Approval";
      meta = approvalLabel(resolution);
      break;
    case "user_input_request": {
      title = item.questions[0]?.question ?? item.title ?? "Question";
      const answered = formatAnswers(item.questionAnswer?.answers ?? resolution?.answers);
      if (resolution?.note) reply = resolution.note;
      else if (answered) reply = answered;
      else if (resolution)
        meta =
          resolution.decision === "skip"
            ? "Skipped"
            : (resolution.label ?? resolution.decision ?? "Answered");
      break;
    }
    default:
      title ??= noteText(item);
  }
  const took = item.startedAt && item.completedAt ? seconds(item.startedAt, item.completedAt) : 0;
  if (stopped && !resolution?.note) meta = stopped === title ? null : stopped;
  else if (!meta && took) meta = duration(took);
  const changes =
    item.type === "file_change" && (item.additions || item.deletions)
      ? row({ gap: 6, shrink: false }, [
          item.additions
            ? label("+" + item.additions, "reference", { color: "status-success" })
            : null,
          item.deletions
            ? label("−" + item.deletions, "reference", { color: "status-danger" })
            : null,
        ])
      : null;
  const approved = linked && !stopped && approvalLabel(answers.get(linked.requestId));
  const expandable = hasToolDetail(item) && !!onToggle;
  const isExpanded = expandable && openedTools.has(item.id);
  const line = row(
    {
      key: "tool-" + item.id,
      w: "full",
      minH: 36,
      py: 10,
      shrink: false,
      px: 14,
      gap: 10,
      align: "center",
      ...(expandable
        ? {
            role: "button",
            focusable: true,
            label: title ?? "Tool details",
            hover: "surface-hover",
            onPress: () => {
              if (openedTools.has(item.id)) openedTools.delete(item.id);
              else openedTools.add(item.id);
              onToggle();
            },
          }
        : {}),
    },
    [
      glyph,
      label(title, "control", {
        key: "tool-title-" + item.id,
        grow: 1,
        minW: 0,
        wrap: true,
        maxLines: 2,
        mono:
          (item.type === "command_execution" && !item.title) ||
          (item.type === "approval_request" && item.prompt?.includes("`")),
        color: (failed || waiting) && !resolution ? "text-strong" : "text-weak",
      }),
      approved ? label(approved, "meta", { shrink: false }) : null,
      changes ?? (meta ? label(meta, "reference", { shrink: false }) : toolTime(item)),
      expandable ? chevron(isExpanded) : null,
    ],
  );
  const inlineViewed =
    !isExpanded && item.type === "dynamic_tool" && item.viewedImagePath
      ? row({ w: "full", pl: 38, pr: 14, pb: 10 }, [
          image(
            {
              ...imageAt(item.viewedImagePath, links),
              maxW: 240,
              maxH: 160,
              radius: radius.lg,
              zoomable: true,
              alt: item.viewedImagePath,
            },
            [],
          ),
        ])
      : null;
  const detail = isExpanded ? toolDetail(item, links) : null;
  if (!reply && !detail && !inlineViewed) return line;
  return col({ key: "answered-" + item.id, w: "full", shrink: false }, [
    line,
    reply
      ? label(reply, "control", {
          color: "text-strong",
          wrap: true,
          pl: 38,
          pr: 14,
          pb: 10,
          mt: -4,
        })
      : null,
    inlineViewed,
    detail,
  ]);
}

const acceptedVerbs = { command: "Ran", "file-read": "Read", "file-change": "Edited" };
const requestSymbols = { command: "terminal", "file-read": "file", "file-change": "rename" };

function isDeclined(item) {
  return (
    item.toolNonExecutionKind === "declined" ||
    answers.get(item.requestId ?? item.approval?.requestId)?.decision === "decline"
  );
}

function workRow(item) {
  const command = item.requestId ? null : (item.input ?? item.title ?? item.toolName);
  const resolution = answers.get(item.requestId ?? item.approval?.requestId);
  const asked = item.type === "user_input_request";
  const stopped = stoppedLabel(item.status, isDeclined(item) ? "decline" : resolution?.decision);
  const failed = item.status === "failed";
  const secret = item.type === "secret_request";
  const verb =
    (secret ? secrets.outcome(item) : stopped) ??
    (failed
      ? "Failed"
      : resolution?.note
        ? "Redirected"
        : asked
          ? "Asked"
          : (acceptedVerbs[item.requestKind] ?? "Allowed"));
  const text = secret
    ? item.label
    : asked
      ? (item.questions[0]?.question ?? item.title ?? "Question")
      : typeof command === "string"
        ? command
        : (item.prompt?.match(/`([^`]+)`/)?.[1] ?? item.prompt ?? item.title ?? "Approval");
  const mono = item.type === "command_execution" || (!asked && !!item.prompt?.includes("`"));
  const reply =
    resolution?.note ??
    (asked ? formatAnswers(item.questionAnswer?.answers ?? resolution?.answers) : null);
  const symbol = secret
    ? "key"
    : asked
      ? "comment"
      : (requestSymbols[item.requestKind] ?? workWords[workKind(item)]?.symbol ?? "lock");
  const line = workLine({ key: "work-" + item.id }, symbol, [
    label(verb, "control", {
      key: "work-verb-" + item.id,
      color: failed ? "status-danger" : "text-weaker",
      shrink: false,
    }),
    label(text, mono ? "reference" : "control", {
      key: "work-text-" + item.id,
      color: "text-weak",
      grow: 1,
      minW: 0,
      truncate: true,
    }),
  ]);
  if (!reply) return line;
  return col({ key: "answered-" + item.id, w: "full", gap: 2 }, [
    line,
    label(reply, "control", { color: "text-strong", wrap: true, pl: 20 }),
  ]);
}

function workLog(item) {
  return (
    item.type === "approval_request" ||
    item.type === "user_input_request" ||
    item.type === "secret_request" ||
    isDeclined(item)
  );
}

function noticeRow(items, links, onToggle) {
  const [item] = items;
  if (!workLog(item)) return toolCard(items, links, onToggle);
  if (items.length === 1) return workRow(item);
  return col({ key: "work-log-" + item.id, w: "full", gap: 4 }, items.map(workRow));
}

const workWords = {
  command: { symbol: "terminal", verb: "ran", noun: "command" },
  stopped: { symbol: "terminal", verb: "stopped", noun: "command" },
  read: { symbol: "file", verb: "read", noun: "file" },
  edit: { symbol: "rename", verb: "edited", noun: "file" },
  triedEdit: { symbol: "rename", verb: "tried to edit", noun: "file" },
  search: { symbol: "find", title: "searched files" },
  web: { symbol: "globe", title: "searched the web" },
  plan: { symbol: "details", title: "updated the plan" },
  thread: { symbol: "comment", verb: "created", noun: "thread" },
  tool: { symbol: "hammer", verb: "used", noun: "tool" },
};
const workKinds = {
  command_execution: "command",
  file_change: "edit",
  file_search: "search",
  web_search: "web",
  todo_list: "plan",
  thread_created: "thread",
};

function workKind(item) {
  if (item.type !== "dynamic_tool") return workKinds[item.type];
  const name = item.toolName ?? item.title ?? "";
  if (item.viewedImagePath || /^read\b/i.test(name)) return "read";
  return /^(grep|glob)\b/i.test(name) ? "search" : "tool";
}

function noteText(item) {
  const text = item.title ?? item.message ?? item.summary ?? item.type.replaceAll("_", " ");
  return text.split("\n", 1)[0];
}

const briefKinds = new Set(["read", "search", "plan"]);

/** A command appears as soon as its agent starts writing it, before there is anything to name or run. */
function isUnwritten(item) {
  return (
    item.type === "command_execution" && item.status === "running" && !item.title && !item.input
  );
}

/** The call a live row names. A read or search still marked running beside another call is queued behind it. */
function latestRunning(items) {
  const running = items.filter(
    (item) => workKind(item) && (item.tracking || item.status === "running"),
  );
  return running.findLast((item) => !briefKinds.has(workKind(item))) ?? running.at(-1);
}

function namedCall(verb, item) {
  const name = item.title || (typeof item.input === "string" ? item.input : item.toolName);
  return {
    symbol: workWords[workKind(item)].symbol,
    text: typeof name === "string" ? verb + " · " + name.split("\n", 1)[0] : verb,
  };
}

function countedKind(item) {
  const kind = workKind(item);
  if (kind === "command" && (item.status === "cancelled" || item.status === "interrupted"))
    return "stopped";
  return kind === "edit" && item.status === "failed" ? "triedEdit" : kind;
}

function summarizeWork(all) {
  const counts = new Map();
  const files = new Set();
  for (const item of all) {
    const kind = countedKind(item);
    if (!kind) continue;
    const path = item.fileName ?? item.viewedImagePath ?? item.input?.file_path;
    const file = path && kind + ":" + path;
    if (files.has(file)) continue;
    if (file) files.add(file);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  if (counts.has("edit")) counts.delete("triedEdit");
  const running = latestRunning(all);
  if (!counts.size)
    return all.every((item) => item.type === "reasoning")
      ? { symbol: "thought", text: "Thought" }
      : { symbol: "info", text: noteText(all.at(-1)) };
  if (running) return namedCall("Running", running);
  const parts = Array.from(counts, ([kind, count]) => {
    const { title, verb, noun } = workWords[kind];
    return title ?? verb + " " + count + " " + noun + (count === 1 ? "" : "s");
  });
  const last = parts.pop();
  const text = parts.length ? parts.join(", ") + " and " + last : last;
  return {
    symbol: counts.size === 1 ? workWords[counts.keys().next().value].symbol : "hammer",
    text: text[0].toUpperCase() + text.slice(1),
  };
}

function summarizeLatest(item) {
  return item.status !== "running" && countedKind(item) === "command"
    ? namedCall("Ran", item)
    : summarizeWork([item]);
}

function summaryOf(entry) {
  return (entry.summary ??= summarizeWork(entry.tools ?? entry.fold));
}

function workLine(props, symbol, children, expanded) {
  return row({ w: "full", h: 22, gap: 6, align: "center", shrink: false, ...props }, [
    icon(symbol, "text-weaker", 14),
    ...children,
    expanded === undefined ? null : chevron(expanded),
  ]);
}

function toolsLine(items, open, props, { symbol, text } = summarizeWork(items)) {
  return workLine(
    { label: text, ...props },
    symbol,
    [
      label(text, "control", { color: "text-weak", minW: 0, truncate: true }),
      toolTime(items.find((item) => item.tracking)),
    ],
    open,
  );
}

function toolGroup(items, links, onToggle) {
  const key = "tools-" + items[0].id;
  const open = opened.has(key);
  return col({ key: "group-" + items[0].id, w: "full", gap: 8, shrink: false }, [
    toolsLine(items, open, {
      key,
      role: "button",
      focusable: true,
      onPress: () => {
        if (open) opened.delete(key);
        else opened.add(key);
        onToggle();
      },
    }),
    open ? toolCard(items, links, onToggle) : null,
  ]);
}

function thoughtTitle(item) {
  return firstLine(item.text.trim())
    .replaceAll(/[*_`#]/g, "")
    .trim();
}

/** What was sent to the agent besides the message itself. */
function instructionsFold(message, id, onToggle) {
  const record = message.context?.records?.find(({ kind }) => kind === "instructions");
  if (!record) return null;
  const key = "instructions-" + id;
  const open = openedTools.has(key);
  return col({ key: key + "-fold", maxW: 460, minW: 0, align: "end", gap: 6, shrink: false }, [
    row(
      {
        key,
        role: "button",
        focusable: true,
        label: open ? "Hide instructions" : "Show instructions",
        h: 24,
        px: 6,
        gap: 4,
        align: "center",
        radius: radius.sm,
        hover: "surface-hover",
        onPress: () => {
          if (open) openedTools.delete(key);
          else openedTools.add(key);
          onToggle();
        },
      },
      [label("Instructions", "meta", { color: "text-weaker" }), chevron(open)],
    ),
    open
      ? col(
          {
            key: key + "-text",
            maxW: 460,
            minW: 0,
            shrink: true,
            py: 10,
            px: 14,
            radius: radius.panel,
            border: "border-weak",
            borderWidth: 1,
          },
          [wrapAnywhere({}, [label(record.payload, "prose", { color: "text-weak", wrap: true })])],
        )
      : null,
  ]);
}

/** A long message another agent wrote, such as the task a subagent was given. */
const isAgentPrompt = ({ createdBy, text }) =>
  createdBy === "agent" && !!text && (text.length > PROMPT_FOLDS || text.trim().includes("\n"));

function promptToggle(key, text, open, onToggle) {
  return row(
    {
      key,
      role: "button",
      focusable: true,
      label: open ? "Hide prompt" : "Show prompt",
      minW: 0,
      gap: 8,
      align: "center",
      onPress: () => {
        if (open) openedTools.delete(key);
        else openedTools.add(key);
        onToggle();
      },
    },
    [
      icon("agent", "icon-weak", 14),
      open
        ? label("Prompt", "control", { color: "text-weak", grow: 1 })
        : label(firstLine(text.trim()), "control", {
            color: "text-strong",
            minW: 0,
            truncate: true,
          }),
      chevron(open),
    ],
  );
}

function thoughtRow(item, links, onToggle) {
  const thinking = item.streaming || item.status === "running";
  const text = item.text.trim();
  const expanded = openedTools.has(item.id);
  const took = item.startedAt && item.completedAt ? seconds(item.startedAt, item.completedAt) : 0;
  const title = thinking ? "Thinking" : "Thought";
  const line = thoughtTitle(item);
  return col({ key: "thought-block-" + item.id, w: "full", gap: 8, shrink: false }, [
    workLine(
      {
        key: "thought-" + item.id,
        role: "button",
        focusable: true,
        label: expanded ? "Hide thought" : "Show thought",
        onPress: () => {
          if (expanded) openedTools.delete(item.id);
          else openedTools.add(item.id);
          onToggle();
        },
      },
      "thought",
      [
        label(expanded ? title : line, "control", {
          color: "text-weak",
          minW: 0,
          truncate: true,
        }),
        expanded && took ? label(duration(took), "reference", { shrink: false }) : null,
      ],
      expanded,
    ),
    expanded
      ? col({ w: "full", pl: 20 }, [
          renderMarkdown("thought-text-" + item.id, text, links, item.streaming, column - 20),
        ])
      : null,
  ]);
}

function toolCard(items, links, onToggle) {
  const rows = [];
  items.forEach((item, i) => {
    if (i > 0) rows.push(divider());
    rows.push(toolRow(item, links, onToggle));
  });
  return col(
    {
      key: "tool-card-" + items[0].id,
      w: "full",
      fill: "bg-weak",
      radius: radius.panel,
      border: "border-base",
      borderWidth: 0.5,
      clip: true,
    },
    rows,
  );
}

function planCard(item, links, onToggle) {
  const collapsed = collapsedPlans.has(item.id);
  const isHit = links?.hit?.item.id === item.id;
  return col(
    {
      key: "plan-card-" + item.id,
      w: "full",
      fill: "bg-weak",
      radius: radius.panel,
      border: "border-base",
      borderWidth: 0.5,
      clip: true,
    },
    [
      row(
        {
          key: "plan-header-" + item.id,
          w: "full",
          h: 36,
          px: 14,
          gap: 8,
          align: "center",
          fill: "surface-1",
          shrink: false,
        },
        [
          icon("markdown", "text-interactive", 14),
          label(item.title || "Proposed Plan", "control", {
            color: "text-strong",
            weight: 500,
            grow: 1,
            minW: 0,
            truncate: true,
          }),
          toolbarActions([
            copyText({ text: item.markdown ?? "" }, [
              iconButton({
                key: "plan-copy-" + item.id,
                title: "Copy plan markdown",
                symbol: "copy",
                size: 24,
                color: "icon-weak",
              }),
            ]),
            iconButton({
              key: "plan-toggle-" + item.id,
              title: collapsed ? "Expand plan" : "Collapse plan",
              symbol: collapsed ? "right" : "down",
              size: 24,
              color: "icon-weak",
              onPress: () => {
                if (collapsed) collapsedPlans.delete(item.id);
                else collapsedPlans.add(item.id);
                onToggle?.();
              },
            }),
          ]),
        ],
      ),
      collapsed ? null : divider(),
      collapsed
        ? null
        : col({ w: "full", px: 16, py: 14 }, [
            renderMarkdown(
              item.id,
              item.markdown ?? "",
              links,
              item.streaming,
              column - 32,
              isHit ? links.hit : null,
            ),
          ]),
    ],
  );
}

function fileTarget(destination, cwd) {
  const location = destination.match(/(?::|#L)([1-9]\d*)$/);
  let path = location ? destination.slice(0, location.index) : destination;
  const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
  if (path.startsWith(prefix)) path = path.slice(prefix.length);
  if (path.startsWith("./")) path = path.slice(2);
  if (
    path.length > 4096 ||
    (location && !Number.isSafeInteger(Number(location[1]))) ||
    path.startsWith("~") ||
    /[\\:?#]|\p{Cc}/u.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return null;
  return { kind: "code", path, line: location ? Number(location[1]) : null };
}

/** The path a link names on the machine of the thread that works in `cwd`, or null for no file. */
function pathOf(destination, cwd) {
  if (/^(?:[#~]|(?!file:)[a-z][a-z\d+.-]*:(?!\d))/i.test(destination)) return null;
  let path = destination.replace(/^file:\/\/(?:localhost)?/, "").replace(/(?::|#L)[1-9]\d*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {}
  return path.startsWith("/") ? path : cwd.replace(/\/$/, "") + "/" + path;
}

function spans(content, links, style) {
  const targets = new Map();
  const out = [];
  const append = (part) =>
    part.split("**").forEach((piece, k) => {
      if (piece) out.push(k % 2 ? { text: piece, weight: 600 } : piece);
    });
  content.split("`").forEach((part, i) => {
    if (i % 2) return out.push({ text: part, mono: true, size: 13 });
    let start = 0;
    if (links?.cwd)
      for (const match of part.matchAll(/\[([^\]\n]+)\]\(([^()\n]+)\)/g)) {
        const target = fileTarget(match[2], links.cwd);
        if (!target) continue;
        append(part.slice(start, match.index));
        const href = "file-" + targets.size;
        targets.set(href, target);
        out.push({ text: match[1], href, underline: true, color: "text-interactive" });
        start = match.index + match[0].length;
      }
    append(part.slice(start));
  });
  if (targets.size && style)
    style.onLink = ({ href }) => {
      const openPanel = targets.get(href);
      if (openPanel) patch(links.threadId, { openPanel });
    };
  return out;
}

function locate(hit, cwd) {
  const { item, query } = hit;
  const user = item.type === "user_message";
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"),
    "gi",
  );
  const parts = user ? [item.text] : paragraphs(item.text ?? item.markdown ?? "");
  const key = (i) => (user ? "user-" + item.id : item.id + "-" + i);
  let remaining = hit.occurrence;
  for (const [i, part] of parts.entries()) {
    const visible = user
      ? part
      : spans(part, { cwd })
          .map((piece) => piece.text ?? piece)
          .join("");
    for (const match of visible.matchAll(pattern)) {
      if (!remaining--)
        return { key: key(i), start: match.index, end: match.index + match[0].length };
    }
  }
  return { key: key(0), start: 0, end: Infinity };
}

function commandKey(item) {
  const ref = item.nativeItemRef;
  return ref?.strength === "strong" && ref.driver && ref.nativeId && item.runId
    ? JSON.stringify([item.runId, item.providerTurnId, ref.driver, ref.nativeId])
    : null;
}

function withApprovals(items, working) {
  const asked = items.filter((item) => item.type === "approval_request");
  const commands = new Map();
  if (asked.length)
    for (const item of items) {
      const key = item.type === "command_execution" ? commandKey(item) : null;
      if (key) commands.set(key, item);
    }
  const approvals = new Map();
  const skip = new Set();
  for (const item of asked) {
    const command = commands.get(commandKey(item));
    if (!command) continue;
    approvals.set(command, item);
    skip.add(item);
  }
  const shown = [];
  for (const item of items) {
    if (skip.has(item)) continue;
    const tracking =
      !!working &&
      item.type === "command_execution" &&
      item.status === "running" &&
      item.runId === working.id;
    const asking = approvals.get(item);
    shown.push(tracking || asking ? { ...item, tracking, approval: asking } : item);
  }
  return shown;
}

const QUOTED_LINES = 6;

/** What a person quoted from a terminal, as it was printed. */
function terminalCard(key, { text }) {
  const lines = text.split("\n");
  const rest = lines.length - QUOTED_LINES;
  return row(
    { key, w: "full", px: 10, py: 8, gap: 8, align: "start", radius: radius.lg, fill: "bg-base" },
    [
      row({ h: 21, align: "center", shrink: false }, [icon("terminal", "icon-weak", 14)]),
      col({ grow: 1, minW: 0 }, [
        ...lines
          .slice(0, QUOTED_LINES)
          .map((line, index) =>
            label(line || " ", "code", { key: key + "-line-" + index, truncate: true }),
          ),
        rest > 0
          ? label(rest === 1 ? "1 more line" : rest + " more lines", "meta", {
              color: "text-weaker",
            })
          : null,
      ]),
    ],
  );
}

/** The delegates of the models a sent message names, to draw beside their names and open. */
function delegatesIn(item, links) {
  const found = tags.delegatesOf(item.text, links.detail?.subagents, {
    threadId: links.threadId,
    runId: item.runId,
  });
  const drawn = Array.from(found, ([at, subagent]) => {
    const key = "tag-" + (item.id ?? "pending") + "-" + at;
    return { at, subagent, ...subagents.inline(key, subagent) };
  });
  return {
    drawn,
    version: drawn
      .map(({ subagent, width }) => ":" + subagent.id + subagent.status + width)
      .join(""),
    open(href) {
      const subagent = found.get(tags.numberIn(href));
      if (subagent && subagents.opens(subagent)) openSubagent(links, subagent);
      return !!subagent;
    },
  };
}

/** What a person wrote, each passage they cited as a card with their comment under it. */
function userParts(id, content, links, hit, onToggle, pictures) {
  const draw = (key, text, found) =>
    renderMarkdown(key, text, links, false, 432, found, onToggle, undefined, true);
  const parts = citations.split(content);
  if (!parts.some(citations.cited)) return content.trim() ? [draw(id, content, hit)] : [];
  const words = hit?.query?.toLowerCase();
  return parts
    .flatMap((part) => {
      const comment = citations.cited(part)?.comment;
      return comment ? [part, { text: comment }] : [part];
    })
    .map(({ text, citation, note, terminal }, index) => {
      const key = id + "-" + index;
      if (note) return pageNoteCard(key, note, links, pictures.get(note.picture));
      if (citation) return citedCard(key, citation, links);
      if (terminal) return terminalCard(key, terminal);
      const found = words && text.toLowerCase().includes(words) ? hit : null;
      if (found) hit = null;
      return draw(key, text, found);
    });
}

const noteCard = { w: 320, h: 140 };

/** What a person commented on in a page: its picture and its name. Pressing it opens the page. */
function pageNoteCard(key, { name, url }, links, picture) {
  return col(
    {
      key,
      role: "button",
      label: "Open the page",
      focusable: true,
      w: noteCard.w,
      minW: 0,
      shrink: true,
      clip: true,
      radius: radius.lg,
      fill: "bg-base",
      onPress: () => patch(links.threadId, { openPanel: { kind: "browser", url } }),
    },
    [
      picture
        ? image(
            {
              src: picture.imgSrc,
              cwd: picture.cwd ?? links.cwd,
              maxW: noteCard.w,
              maxH: noteCard.h,
              cover: true,
              alt: name,
            },
            [box({ w: "full", h: 40 })],
          )
        : null,
      row({ w: "full", px: 10, py: 6, gap: 8, align: "center" }, [
        icon("point", "icon-weak", 14),
        label(name, "meta", { color: "text-weak", minW: 0, truncate: true }),
        label(pageNotes.place(url), "meta", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: "text-weaker",
        }),
      ]),
    ],
  );
}

function citedCard(key, { threadId, messageId, prefix, text, suffix }, links) {
  const here = threadId === links.threadId;
  return col(
    {
      key,
      role: "button",
      label: "Show cited message",
      focusable: true,
      w: "full",
      px: 10,
      py: 6,
      radius: radius.lg,
      fill: "bg-base",
      onPress: () =>
        here ? links.show?.(messageId) : patch(links.threadId, { openThread: threadId }),
    },
    [
      citedPassage({
        before: prefix,
        text,
        after: suffix,
        size: 13,
        lineHeight: 20,
        corner: radius.sm,
      }),
    ],
  );
}

/** The tab for a file on the thread's machine, beside its own folder when it is outside `cwd`. */
function skillTab(path, cwd) {
  if (cwd && path.startsWith(cwd + "/"))
    return { kind: "code", path: path.slice(cwd.length + 1), line: null };
  const at = path.lastIndexOf("/");
  return {
    kind: "code",
    path: path.slice(at + 1),
    line: null,
    checkout: { cwd: path.slice(0, at), branch: null },
  };
}

/** Shows the thread, bot, routine, folder or skill that `href` names, and says whether it named one. */
function openReference(threadId, href, place, previewFile) {
  if (href.startsWith("unblock://")) {
    const skill = href.match(/^unblock:\/\/skill\/(.+)/)?.[1];
    const file = skill && references.skillFile(place, skill);
    const isOutside = place?.machine && !file?.startsWith(place.folder + "/");
    if (file && (place.isBot || isOutside)) previewFile?.(entryAt(file), null);
    else if (file) patch(threadId, { openPanel: skillTab(file, place.folder) });
    const target = href.match(/^unblock:\/\/thread\/([^#]+)/)?.[1];
    if (target) patch(threadId, { openThread: target });
    const bot = href.match(/^unblock:\/\/bot\/(.+)/)?.[1];
    if (bot) patch(threadId, { openBot: bot });
    const routine = href.match(/^unblock:\/\/routine\/(.+)/)?.[1];
    if (routine) patch(threadId, { openRoutine: routine });
    return true;
  }
  if (!href.endsWith("/") || /^(?:[a-z][a-z\d+.-]*:|\/|~|\.\.)/i.test(href)) return false;
  patch(threadId, { openPanel: { kind: "files", reveal: decoded(href.slice(0, -1)) } });
  return true;
}

/** Shows what the reference `source` in a composer names, when that is in this window. */
function openNamed(threadId, source, place, previewFile) {
  const href = references.hrefOf(source);
  if (openReference(threadId, href, place, previewFile)) return;
  const openPanel = fileTarget(decoded(href), "/");
  if (openPanel) patch(threadId, { openPanel });
}

function decoded(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The files `shown` in a message, each with where it is on this machine. */
function placed(id, shown, links) {
  const files = links?.detail?.shownFiles;
  return shown.map((file, index) => {
    const path =
      links?.cwd || file.path.startsWith("/") ? pathOf(file.path, links?.cwd ?? "/") : null;
    const at = !path
      ? null
      : files
        ? (file.kind === "model" ? files.model : files.file)(links.threadId, path)
        : { path, revision: 0, ...sourceOf({ path }) };
    const title = file.title || file.path.split("/").pop();
    const failed = at?.failed;
    return {
      ...file,
      key: "media-" + id + "-" + index,
      title,
      path,
      at: failed ? null : at,
      failed,
    };
  });
}

/** Shows `file` larger over the thread, with the others of its message beside it. */
function openShown(files, links) {
  const entryOf = ({ key, kind, path, at, title }) => ({
    ...(path
      ? entryAt(elsewhere(links) || kind === "model" ? path : (at?.path ?? path))
      : { ...attachedEntry({ name: title, path: key }), kind: "image", drawn: at }),
    name: title,
    modifiedAt: at?.revision ?? 0,
  });
  const among = files.filter(({ kind, at }) => at !== null && (kind !== "audio" || at?.held));
  const entries = among.map(entryOf);
  return (file) => {
    const entry = entries[among.indexOf(file)];
    if (entry) links?.previewFile?.(entry, file.key, entries);
  };
}

/** The part of a message with the match `hit` is at, and that match counted from its start. */
function hitIn(parts, hit) {
  let occurrence = hit?.occurrence ?? 0;
  if (!hit?.query) return { hit };
  const query = hit.query.toLowerCase();
  for (const part of parts) {
    const count = (part.text ?? "").toLowerCase().split(query).length - 1;
    if (occurrence < count) return { part, hit: { ...hit, occurrence } };
    occurrence -= count;
  }
  return {};
}

/** Markdown with the files it shows on lines of their own drawn where they are. */
function renderMarkdown(
  id,
  content,
  links,
  streaming = false,
  maxWidth = column,
  hit = null,
  onToggle = null,
  onSelect = undefined,
  asReferences = false,
) {
  const activeHit = hit ?? (links?.hit?.item.id === id ? links.hit : null);
  const parts = media.split(content, streaming);
  if (!parts.some(({ files }) => files))
    return renderProse(
      id,
      content,
      links,
      streaming,
      maxWidth,
      activeHit,
      onToggle,
      onSelect,
      asReferences,
    );
  const files = placed(
    id,
    parts.flatMap((part) => part.files ?? []),
    links,
  );
  const open = openShown(files, links);
  const found = hitIn(parts, activeHit);
  let taken = 0;
  return col(
    { w: "full", gap: 12 },
    parts.map((part, index) => {
      const partId = index ? id + "~" + index : id;
      if (part.files) {
        const from = taken;
        taken += part.files.length;
        return media.group({
          id: partId,
          files: files.slice(from, taken),
          width: maxWidth,
          open,
        });
      }
      return renderProse(
        partId,
        part.text,
        links,
        streaming && index === parts.length - 1,
        maxWidth,
        found.part === part ? found.hit : null,
        onToggle,
        onSelect,
        asReferences,
      );
    }),
  );
}

function renderProse(
  id,
  content,
  links,
  streaming,
  maxWidth,
  activeHit,
  onToggle,
  onSelect,
  asReferences,
) {
  const previews = extractMarkdownPreviews(content);
  const embeds = streaming ? previews.filter(({ kind }) => mediaCards[kind]) : previews;
  const text = previews.reduce(
    (rest, { embed, title, ...preview }) =>
      embed ? rest.replace(embed, () => (isDrawn(preview) ? title : "")) : rest,
    content ?? "",
  );
  const inside = embeds.filter(isDrawn).map(({ src, ...embed }) => ({ ...embed, path: src }));
  const files = placed(id + "~in", inside, links);
  const delegates = asReferences ? (links?.delegates?.drawn ?? []) : [];
  const drawnText = {
    id,
    text,
    cwd: links?.cwd,
    elsewhere: elsewhere(links),
    images: links?.detail?.shownFiles?.within(links.threadId, text),
    onLoadImage: links?.detail?.shownFiles
      ? ({ src }) => links.detail.shownFiles.load(src)
      : undefined,
    streaming: !!streaming,
    references: asReferences,
    skills: asReferences ? references.skillsIn(links?.refer, text) : undefined,
    selectable: true,
    onSelect,
    maxWidth,
    ...(activeHit?.query
      ? {
          highlightQuery: activeHit.query,
          highlightOccurrence: activeHit.occurrence,
          highlightKey: "thread-match",
        }
      : {}),
    onLink: links?.threadId
      ? ({ href }) => {
          if (!href) return;
          const trimmed = href.trim();
          if (links.delegates?.open(trimmed)) return;
          if (openReference(links.threadId, trimmed, links.refer, links.previewFile) || !links.cwd)
            return;
          let candidate = trimmed;
          if (trimmed.startsWith("t3-context://")) {
            const rest = trimmed.slice("t3-context://".length);
            const slash = rest.indexOf("/");
            candidate = slash >= 0 ? rest.slice(slash + 1) : rest;
          }
          const openPanel = fileTarget(decoded(candidate), links.cwd);
          if (openPanel) patch(links.threadId, { openPanel });
          const path = !openPanel && elsewhere(links) && pathOf(candidate, links.cwd);
          if (path) links.previewFile?.(entryAt(path), null);
        }
      : undefined,
    onFollow: links?.follow,
    onOpenHere: links?.openHere,
    onMedia:
      links?.previewFile && links.here
        ? ({ path }) => links.previewFile(entryAt(path), null)
        : undefined,
    onPreviewHtml: onToggle
      ? ({ index, language, source }) => {
          const cur = previewedHtml.get(id);
          if (cur && cur.index === index) previewedHtml.delete(id);
          else previewedHtml.set(id, { index, language, source });
          onToggle();
        }
      : undefined,
  };
  const mdNode = delegates.length
    ? markdown(
        { ...drawnText, delegates: delegates.map(({ at, width }) => ({ at, width })) },
        delegates.map(({ node }) => node),
      )
    : markdown(drawnText);
  const htmlPreview = previewedHtml.get(id);
  if (!htmlPreview && embeds.length === 0) return mdNode;
  const surfaceW = Math.max(280, Math.min(maxWidth, column));
  return col({ w: "full", gap: 12 }, [
    mdNode,
    files.length
      ? media.group({ id: id + "~in", files, width: maxWidth, open: openShown(files, links) })
      : null,
    htmlPreview
      ? pageIn(
          "fence-" + id + "-" + htmlPreview.index,
          { title: "HTML preview", html: htmlPreview.source },
          links,
          surfaceW,
        )
      : null,
    ...embeds.map((embed, idx) =>
      isDrawn(embed)
        ? null
        : embed.kind === "html" && !isUrl(embed.src)
          ? pageIn("embed-" + id + "-" + idx, embed, links, surfaceW)
          : renderMediaChip(embed, "media-" + id + "-" + idx, links),
    ),
  ]);
}

function openSubagent({ threadId, bot }, { childThreadId: chat, ...subagent }) {
  if (subagent.remoteChild) return patch(threadId, subagents.openingOf(subagent));
  if (bot) return patch(threadId, { openThread: chat });
  patch(threadId, {
    openPanel: { kind: "subagents", title: subagents.titleOf(subagent), side: { chat } },
  });
}

function peekAt(threadId, item, inside) {
  const state = stateOf(threadId);
  clearTimeout(state.peekTimer);
  if (inside) state.peekTimer = setTimeout(() => (state.peek = item.id), PEEK_AFTER_MS);
  else state.peek = null;
}

function agentRow(item, links) {
  return subagents.rowOf(item, {
    providers: links.providers,
    records: links.detail?.subagents,
    stop: links.stopSubagent,
    open(subagent) {
      peekAt(links.threadId, item, false);
      openSubagent(links, subagent);
    },
    onHover: ({ inside }) => peekAt(links.threadId, item, inside),
  });
}

function workBlocks(items) {
  const blocks = [];
  let tools = [];
  const flush = () => {
    if (tools.length) blocks.push({ tools });
    tools = [];
  };
  for (const item of items) {
    if (item.requestId && waitsOn(item)) continue;
    if (item.type === "secret_request" && item.secretStatus === "pending") continue;
    if (item.batch) {
      flush();
      if (item.batch.some(workKind)) blocks.push({ batch: true, fold: item.batch });
      else blocks.push(...workBlocks(item.batch));
    } else if (events.isEvent(item)) {
      flush();
      blocks.push({ event: item });
    } else if (item.type === "subagent") {
      flush();
      blocks.push({ agent: item });
    } else if (item.type === "reasoning") {
      if (!item.text?.trim()) continue;
      flush();
      blocks.push({ thought: item });
    } else if (item.type === "assistant_message") {
      flush();
      blocks.push({ message: item });
    } else if (item.type === "proposed_plan") {
      flush();
      blocks.push({ plan: item });
    } else if (item.type === "dynamic_tool" && inlineSurfaceForTool(item)) {
      flush();
      blocks.push({ surface: { item, spec: inlineSurfaceForTool(item) } });
    } else if (item.requestId || item.type === "secret_request" || isDeclined(item)) {
      flush();
      const last = blocks.at(-1);
      if (workLog(item) && last?.notice && workLog(last.tools[0])) last.tools.push(item);
      else blocks.push({ tools: [item], notice: true });
    } else tools.push(item);
  }
  flush();
  return blocks;
}

function eventRow(item, links) {
  return events.draw(item, {
    providers: links.providers,
    records: links.detail?.subagents,
    openThread: (id) => patch(links.threadId, { openThread: id }),
    openSubagent: (subagent) => openSubagent(links, subagent),
  });
}

function drawBlock(block, links, onToggle) {
  if (block.agent) return agentRow(block.agent, links);
  if (block.event) return eventRow(block.event, links);
  if (block.notice) return noticeRow(block.tools, links, onToggle);
  if (block.tools) return toolGroup(block.tools, links, onToggle);
  if (block.thought) return thoughtRow(block.thought, links, onToggle);
  if (block.plan) return planCard(block.plan, links, onToggle);
  if (block.surface) return toolSurface(block.surface, links, column);
  return col({ key: "message-" + block.message.id, w: "full" }, [
    renderMarkdown(
      block.message.id,
      block.message.text,
      links,
      block.message.streaming,
      column,
      null,
      onToggle,
      (picked) =>
        selectPassage(links.threadId, block.message.messageId ?? block.message.id, picked),
    ),
  ]);
}

function isCompactCommand({ text, attachments }) {
  return text?.trim().toLowerCase() === "/compact" && !attachments?.length;
}

function steers({ inputIntent }) {
  return inputIntent === "steer" || inputIntent === "promoted_queued_to_steer";
}

function isMessage(item) {
  return item?.type === "assistant_message";
}

function answerIndex(items, completed) {
  const marked = items.findLastIndex((item) => isMessage(item) && item.phase === "final_answer");
  if (marked >= 0 || !completed) return marked;
  let at = items.findLastIndex(isMessage);
  while (isMessage(items[at - 1])) at--;
  return at;
}

function staysVisible(item) {
  return (
    item.type === "proposed_plan" ||
    inlineSurfaceForTool(item) ||
    isDeclined(item) ||
    item.type === "subagent" ||
    item.type === "system_notice"
  );
}

/** Each change to an extension under the run its agent recorded it in. */
function changesByRun(changes, runs) {
  const found = new Map();
  for (const change of changes) {
    let owner = null;
    for (const run of runs?.values() ?? []) {
      const started = run.startedAt ?? run.requestedAt;
      if (!started || Date.parse(started) > Date.parse(change.at)) continue;
      if (!owner || Date.parse(started) > Date.parse(owner.started))
        owner = { id: run.id, started };
    }
    if (owner) found.set(owner.id, [...(found.get(owner.id) ?? []), change]);
  }
  return found;
}

function isSettled(item) {
  return (
    !item.streaming &&
    item.status !== "running" &&
    item.status !== "waiting" &&
    !item.requestId &&
    !item.approval
  );
}

function timeline(detail, messages, request, bot, changes, settled) {
  const byRun = changesByRun(changes, detail.runs);
  const items = withApprovals(messages, detail.working);
  const runs = [];
  const lastByRun = new Map();
  const { outliving = [] } = detail;
  const atTheEnd = new Set(outliving.map(({ id }) => id));
  const ofThisTurn = outliving.filter(({ runId }) => runId === detail.working?.id);
  const stillAtWork = outliving.filter((item) => !ofThisTurn.includes(item));
  let current = null;
  for (const item of items) {
    if (atTheEnd.has(item.id)) continue;
    const { type, runId } = item;
    if (hidden.has(type) || isUnwritten(item)) continue;
    if (type === "error" && !(item.retry && item.status === "running")) continue;
    const asks = type === "user_message";
    if (!asks && current && current.runId === runId) {
      current.items.push(item);
      continue;
    }
    const status = runId && detail.runs?.get(runId)?.status;
    if (status === "rolled_back") continue;
    if (asks) {
      const held =
        item.inputIntent === "queued_turn" &&
        (item.status === "cancelled" ||
          (item.status === "pending" && (!status || status === "cancelled")));
      if (held || status === "queued" || isCompactCommand(item)) continue;
    }
    current = { runId, items: [item] };
    runs.push(current);
    lastByRun.set(runId, current);
  }
  const rows = [];
  const streams = new Map();
  const kept = new Map();
  function addChanges(runId, last) {
    for (const change of (last && byRun.get(runId)) || [])
      rows.push({ key: "change-" + change.id, change });
  }
  function addStillAtWork() {
    for (const agent of stillAtWork.splice(0)) rows.push({ key: "agent-" + agent.id, agent });
  }
  let working = request ? null : detail.working;
  const asking = request?.type === "user_input_request";
  const turn = detail.working
    ? runs.findLastIndex(({ runId }) => runId !== detail.working.id) + 1
    : runs.length;
  for (const [index, run] of runs.entries()) {
    const [{ id }] = run.items;
    const summary = detail.runs?.get(run.runId);
    const last = lastByRun.get(run.runId) === run;
    const idle = detail.working?.id !== run.runId;
    if (index === turn) addStillAtWork();
    const resumed =
      index < turn && !idle && !bot
        ? run.items.filter((item) => item.type === "subagent" && subagents.isLive(item))
        : [];
    stillAtWork.push(...resumed);
    const known = idle && settled?.get(id);
    if (
      known &&
      known.summary === summary &&
      known.last === last &&
      sameValues(known.items, run.items)
    ) {
      rows.push(...known.rows);
      kept.set(id, known);
      addChanges(run.runId, last);
      continue;
    }
    const from = rows.length;
    const ask = run.items.find((item) => item.type === "user_message");
    if (ask) rows.push({ key: "user-" + ask.id, user: ask });
    const rest = run.items.filter((item) => item !== ask && !resumed.includes(item));
    if (!ask && rest[0]?.type === "notification") {
      const wake = rest.shift();
      rows.push({ key: "event-" + wake.id, event: wake });
    }
    const live =
      (detail.working && detail.working.id === run.runId) ||
      rest.some((item) => item.type !== "subagent" && isLive(item));
    const completed = last && (summary ? summary.status === "completed" : !live);
    const answerAt = answerIndex(rest, completed);
    const foldWork = last && !live && answerAt >= 0;
    const surfaced = [];
    if (foldWork || completed) {
      const rawWork = foldWork ? rest.slice(0, answerAt) : [];
      const work = [];
      for (const item of rawWork) {
        if (staysVisible(item)) surfaced.push(item);
        else work.push(item);
      }
      const timed = rawWork.filter((item) => item.startedAt);
      const start = summary?.startedAt ?? summary?.requestedAt ?? timed[0]?.startedAt;
      const end = summary?.completedAt ?? timed.at(-1)?.completedAt ?? timed.at(-1)?.startedAt;
      const inherited = detail.runs && !summary;
      const worked = start && end && !inherited ? duration(seconds(start, end)) : null;
      if (workBlocks(work).length) rows.push({ key: "fold-" + run.runId, fold: work, worked });
      else if (completed && worked && !rest.every(events.isEvent))
        rows.push({ key: "worked-" + run.runId, worked });
    }
    let visible = foldWork ? [...surfaced, ...rest.slice(answerAt)] : rest;
    let batch = [];
    const active = working && working.id === run.runId && last;
    if (!bot && detail.working && detail.working.id === run.runId) {
      visible = [];
      for (const item of rest) {
        if (
          isMessage(item) ||
          item.requestId ||
          staysVisible(item) ||
          (item.type !== "reasoning" && !workKind(item))
        ) {
          if (!active || item !== rest[answerAt]) {
            const finished = batch.filter((step) => step.status !== "running");
            if (finished.length) visible.push({ batch: finished });
            batch = batch.filter((step) => step.status === "running");
          }
          visible.push(item);
          continue;
        }
        if (item.approval && waitsOn(item.approval)) continue;
        if (asking && item.type === "dynamic_tool" && item.status === "running") continue;
        if (item.type !== "reasoning" || item.text?.trim()) batch.push(item);
      }
      if (!active && batch.length) visible.push({ batch });
    }
    function addWorking() {
      rows.push({
        key: "working-" + working.id,
        working,
        fold: batch.length ? batch : undefined,
      });
      working = null;
    }
    for (const block of workBlocks(visible)) {
      if (active && block.message && block.message === rest[answerAt]) addWorking();
      if (block.batch) rows.push({ key: "segment-" + block.fold[0].id, ...block });
      else if (block.agent) rows.push({ key: "agent-" + block.agent.id, ...block });
      else if (block.event) rows.push({ key: "event-" + block.event.id, ...block });
      else if (block.tools) rows.push({ key: "tools-" + block.tools[0].id, ...block });
      else if (block.thought)
        rows.push({ key: "thought-row-" + block.thought.id, thought: block.thought });
      else if (block.surface) {
        rows.push({ key: "surface-" + block.surface.item.id, surface: block.surface });
      } else if (block.plan) {
        const rowIndex = rows.length;
        rows.push({ key: "plan-" + block.plan.id, plan: block.plan });
        if (block.plan.streaming) streams.set(block.plan.id, { item: block.plan, rowIndex });
      } else {
        const rowIndex = rows.length;
        const interim = live || (answerAt >= 0 && rest.indexOf(block.message) < answerAt);
        rows.push({ key: "msg-" + block.message.id, message: block.message, interim });
        if (block.message.streaming) {
          streams.set(block.message.id, { item: block.message, rowIndex });
        }
      }
    }
    if (active && working) addWorking();
    if (idle && run.items.every(isSettled))
      kept.set(id, { items: run.items, summary, last, rows: rows.slice(from) });
    addChanges(run.runId, last);
  }
  stillAtWork.push(...ofThisTurn);
  addStillAtWork();
  if (detail.submitted && !detail.submitted.queued && !isCompactCommand(detail.submitted))
    rows.push({ key: "user-pending", user: detail.submitted });
  if (working) rows.push({ key: "working-" + working.id, working });
  for (const [index, entry] of rows.entries()) {
    if (entry.working || entry.worked) entry.answered = !!rows[index + 1]?.message;
    if (entry.agent) entry.grouped = !!rows[index + 1]?.agent;
  }
  let continues = !bot && (!!detail.working || !!detail.waiting);
  for (const entry of rows.toReversed()) {
    if (entry.user && !steers(entry.user)) continues = false;
    if (!entry.message) continue;
    entry.footed = !entry.interim && !continues;
    continues = !bot;
  }
  return { rows, streams, settled: kept };
}

function centered(child, props = {}, width = column) {
  return row({ w: "full", justify: "center", px: 24, ...props }, [
    col({ w: "full", maxW: width }, [child]),
  ]);
}

function formatActivityTime(ms) {
  if (!ms) return "";
  try {
    const d = new Date(ms);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const h = d.getHours();
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    const min = String(d.getMinutes()).padStart(2, "0");
    return (
      days[d.getDay()] +
      ", " +
      months[d.getMonth()] +
      " " +
      d.getDate() +
      " " +
      h12 +
      ":" +
      min +
      " " +
      ampm
    );
  } catch {
    return "";
  }
}

function renderInlineMentions(mentions, threadId) {
  if (!mentions || !mentions.length) return null;
  return row(
    { key: "inline-mentions", w: "full", wrap: true, align: "center", gap: 8 },
    mentions.map((m, i) => {
      if (m.kind === "bot") {
        const name = m.name || m.id;
        return row(
          {
            key: "mention-bot-" + i,
            role: "button",
            label: "Open bot " + name,
            focusable: true,
            align: "center",
            gap: 5,
            radius: radius.sm,
            hover: "surface-hover",
            onPress: () => patch(threadId, { openBot: m.id }),
          },
          [
            botPortrait(name, m, 15),
            label(name, "body", { color: "text-interactive", weight: 500 }),
          ],
        );
      }
      if (m.kind === "routine") {
        const name = m.name || m.automationId;
        return row(
          {
            key: "mention-routine-" + i,
            role: "button",
            label: "Open routine " + name,
            focusable: true,
            align: "center",
            gap: 5,
            radius: radius.sm,
            hover: "surface-hover",
            onPress: () => patch(threadId, { openRoutine: m.automationId }),
          },
          [
            icon("clock", "text-interactive", 14),
            label(name, "body", { color: "text-interactive", weight: 500 }),
          ],
        );
      }
      const title = m.title || m.threadId;
      return row(
        {
          key: "mention-thread-" + i,
          role: "button",
          label: "Open thread " + title,
          focusable: true,
          align: "center",
          gap: 5,
          radius: radius.sm,
          hover: "surface-hover",
          onPress: () => patch(threadId, { openThread: m.threadId }),
        },
        [
          icon("comment", "text-interactive", 14),
          label(title, "body", { color: "text-interactive", weight: 500, truncate: true }),
        ],
      );
    }),
  );
}

function renderActivityRow(activity, threadId, showTime = true) {
  const isPeer = activity.kind === "message_from" || activity.kind === "messaged";
  const prefix =
    activity.kind === "message_from"
      ? "Message from"
      : activity.kind === "messaged"
        ? "Messaged"
        : "Created routine";
  const targetName = isPeer
    ? activity.peerBotName || activity.peerBotId || "Bot"
    : activity.routineName || activity.routineId || "Routine";
  const timeText = showTime ? formatActivityTime(activity.createdAt) : "";
  return centered(
    col({ key: "bot-activity-" + activity.id, w: "full", align: "center", gap: 4 }, [
      timeText ? label(timeText, "meta", { color: "text-weaker" }) : null,
      row(
        {
          key: "bot-activity-btn-" + activity.id,
          role: "button",
          label: prefix + " " + targetName,
          focusable: true,
          align: "center",
          gap: 6,
          px: 8,
          py: 2,
          radius: radius.lg,
          hover: "surface-hover",
          onPress: () => {
            if (isPeer && activity.peerBotId) {
              patch(threadId, { openPairChat: activity.peerBotId });
            } else if (activity.routineId) {
              patch(threadId, { openRoutine: activity.routineId });
            }
          },
        },
        [
          label(prefix, "control", { color: "text-weak" }),
          isPeer
            ? botPortrait(targetName, activity.peerAvatar, 16)
            : icon("clock", "text-interactive", 14),
          label(targetName, "control", { color: "text-strong", weight: 500 }),
        ],
      ),
    ]),
    {},
    botColumn,
  );
}

const moveWords = (text) => label(text, "control", { color: "text-weak", shrink: false });
const moveMachine = ({ label: name }) =>
  label(name, "control", { color: "text-strong", weight: 500, minW: 0, truncate: true });

function renderMoveRow({ from, to }) {
  return centered(
    row({ w: "full", py: 2, gap: 6, justify: "center", align: "center" }, [
      icon("handoff", "icon-weak", 14),
      moveWords("Moved from"),
      moveMachine(from),
      moveWords("to"),
      moveMachine(to),
    ]),
    {},
    botColumn,
  );
}

/** When what `entry` shows was said, for the messages of a chat. */
function saidAt({ key, user, message }, detail) {
  if (key === "user-pending") return Infinity;
  const item = user ?? message;
  const at = item && (item.createdAt ?? item.startedAt ?? item.completedAt);
  const known = at ?? (item && lookupMessage(detail, item.messageId)?.createdAt);
  return known ? new Date(known).getTime() : null;
}

/** Puts the moves of a bot between its messages. One from before `hasOlder` ones waits for them. */
function addMoves(moves, rows, rowVersions, detail, hasOlder) {
  const times = rows.map((entry) => saidAt(entry, detail));
  for (const move of moves.toReversed()) {
    const next = times.findIndex((at) => at > move.at);
    if (hasOlder && next === times.findIndex((at) => at !== null)) return;
    const at = next < 0 ? rows.length : next;
    rows.splice(at, 0, { key: "move-" + move.at, move });
    rowVersions.splice(at, 0, 1);
    times.splice(at, 0, move.at);
  }
}

function parseJsonObject(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function botToolName(item) {
  const raw = String(item?.toolName ?? item?.name ?? item?.title ?? "").toLowerCase();
  if (raw.includes("bots.startthread") || raw.includes("bots_startthread")) return "startThread";
  if (raw.includes("bots.send") || raw.includes("bots_send")) return "send";
  return null;
}

function botArtifacts(items) {
  const out = [];
  for (const item of items ?? []) {
    const kind = botToolName(item);
    if (!kind) continue;
    const input = parseJsonObject(item.input ?? item.arguments);
    const output = parseJsonObject(item.output ?? item.result ?? item.detail);
    if (kind === "startThread") {
      const threadId = output?.threadId ?? input?.threadId ?? null;
      const title = input?.title || "Coding thread";
      const running = item.status === "running" || item.status === "pending";
      out.push({
        kind: "thread",
        key: "bot-thread-" + (threadId ?? item.id),
        threadId,
        title,
        running,
      });
    } else if (kind === "send") {
      const target = input?.bot || "another bot";
      out.push({
        kind: "note",
        key: "bot-note-" + item.id,
        target,
      });
    }
  }
  return out;
}

function renderBotArtifacts(artifacts, threadId) {
  if (!artifacts.length) return null;
  return col(
    { w: "full", gap: 8, shrink: false },
    artifacts.map((art) =>
      art.kind === "thread"
        ? row(
            {
              key: art.key,
              role: art.threadId ? "button" : undefined,
              label: art.threadId ? "Open thread " + art.title : art.title,
              focusable: !!art.threadId,
              onPress: art.threadId
                ? () => patch(threadId, { openThread: art.threadId })
                : undefined,
              w: "full",
              maxW: 360,
              px: 12,
              py: 10,
              gap: 12,
              align: "center",
              radius: radius.panel,
              fill: "surface-1",
              hover: art.threadId ? "surface-2" : undefined,
              shadow: "raised",
              shrink: false,
            },
            [
              row(
                {
                  w: 32,
                  h: 32,
                  radius: radius.lg,
                  fill: "bg-weak",
                  shadow: "ring",
                  center: true,
                  shrink: false,
                },
                [icon("comment", "icon-strong", 16)],
              ),
              col({ grow: 1, minW: 0, gap: 2 }, [
                label(art.title, "control", {
                  color: "text-strong",
                  weight: 500,
                  truncate: true,
                }),
                label(art.running ? "Starting thread" : "Coding thread", "meta", {
                  color: art.running ? "text-interactive" : "text-weaker",
                  truncate: true,
                }),
              ]),
              art.threadId ? icon("right", "icon-weak", 12) : null,
            ],
          )
        : row(
            {
              key: art.key,
              align: "center",
              gap: 6,
              px: 4,
              py: 2,
              shrink: false,
            },
            [
              icon("forward", "icon-weaker", 12),
              label("Messaged", "meta", { color: "text-weaker" }),
              label(art.target, "meta", { color: "text-weak", weight: 500 }),
            ],
          ),
    ),
  );
}

/** Whether an attachment is an image, and its `source`: undefined while it is on its way, null when it is gone. */
function attachedImage(file, threadId, detail, isElsewhere) {
  const stored = detail?.files?.get(file.id);
  const here =
    stored && isElsewhere ? detail.shownFiles.image(threadId, stored.entry.path) : stored;
  const src = file.dataUrl ?? file.url ?? file.path ?? file.filePath ?? here?.src;
  return {
    image: file.type === "image" || isImagePath(src ?? file.name, file.mimeType ?? file.type),
    source: src ? { src, cwd: here?.cwd } : here === null || !file.id ? null : undefined,
  };
}

function changesHeight(entry) {
  return !!entry.working || !!entry.message?.streaming || entry.message?.status === "running";
}

function heightsOf(rows) {
  const ids = [];
  const estimates = [];
  for (const entry of rows) {
    const changes = changesHeight(entry);
    ids.push(changes ? "" : entry.key);
    estimates.push(changes ? 0 : leastHeight(entry));
  }
  return { ids, estimates };
}

const leastHeights = new Map();

function leastHeight(entry) {
  const text = entry.message?.text;
  if (!text) return 0;
  const known = leastHeights.get(entry.key);
  if (known?.length === text.length) return known.height;
  let lines = 0;
  let fenced = false;
  for (let at = 0; at < text.length;) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    if (text.startsWith("```", at)) fenced = !fenced;
    if (end > at) lines += fenced ? 1 : Math.ceil((end - at) / 200);
    at = end + 1;
  }
  const height = lines * 19;
  if (leastHeights.size > 4096) leastHeights.clear();
  leastHeights.set(entry.key, { length: text.length, height });
  return height;
}

function activityLog(entry, links, bumpRow) {
  const content = entry.tools
    ? [toolCard(entry.tools, links, bumpRow)]
    : workBlocks(entry.fold).map((block) =>
        (entry.working || entry.batch) && block.tools
          ? toolCard(block.tools, links, bumpRow)
          : drawBlock(block, links, bumpRow),
      );
  return centered(
    col({ key: "work-log-" + entry.key, w: "full", gap: 12, pt: 8, shrink: false }, content),
  );
}

function flight(id, props, child) {
  return motion(
    { ...(id ? { matched: id, matchedCrop: true } : {}), slide: true, shrink: true, ...props },
    [child],
  );
}

function nextLaunch(threadId) {
  return threadId + "-" + (launches + 1);
}

function launchOf(threadId, message) {
  const { launched } = stateOf(threadId);
  if (!launched?.launch) return null;
  const same =
    message === launched ||
    (!!message.messageId &&
      (message.messageId === launched.messageId || message.messageId === launched.clientId));
  return same ? launched.launch : null;
}

/** When the work of a run began. One that a finished task woke goes on with the work before it. */
function workingSince(threadId, { workStartedAt, startedAt, requestedAt, userMessageId }) {
  const { launched } = stateOf(threadId);
  const sent = userMessageId && launchOf(threadId, { messageId: userMessageId });
  return sent ? launched.sentAt : (workStartedAt ?? startedAt ?? requestedAt);
}

function drawRow(entry, first, last, threadId, links) {
  const width = links.bot ? botColumn : column;
  const place = (child, props) => centered(child, props, width);
  const footed = entry.user || (entry.footed && !changesHeight(entry));
  const chatGap = footed ? footerGap : bubbleGap;
  const itemsGap = entry.grouped ? agentsGap : itemGap;
  const gap = links.bot ? chatGap : entry.answered && !opened.has(entry.key) ? timerGap : itemsGap;
  const frame = { w: "full", pt: first ? 32 - itemGap : 0, pb: last ? 16 : gap };
  const bumpRow = () => bumpRowKey(threadId, entry.key);
  if (entry.agent) return fold(frame, [place(drawBlock(entry, links, bumpRow))]);
  if (entry.event) return fold(frame, [place(eventRow(entry.event, links))]);
  if (entry.change) return fold(frame, [place(links.drawChange(entry.change))]);
  if (entry.working) {
    const open = opened.has(entry.key);
    const thought = entry.fold?.findLast((item) => item.type === "reasoning");
    const latest = entry.fold && (latestRunning(entry.fold) ?? entry.fold.findLast(workKind));
    const lines = [
      thought
        ? workLine(
            {},
            "thought",
            [
              label(thoughtTitle(thought), "control", {
                truncate: true,
                minW: 0,
                color: "text-weak",
              }),
            ],
            latest ? undefined : open,
          )
        : null,
      latest
        ? toolsLine([latest], open, undefined, summarizeLatest(latest))
        : thought
          ? null
          : toolsLine(entry.fold, open),
    ];
    const current = col({ w: "full", gap: 4 }, lines);
    const key = "working-indicator";
    return fold(
      {
        ...frame,
        instant: true,
        onPress() {
          if (open) opened.delete(entry.key);
          else opened.add(entry.key);
          bumpRow();
        },
      },
      [
        place(current, {
          key,
          role: "button",
          focusable: true,
          label: open ? "Hide work" : "Show work",
        }),
        ...(open ? [activityLog(entry, links, bumpRow)] : []),
      ],
    );
  }
  if (entry.move) return fold(frame, [renderMoveRow(entry.move)]);
  if (entry.activity) {
    return fold(frame, [renderActivityRow(entry.activity, threadId, entry.showTime !== false)]);
  }
  if (entry.user) {
    const {
      fromBot = null,
      mentions = null,
      text: message,
    } = links.bot ? botMessage.read(entry.user.text ?? "") : entry.user;
    const isBotChat = !!links.bot;
    const msgKey = entry.user.id ?? entry.key;
    const msgRecord = lookupMessage(links.detail, entry.user.messageId);
    const userAttachments = entry.user.attachments?.length
      ? entry.user.attachments
      : (msgRecord?.attachments ?? []);
    const noted = pageNotes.picturesIn(message ?? "");
    const notePictures = new Map();
    const imageAttachments = [];
    const fileAttachments = [];
    const storedAt = (id) => links.detail?.files?.get(id)?.entry;
    const isVideo = ({ id, name }) =>
      mediaKind(name) === "video" && !!id && links.detail?.files?.get(id) !== null;
    for (const a of userAttachments) {
      const { image: isImg, source } = attachedImage(a, threadId, links.detail, elsewhere(links));
      const shown = source && { imgSrc: source.src, cwd: source.cwd };
      if (noted.has(a.name)) notePictures.set(a.name, shown);
      else if (isImg && shown !== null) imageAttachments.push({ ...a, ...shown });
      else if (!isVideo(a)) fileAttachments.push({ ...a, isImg });
    }
    const sentMedia = userAttachments.flatMap((a, index) => {
      const key = "user-att-img-" + msgKey + "-" + index;
      const picture = imageAttachments.find(({ id, name }) => id === a.id && name === a.name);
      const { path = "", modifiedAt } = storedAt(a.id) ?? {};
      const file = { key, title: a.name ?? "Attachment", path };
      if (picture)
        return {
          ...file,
          kind: "image",
          at: picture.imgSrc && {
            path,
            src: picture.imgSrc,
            cwd: picture.cwd ?? links.cwd,
            revision: modifiedAt,
          },
        };
      if (!isVideo(a)) return [];
      const at =
        path &&
        (elsewhere(links)
          ? links.detail.shownFiles.file(threadId, path)
          : { path, revision: modifiedAt });
      return { ...file, kind: "video", at };
    });
    const imageGrid = sentMedia.length
      ? media.group({
          id: "user-att-" + msgKey,
          files: sentMedia,
          width: 360,
          height: 240,
          end: !fromBot,
          captions: false,
          open: openShown(sentMedia, links),
        })
      : null;
    const fileChips = fileAttachments.length
      ? row(
          {
            key: "user-att-files-" + msgKey,
            w: "full",
            maxW: 460,
            wrap: true,
            gap: 6,
            justify: fromBot ? "start" : "end",
          },
          fileAttachments.map((a, idx) => {
            const sizeLabel = formatBytes(a.sizeBytes);
            const stored = links.detail?.files?.get(a.id)?.entry;
            const opens = stored && links.previewFile && opensOver(stored);
            const key = "user-att-file-" + msgKey + "-" + idx;
            const chip = row(
              {
                key,
                ...(opens
                  ? {
                      role: "button",
                      label: "Open " + a.name,
                      hover: "surface-hover",
                      focusable: true,
                      onPress: () => links.previewFile(stored, key),
                    }
                  : {}),
                gap: 6,
                align: "center",
                px: 10,
                py: 6,
                radius: radius.lg,
                fill: "surface-1",
                border: "border-base",
                borderWidth: 0.5,
              },
              [
                icon(a.isImg ? "image" : symbolOf(a.name), "icon-weak", 14),
                label(a.name ?? "File", "reference", {
                  color: "text-strong",
                  truncate: true,
                  maxW: 220,
                }),
                sizeLabel
                  ? label(sizeLabel, "meta", { color: "text-weaker", shrink: false })
                  : null,
              ],
            );
            return chip;
          }),
        )
      : null;
    const hasBubble = !!(fromBot || mentions?.length || (message && message.trim()));
    const launch = launchOf(threadId, entry.user);
    const userHit = links.hit?.item.id && links.hit.item.id === entry.user.id ? links.hit : null;
    const folds = !isBotChat && isAgentPrompt(entry.user);
    const promptKey = "prompt-" + msgKey;
    const unfolded = !folds || !!userHit || openedTools.has(promptKey);
    const delegates = delegatesIn(entry.user, links);
    const changesIn = Math.min(...delegates.drawn.map((each) => each.changesIn));
    if (Number.isFinite(changesIn)) redrawIn(threadId, entry.key, changesIn);
    const parts = () =>
      userParts(
        entry.user.id ?? entry.key,
        tags.numbered(message ?? ""),
        { ...links, delegates },
        userHit,
        bumpRow,
        notePictures,
      );
    const bubble = hasBubble
      ? col(
          {
            key: "user-bubble-" + msgKey,
            maxW: 460,
            minW: 0,
            shrink: true,
            py: 10,
            px: 14,
            gap: 8,
            fill: fromBot ? "surface-hover" : isBotChat ? "surface-3" : "surface-1",
            border: fromBot ? "border-weak" : undefined,
            borderWidth: fromBot ? 1 : 0,
            radius: radius.panel,
          },
          [
            fromBot
              ? label("From " + fromBot, "meta", { color: "text-weaker", weight: 500 })
              : null,
            renderInlineMentions(mentions, threadId),
            folds ? promptToggle(promptKey, message, unfolded, bumpRow) : null,
            ...(unfolded ? parts() : []),
          ],
        )
      : null;
    const committed = !!(entry.user.id || entry.user.messageId);
    const userTime = formatMessageTime(
      entry.user.createdAt ??
        msgRecord?.createdAt ??
        entry.user.startedAt ??
        entry.user.completedAt ??
        entry.user.updatedAt,
    );
    const copyMsgKey = "copy-user-" + msgKey;
    const copyLinkKey = "copy-link-user-" + msgKey;
    const msgCopied = copiedTimers.has(copyMsgKey);
    const linkCopied = copiedTimers.has(copyLinkKey);
    const linkId = entry.user.messageId ?? entry.user.id;
    const rewindTarget =
      links.rewind && committed && entry.user.runId
        ? links.detail?.checkpoints?.rewindTo(entry.user)
        : null;
    const userFooter = committed
      ? row(
          {
            key: "user-footer-" + msgKey,
            w: "full",
            h: 24,
            shrink: false,
            justify: fromBot ? "start" : "end",
            align: "center",
            gap: 4,
            ...(msgCopied || linkCopied ? {} : { revealOnHover: true, hoverTransition: 0.1 }),
          },
          [
            userTime
              ? label(userTime, "meta", {
                  key: "user-time-" + msgKey,
                  color: "text-weaker",
                  tabular: true,
                  pr: 2,
                })
              : null,
            rewindTarget
              ? iconButton({
                  key: "rewind-" + rewindTarget.messageItemId,
                  title: "Edit from here",
                  symbol: "rename",
                  size: 24,
                  iconSize: 14,
                  color: links.rewind.busy ? "icon-weaker" : "icon-weak",
                  onPress: links.rewind.busy ? undefined : () => links.rewind.edit(rewindTarget),
                })
              : null,
            copyText(
              {
                text: secrets.plain(citations.plain(message ?? "")),
                onCopied: () => markCopied(copyMsgKey, bumpRow),
              },
              [
                iconButton({
                  key: copyMsgKey,
                  title: msgCopied ? "Copied" : "Copy message",
                  symbol: msgCopied ? "check" : "copy",
                  size: 24,
                  iconSize: 14,
                  color: msgCopied ? "status-success" : "icon-weak",
                  onPress: () => {},
                }),
              ],
            ),
            threadId && linkId
              ? copyText(
                  {
                    text: "unblock://thread/" + threadId + "#" + linkId,
                    onCopied: () => markCopied(copyLinkKey, bumpRow),
                  },
                  [
                    iconButton({
                      key: copyLinkKey,
                      title: linkCopied ? "Copied link" : "Copy message link",
                      symbol: linkCopied ? "check" : "link",
                      size: 24,
                      iconSize: 14,
                      color: linkCopied ? "status-success" : "icon-weak",
                      onPress: () => {},
                    }),
                  ],
                )
              : null,
          ],
        )
      : box({ h: 24, shrink: false });
    const carried =
      bubble && launch ? flight("prompt-" + launch, { maxW: 460, minW: 0 }, bubble) : bubble;
    return fold(frame, [
      place(
        col(
          {
            key: entry.key,
            w: "full",
            align: fromBot ? "start" : "end",
            gap: 6,
            hoverGroup: true,
            hoverTransition: 0.1,
          },
          [
            imageGrid,
            fileChips,
            bubble ? row({ w: "full", justify: fromBot ? "start" : "end" }, [carried]) : null,
            instructionsFold(entry.user, msgKey, bumpRow),
            userFooter,
          ],
        ),
      ),
    ]);
  }
  if (entry.plan) {
    return fold(frame, [place(planCard(entry.plan, links, bumpRow))]);
  }
  if (entry.surface) {
    return fold(frame, [place(toolSurface(entry.surface, links, width))]);
  }
  if (entry.message) {
    const isStreaming = !!entry.message.streaming || entry.message.status === "running";
    const runSummary = lookupRun(links.detail, entry.message.runId);
    const msgRecord = lookupMessage(links.detail, entry.message.messageId);
    const canFork =
      !isStreaming &&
      !links.bot &&
      !!links.fork &&
      !!entry.message.runId &&
      runSummary?.status === "completed";
    const copyMsgKey = "copy-msg-" + entry.message.id;
    const msgCopied = copiedTimers.has(copyMsgKey);
    const assistantTime = formatMessageTime(
      entry.message.completedAt ??
        entry.message.createdAt ??
        msgRecord?.updatedAt ??
        msgRecord?.createdAt ??
        runSummary?.completedAt ??
        entry.message.updatedAt ??
        entry.message.startedAt,
    );
    const assistantFooter =
      isStreaming || !entry.footed
        ? null
        : row(
            {
              key: "assistant-footer-" + entry.message.id,
              w: "full",
              h: 24,
              shrink: false,
              justify: "start",
              align: "center",
              gap: 4,
              mt: 6,
              ...(msgCopied ? {} : { revealOnHover: true, hoverTransition: 0.1 }),
            },
            [
              copyText(
                {
                  text: entry.message.text ?? "",
                  onCopied: () => markCopied(copyMsgKey, bumpRow),
                },
                [
                  iconButton({
                    key: copyMsgKey,
                    title: msgCopied ? "Copied" : "Copy message",
                    symbol: msgCopied ? "check" : "copy",
                    size: 24,
                    iconSize: 14,
                    color: msgCopied ? "status-success" : "icon-weak",
                    onPress: () => {},
                  }),
                ],
              ),
              canFork
                ? iconButton({
                    key: "fork-msg-" + entry.message.id,
                    title: "Fork from this response",
                    symbol: "branch",
                    size: 24,
                    iconSize: 14,
                    color: links.forking || links.unavailable ? "icon-weaker" : "icon-weak",
                    onPress:
                      links.forking || links.unavailable
                        ? undefined
                        : () => links.fork(entry.message.runId),
                  })
                : null,
              links.addToChat
                ? iconButton({
                    key: "add-to-chat-" + entry.message.id,
                    title: "Quote in thread",
                    symbol: "to-thread",
                    size: 24,
                    iconSize: 14,
                    color: "icon-weak",
                    onPress: () => links.addToChat(entry.message),
                  })
                : null,
              iconButton({
                key: "reply-msg-" + entry.message.id,
                title: "Reply to this response",
                symbol: "revert",
                size: 24,
                iconSize: 14,
                color: "icon-weak",
                onPress: () => {
                  const state = stateOf(threadId);
                  state.replyTo = makeReplyTarget(entry.message);
                  state.replyFocus = (state.replyFocus ?? 0) + 1;
                },
              }),
              assistantTime
                ? label(assistantTime, "meta", {
                    key: "msg-time-" + entry.message.id,
                    color: "text-weaker",
                    tabular: true,
                    pl: 2,
                  })
                : null,
            ],
          );
    if (links.bot) {
      return fold(frame, [
        place(
          col(
            {
              key: "assistant-msg-" + entry.message.id,
              w: "full",
              align: "start",
              hoverGroup: true,
              hoverTransition: 0.1,
            },
            [
              col(
                {
                  key: "bot-bubble-" + entry.message.id + "-0",
                  maxW: 480,
                  minW: 0,
                  py: 10,
                  px: 14,
                  fill: "surface-1",
                  radius: radius.panel,
                },
                [
                  renderMarkdown(
                    entry.message.id,
                    entry.message.text,
                    links,
                    entry.message.streaming,
                    452,
                    null,
                    bumpRow,
                    (picked) =>
                      selectPassage(threadId, entry.message.messageId ?? entry.message.id, picked),
                  ),
                ],
              ),
              assistantFooter,
            ],
          ),
        ),
      ]);
    }
    return fold(frame, [
      place(
        col(
          {
            key: "assistant-msg-" + entry.message.id,
            w: "full",
            hoverGroup: true,
            hoverTransition: 0.1,
          },
          [
            renderMarkdown(
              entry.message.id,
              entry.message.text,
              links,
              entry.message.streaming,
              column,
              null,
              bumpRow,
              (picked) =>
                selectPassage(threadId, entry.message.messageId ?? entry.message.id, picked),
            ),
            assistantFooter,
          ],
        ),
      ),
    ]);
  }
  if (entry.thought)
    return links.bot ? null : fold(frame, [place(thoughtRow(entry.thought, links, bumpRow))]);
  if (links.bot) {
    const artifacts = botArtifacts(entry.tools ?? entry.fold);
    const rendered = renderBotArtifacts(artifacts, threadId);
    return rendered ? fold(frame, [place(rendered)]) : null;
  }
  if (entry.notice) return fold(frame, [place(noticeRow(entry.tools, links, bumpRow))]);
  const open = opened.has(entry.key);
  const title = entry.worked ? "Worked for " + entry.worked : summaryOf(entry).text;
  if (!entry.fold && !entry.tools)
    return fold(frame, [
      place(
        row({ h: 24, align: "center", shrink: false }, [
          label(title, "control", { key: entry.key, color: "text-weaker" }),
        ]),
      ),
    ]);
  return fold(
    {
      ...frame,
      instant: true,
      keepOnScreen: entry.key,
      list: entry.tools ? undefined : "transcript-" + threadId,
      onPress() {
        if (open) opened.delete(entry.key);
        else opened.add(entry.key);
        bumpRow();
      },
    },
    [
      place(
        !entry.worked
          ? toolsLine(entry.tools ?? entry.fold, open, undefined, summaryOf(entry))
          : row({ gap: 4, h: 24, align: "center", shrink: false }, [
              label(title, "control", { color: "text-weaker" }),
              chevron(open),
            ]),
        { key: entry.key, role: "button", focusable: true, label: title },
      ),
      ...(open ? [activityLog(entry, links, bumpRow)] : []),
    ],
  );
}

function composerFrame(
  threadId,
  { key, field, state = key, size = "", room, maxW = column, pb = 10, slim = false },
  children,
  below = null,
  dockNode = null,
  isCentered = false,
  launch = null,
  status = null,
) {
  const card = backdrop(
    {
      key: "composer",
      w: "full",
      maxW,
      tint: "surface-1",
      tintOpacity: 0.78,
      sigma: 12,
      radius: radius.panel,
    },
    [
      cover({ field, w: "full", minH: 0 }, [
        swap({ id: "composer-" + threadId, state, size: String(size), room }, [
          col(
            {
              key,
              w: "full",
              minH: 0,
              shrink: true,
              ...(slim ? { pad: 8, gap: 8 } : { pt: 14, pl: 16, pr: 10, pb, gap: 12 }),
            },
            children,
          ),
        ]),
      ]),
    ],
  );
  const inner = col(
    {
      w: "full",
      minH: 0,
      shrink: false,
      align: "center",
      px: 24,
      pt: isCentered ? 16 : 0,
      pb: isCentered ? 16 : 0,
    },
    [
      status,
      dockNode,
      flight(
        launch && "composer-" + launch,
        {
          w: "full",
          minH: 0,
          maxW,
          radius: radius.panel,
          shadow: "raised",
        },
        card,
      ),
      below,
    ],
  );
  return col({ key: "composer-area", w: "full", minH: 0, shrink: false, align: "center" }, [
    inner,
    isCentered ? null : box({ w: "full", h: 16, shrink: false }),
  ]);
}

function botStatus(bot, launch, isCentered, working) {
  const text = working?.agent?.text ?? "Thinking";
  return motion(
    {
      key: "bot-status",
      ...(launch ? { matched: "status-" + launch, matchedCrop: true } : {}),
      slide: true,
      w: "full",
      maxW: botColumn,
      h: 40,
      mt: isCentered ? -40 : 0,
      shrink: false,
      align: "start",
    },
    [
      working
        ? backdrop(
            {
              key: "bot-working",
              role: "status",
              label: bot.name + ": " + text,
              ml: 13,
              h: 36,
              maxW: botColumn - 26,
              tint: "bg-base",
              tintOpacity: 0.78,
              sigma: 12,
              radius: 18,
              enter: "fade slide-up:6 spring:0.22",
              exit: "none",
            },
            [
              row({ h: "full", pl: 4, pr: 12, gap: 10, align: "center", minW: 0 }, [
                botPortrait(bot.name, bot.avatar, 28, { state: "working" }),
                shimmer({ minW: 0, shrink: true }, [
                  label(text, "body", { key: "bot-working-label", truncate: true, minW: 0 }),
                ]),
              ]),
            ],
          )
        : null,
    ],
  );
}

const imagesIn = (text, detail) => (text?.includes("](") ? detail?.shownFiles?.version : undefined);

function rowDrawn(entry, index, count, detail) {
  const first = index === 0;
  const last = index === count - 1;
  if (entry.message) {
    const { message } = entry;
    const run = lookupRun(detail, message.runId);
    const record = lookupMessage(detail, message.messageId);
    return [
      "message",
      message,
      message.text?.length,
      message.streaming,
      message.status,
      entry.footed,
      first,
      last,
      run?.status,
      run?.completedAt,
      record?.updatedAt,
      record?.createdAt,
      copiedTimers.has("copy-msg-" + message.id),
      previewedHtml.get(message.id)?.index ?? null,
      imagesIn(message.text, detail),
    ];
  }
  if (entry.user) {
    const { user } = entry;
    const msgKey = user.id ?? entry.key;
    const record = lookupMessage(detail, user.messageId);
    return [
      "user",
      user,
      user.text,
      user.status,
      user.id,
      user.messageId,
      user.runId,
      user.attachments?.length ?? 0,
      record?.createdAt,
      record?.attachments?.length ?? 0,
      (user.attachments?.length ? user.attachments : (record?.attachments ?? []))
        .map(({ id }) => detail?.files?.get(id)?.src ?? "")
        .join("\0"),
      user.attachments?.length || record?.attachments?.length
        ? detail?.shownFiles?.version
        : imagesIn(user.text, detail),
      copiedTimers.has("copy-user-" + msgKey),
      copiedTimers.has("copy-link-user-" + msgKey),
      openedTools.has("instructions-" + msgKey),
      openedTools.has("prompt-" + msgKey),
      first,
      last,
    ];
  }
  if (entry.event) return ["event", entry.event, first, last];
  if (entry.agent || entry.change || (entry.working && entry.fold)) return null;
  if (entry.working) {
    return [
      "working",
      entry.working.id,
      entry.working.startedAt ?? entry.working.requestedAt,
      entry.working.agent?.text,
      entry.answered,
      first,
      last,
    ];
  }
  if (entry.plan) {
    return [
      "plan",
      entry.plan,
      entry.plan.markdown?.length,
      entry.plan.streaming,
      entry.plan.title,
      collapsedPlans.has(entry.plan.id),
      imagesIn(entry.plan.markdown, detail),
      first,
      last,
    ];
  }
  if (entry.surface) {
    return [
      "surface",
      entry.surface.item,
      entry.surface.spec.html,
      entry.surface.spec.src,
      detail?.shownFiles?.version,
      first,
      last,
    ];
  }
  if (entry.fold) {
    if (opened.has(entry.key) || entry.fold.some(botToolName)) return null;
    const title = entry.worked ?? summaryOf(entry).text;
    return ["fold", title, entry.answered, entry.fold.length, first, last];
  }
  if (entry.tools && !entry.notice) {
    if (opened.has(entry.key) || entry.tools.some(botToolName)) return null;
    const current = entry.tools.find((item) => item.tracking);
    return [
      "tools",
      summaryOf(entry).text,
      current?.id ?? null,
      current?.startedAt ?? null,
      first,
      last,
    ];
  }
  if (entry.thought) {
    const { thought } = entry;
    return [
      "thought",
      thought,
      thought.text.length,
      openedTools.has(thought.id),
      imagesIn(thought.text, detail),
      first,
      last,
    ];
  }
  if (!entry.notice && !entry.activity) {
    return ["worked", entry.worked, entry.answered, first, last];
  }
  return null;
}

const isListed = (entry) => !entry.working || !!entry.fold;

function keepsRows(previous, rows, find, edits) {
  if (!previous || previous.hit !== find?.hit || previous.history !== !!find?.history) return false;
  if (previous.edits !== edits) return false;
  const before = previous.rows.filter(isListed);
  const after = rows.filter(isListed);
  return (
    before.length !== after.length || after.every((entry, index) => entry.key === before[index].key)
  );
}

function sameValues(before, after) {
  if (before?.length !== after?.length) return false;
  for (let at = 0; at < before.length; at++) if (before[at] !== after[at]) return false;
  return true;
}

function derive(threadId, find, bot = false) {
  const state = stateOf(threadId);
  if (
    state.derived?.version === state.version &&
    state.derived.hit === find?.hit &&
    state.derived.bot === bot &&
    state.derived.changes === extensionChanges
  )
    return state.derived;
  const previous = state.derived;
  const detail = transcripts[threadId];
  const rawItems = detail?.items ?? detail?.visibleTurnItems.map(({ item }) => item) ?? [];
  const items = rawItems.filter(
    (item) => !(item.runId && detail?.runs?.get(item.runId)?.status === "rolled_back"),
  );
  const request = pending(items, answers, detail?.runtimeRequests ?? runtimeRequests);
  const messages = find?.history
    ? find.history.map(({ item }) => item)
    : detail?.older?.size
      ? [...detail.older.values(), ...items]
      : items;
  const { rows, streams, settled } = timeline(
    find?.history ? {} : (detail ?? {}),
    messages,
    request,
    bot,
    extensionChanges.filter(({ by }) => by.thread === threadId),
    previous?.settled,
  );
  const edits = state.version - state.received;
  const kept = keepsRows(previous, rows, find, edits) ? previous : null;
  const keptAt = kept && new Map(kept.rows.map((entry, index) => [entry.key, index]));
  const drawnRowsSnapshot = rows.map((entry, index) => rowDrawn(entry, index, rows.length, detail));
  state.derived = {
    bot,
    changes: extensionChanges,
    hit: find?.hit,
    history: !!find?.history,
    version: state.version,
    edits,
    list: kept ? kept.list : (previous?.list ?? 0) + 1,
    rows,
    drawnAnswers: drawnRowsSnapshot,
    rowVersions: rows.map((entry, index) => {
      const drawn = drawnRowsSnapshot[index];
      const was = drawn ? keptAt?.get(entry.key) : undefined;
      return was !== undefined && sameValues(kept.drawnAnswers[was], drawn)
        ? kept.rowVersions[was]
        : ++drawnRows;
    }),
    streams,
    settled,
    live: !!detail?.working || items.some(isLive),
    failure: items.findLast((item) => item.type === "error"),
    request,
  };
  return state.derived;
}

function appendText(threadId, ids) {
  const state = local.get(threadId);
  const derived = state?.derived;
  if (!derived || derived.version !== state.version || derived.history) return false;
  for (const id of ids) {
    if (derived.hit?.item.id === id) return false;
    if (!derived.streams.has(id)) return false;
  }
  for (const id of ids) {
    const span = derived.streams.get(id);
    if (span.rowIndex >= 0 && span.rowIndex < derived.rowVersions.length) {
      derived.rowVersions[span.rowIndex] = ++drawnRows;
      derived.drawnAnswers[span.rowIndex] = rowDrawn(
        derived.rows[span.rowIndex],
        span.rowIndex,
        derived.rows.length,
        transcripts[threadId],
      );
    }
  }
  return true;
}

function settle(threadId, request, payload) {
  if (payload.kind === "approval") {
    const chosen = request.options?.find((option) => option.decision === payload.decision);
    answers.set(request.requestId, {
      decision: payload.decision,
      note: payload.feedback,
      label: chosen?.label,
    });
  } else if (payload.skip || payload.cancel) {
    answers.set(request.requestId, { decision: "skip" });
  } else {
    answers.set(request.requestId, {
      decision: payload.label ?? "answer",
      answers: payload.answers,
      note: payload.note,
      label: payload.label,
    });
  }
  choices.delete(request.requestId);
  stateOf(threadId).version++;
  if (!derive(threadId).request) patch(threadId, { needsYou: null });
}

function send(thread, message, selection) {
  const threadId = thread.threadId;
  const detail = (transcripts[threadId] ??= { visibleTurnItems: [] });
  const state = stateOf(threadId);
  const comments = state.comments.map(({ path, number, side, source, text: note, title, url }) =>
    title
      ? title + " · " + url + "\n" + note
      : path + ":" + number + " (" + side + ", " + source + ") — " + note,
  );
  message = [message, ...comments].filter(Boolean).join("\n\n");
  state.comments.length = 0;
  state.draft = undefined;
  state.sent++;
  const id = "sent-" + threadId + "-" + state.sent;
  detail.visibleTurnItems.push({
    position: detail.visibleTurnItems.length,
    item: {
      id,
      threadId,
      runId: "run-" + id,
      type: "user_message",
      text: message,
      status: "completed",
      ...selection,
    },
  });
  state.version++;
  patch(threadId, {
    modelSelection: selection.modelSelection,
    providerInstanceId: selection.modelSelection.instanceId,
    runtimeMode: selection.runtimeMode,
    ...(detail.visibleTurnItems.length === 1 ? { working: true, workingSince: now } : {}),
  });
}

function requestComposer(
  threadId,
  request,
  actions,
  answer = (payload) => settle(threadId, request, payload),
  failure = null,
) {
  const runtime = runtimeRequests.get(request.requestId);
  const card =
    request.type === "approval_request"
      ? approval(request, answer, runtime)
      : question(request, answer, choices, runtime);
  const notResumable = runtime?.responseCapability?.type === "not_resumable";
  const actionButtons =
    notResumable && actions?.running ? [...card.actions, stopButton(actions.stop)] : card.actions;
  return composerFrame(
    threadId,
    {
      key: "request-field-" + request.requestId,
      field: card.showField ? card.fieldId : undefined,
      size: card.step,
    },
    [
      commentChips(threadId),
      card.showField
        ? textField({
            id: card.fieldId,
            placeholder: card.placeholder,
            maxLines: 5,
            autoFocus: true,
            ...(card.transientField ? { transient: true, initial: card.initialField } : {}),
            onChange: card.onChange,
            onSubmit: card.reply && (({ text: note }) => card.reply(note)),
            onSubmitBlank: card.primary,
            onEscape: card.dismiss,
          })
        : label(card.unanswerable, "body", { color: "text-weaker" }),
      row({ w: "full", h: toolbarLayout.size, align: "center" }, [
        box({ grow: 1 }),
        card.showField && card.reply
          ? fieldAction({ key: "request-reply", field: card.fieldId, filled: false }, [
              disabledPrimary("Send"),
              sendButton(card.fieldId),
              sendButton(card.fieldId),
            ])
          : disabledPrimary("Send"),
      ]),
    ],
    null,
    aboveComposer(threadId, actions, failure, {
      list: "transcript-" + threadId,
      request: {
        key: "request-card-" + request.requestId,
        tone: "warning",
        symbol: card.symbol,
        message: card.title,
        step: card.step,
        children: card.body.filter(Boolean),
        footer: dialogActions(actionButtons, { key: "request-actions" }),
      },
    }),
  );
}

function movedNotice(thread, actions) {
  return composerFrame(
    thread.threadId,
    { key: "moved", pb: 14 },
    [
      row({ w: "full", align: "center", gap: 10 }, [
        icon("handoff", "text-weak", 14),
        label("This thread continues on " + thread.move.machine, "control", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: "text-strong",
        }),
      ]),
    ],
    null,
    island({
      threadId: thread.threadId,
      states: [actions?.background?.()],
      folds: stateOf(thread.threadId).islandFolds,
      list: "transcript-" + thread.threadId,
      maxW: column,
    }),
  );
}

function primaryButton(name, child, props) {
  return tooltip({ text: name }, [
    row(
      {
        key: "send",
        role: "button",
        label: name,
        focusable: true,
        pressScale: 0.94,
        w: 28,
        h: 28,
        center: true,
        radius: radius.lg,
        shadow: "primary",
        ...props,
      },
      [child],
    ),
  ]);
}

function stopButton(onPress) {
  return primaryButton("Stop", stopMark(onPress ? "text-on-accent" : "text-weaker"), {
    key: "interrupt",
    focusable: !!onPress,
    disabled: !onPress,
    fill: onPress ? "status-danger" : "surface-press",
    onPress,
  });
}

function sendButton(field, name = "Send", symbol = name.toLowerCase()) {
  return submitField({ field }, [
    primaryButton(
      name,
      icon(symbol, "text-on-inverse", 14),
      name === "Send" || name === "Save"
        ? {
            fill: "surface-inverse",
            hover: "surface-inverse-hover",
            press: "surface-inverse-hover",
          }
        : { fill: "status-info" },
    ),
  ]);
}

function saveAction(field, canSubmit, filled) {
  const disabled = disabledPrimary("Save", "check");
  if (!canSubmit) return disabled;
  const save = () => sendButton(field, "Save", "check");
  return fieldAction({ key: "save-action", field, filled }, [disabled, save(), save()]);
}

function disabledPrimary(name, symbol = name.toLowerCase(), key = "send-disabled") {
  return primaryButton(name, icon(symbol, "text-weaker", 14), {
    key,
    focusable: false,
    disabled: true,
    fill: "surface-press",
  });
}

function composerAction(field, actions, canSubmit, filled) {
  if (actions?.running && !actions.recovery?.checking) {
    const regular = actions.steering === false ? "Send" : "Steer";
    return fieldAction({ key: "active-action", field, filled }, [
      stopButton(actions.stop),
      canSubmit ? sendButton(field, regular) : disabledPrimary(regular),
      canSubmit ? sendButton(field, "Queue") : disabledPrimary("Queue"),
    ]);
  }
  const disabled = disabledPrimary("Send", "send", canSubmit ? "send" : "send-disabled");
  if (!canSubmit) return disabled;
  return fieldAction({ key: "idle-action", field, filled }, [
    disabled,
    sendButton(field),
    sendButton(field),
  ]);
}

function toolbarButton(key, title, leading, onPress, { face, ...props } = {}) {
  return tooltip({ text: title }, [
    row(
      {
        key,
        role: "button",
        label: title,
        minW: 0,
        ...props,
        focusable: !!onPress,
        onPress,
        h: 28,
        px: 8,
        gap: 6,
        align: "center",
        radius: radius.lg,
        fill: drafting.open === key ? "surface-press" : undefined,
        hover: "surface-hover",
      },
      [
        leading,
        ...(face ?? [label(title, "control", { color: "text-weak", truncate: true, minW: 0 })]),
        icon("down", "text-weaker", 12),
      ],
    ),
  ]);
}

function startThread(project, title, selection, { group = null, worktree = true, draft: initial }) {
  drafting.started++;
  const threadId = "thread-new-" + drafting.started;
  stateOf(threadId).draft = initial;
  patch(threadId, {
    created: true,
    threadId,
    projectId: project.id,
    title: title.length > 60 ? title.slice(0, 59).trimEnd() + "…" : title,
    section: "active",
    orderKey: "a!" + String(999 - drafting.started).padStart(3, "0"),
    needsYou: null,
    unread: false,
    woke: false,
    working: false,
    workingSince: null,
    modelSelection: selection.modelSelection,
    providerInstanceId: selection.modelSelection.instanceId,
    runtimeMode: selection.runtimeMode,
    updatedAt: now,
    wakesAt: null,
    settledAt: null,
    group,
    branch: worktree ? "un/new-" + drafting.started : null,
    worktreePath: worktree
      ? project.workspaceRoot + "/.un/worktrees/" + threadId
      : project.workspaceRoot,
  });
  return threadId;
}

function draftProject(
  { project: asked, group, projects, draftVersion, draftDetached, chosen },
  live = false,
) {
  const from = live ? draftVersion : asked.id + "/" + (group?.id ?? "");
  if (drafting.from !== from) {
    drafting.from = from;
    drafting.projectId = asked.id;
    if (live) {
      drafting.worktree = chosen?.worktree;
      drafting.baseBranch = chosen?.baseBranch;
      drafting.machine = chosen?.machine;
    }
    drafting.group = draftDetached ? null : group;
    drafting.open = null;
  } else if (drafting.group) drafting.group = group;
  return (
    projects.find((entry) => entry.id === drafting.projectId) ??
    (live && (!group || drafting.projectId !== asked.id) ? projects[0] : null) ??
    asked
  );
}

/** Where the open draft starts: in a worktree or the checkout, from which branch, on which machine. */
function draftStart(project, defaultWorkspace, places, keepingSecret) {
  const preferred = (project?.defaultThreadEnvMode ?? defaultWorkspace) === "worktree";
  const { baseBranch, machine } = drafting;
  const named = machine === "auto" || machine === "here" || places?.names.includes(machine);
  // A pasted secret is in a file on this machine.
  const stays = !places || keepingSecret || stateOf("new").secrets.length > 0;
  return {
    preferred,
    worktree: drafting.worktree ?? preferred,
    baseBranch,
    machine: stays ? "here" : named ? machine : places.preferred,
  };
}

/** The checkout and branch a new thread starts from, as one button. */
function checkoutButton(worktree, branch, strong, onPress) {
  const name = worktree ? "New worktree" : "Current checkout";
  const text = (content) => label(content, "control", { color: "text-weak", shrink: false });
  return toolbarButton(
    "draft-workspace",
    !branch ? name : worktree ? name + " from " + branch : name + ", " + branch,
    icon(worktree ? "branch" : "folder", "text-weaker", 14),
    onPress,
    {
      shrink: true,
      face: [
        !branch ? text(name) : worktree ? text(name + " from") : null,
        branch
          ? label(branch, "reference", {
              color: strong ? "text-strong" : "text-weak",
              maxW: 200,
              truncate: true,
              minW: 0,
            })
          : null,
      ],
    },
  );
}

function checkoutMenu({ worktree, branch, checkout, startFrom, dismiss }) {
  const key = "draft-workspace-menu";
  const width = 320;
  const sides = segments(
    [
      { key: "folder", title: "Current checkout", symbol: "folder" },
      { key: "worktree", title: "New worktree", symbol: "branch" },
    ],
    worktree ? "worktree" : "folder",
    (side) => startFrom({ worktree: side === "worktree" }),
    "draft",
  );
  if (!checkout?.isRepo) return menu({ key, width, label: "Workspace" }, [sides]);
  const { choose, create, ...branches } = checkout.branches();
  // Auto could start the thread on another machine, which doesn't have the branch picked here.
  const { machine } = checkout;
  return branchMenu({
    key,
    width,
    header: row({ w: "full", px: menuLayout.pad, pt: menuLayout.pad, shrink: false }, [sides]),
    ...branches,
    ...(worktree
      ? {
          placeholder: "Start from a branch",
          marked: ({ name }) => name === branch,
          choose: ({ name }) => startFrom({ worktree: true, baseBranch: name, machine }),
        }
      : {
          choose(ref) {
            startFrom({ machine });
            choose(ref);
          },
          create(name) {
            startFrom({ machine });
            create(name);
          },
        }),
    dismiss,
  });
}

function draft(view, input, providers, actions) {
  const { group, projects, template } = input;
  const project = input.project && draftProject(input, !!actions);
  const places = actions?.machines;
  const { preferred, worktree, baseBranch, machine } = draftStart(
    project,
    input.defaultWorkspace,
    places,
    actions?.keepingSecret,
  );
  const thread = actions
    ? project
      ? actions.template(project)
      : { threadId: "new" }
    : {
        threadId: "draft",
        modelSelection: template.modelSelection,
        runtimeMode: template.runtimeMode,
      };
  const field = "composer-" + thread.threadId;
  const placing =
    project && thread.modelSelection
      ? places?.look({
          folder: project.noProject ? null : project.workspaceRoot,
          modelSelection: thread.modelSelection,
          accessMode: thread.runtimeMode,
        })
      : null;
  const checkout = project ? actions?.checkout(project, machine, placing) : null;
  const branch = worktree ? (baseBranch ?? checkout?.branch) : checkout?.branch;
  const submit = (message, selection) => {
    if (!message.trim() && !actions?.attachments.length) return;
    if (actions) {
      const workspace = !worktree
        ? { type: "folder" }
        : baseBranch
          ? { type: "worktree", baseBranch }
          : preferred && drafting.worktree === undefined
            ? undefined
            : { type: "worktree" };
      return actions.create(project, workspace, message, selection, drafting.group?.id, machine);
    }
    const threadId = startThread(project, firstLine(message.trim()), selection, drafting);
    send({ threadId }, message, selection);
  };
  const toggleMenu = (key) =>
    projects.length
      ? () => {
          drafting.open = drafting.open === key ? null : key;
        }
      : undefined;
  const choose = (run) => () => {
    run();
    drafting.open = null;
  };
  const dismiss = () => {
    drafting.open = null;
  };
  const startFrom = (choice) => {
    Object.assign(drafting, choice);
    actions?.place(choice);
  };
  if (drafting.open !== "draft-workspace") checkout?.forgetBranches();
  const toolbar = row(
    {
      key: "draft-toolbar",
      w: "full",
      maxW: column,
      h: toolbarLayout.size + 6,
      gap: toolbarLayout.gap,
      pt: 6,
      px: 4,
    },
    actions?.loadError
      ? [feedback("projects-error", actions.loadError, { inline: true })]
      : !project
        ? []
        : [
            toolbarButton(
              "draft-project",
              project.title,
              tile(project, 14),
              projects.length
                ? () => {
                    toggleMenu("draft-project")();
                    if (actions && drafting.open) patch("new", { projectsOpened: true });
                  }
                : undefined,
            ),
            group
              ? toolbarButton(
                  "draft-group",
                  drafting.group ? drafting.group.name : "No group",
                  icon("group", "text-weaker", 14),
                  toggleMenu("draft-group"),
                )
              : null,
            places
              ? toolbarButton(
                  "draft-machine",
                  machineTitle(machine, places.labels),
                  icon(machineSymbol(machine, places.icons), "text-weaker", 14),
                  toggleMenu("draft-machine"),
                )
              : null,
            box({ grow: 1 }),
            project.noProject
              ? null
              : checkoutButton(
                  worktree,
                  branch,
                  worktree ? !!baseBranch : checkout?.isDefault === false,
                  toggleMenu("draft-workspace"),
                ),
          ],
  );
  const strip = fallbackStrip(
    typeof actions?.fallbackNotice === "function"
      ? actions.fallbackNotice()
      : actions?.fallbackNotice,
  );
  const below = strip
    ? col({ key: "draft-below", w: "full", maxW: column, shrink: false }, [toolbar, strip])
    : toolbar;
  const overlay =
    !project || !projects.length
      ? null
      : drafting.open === "draft-project"
        ? menu(
            {
              key: "draft-project-menu",
              width: 220,
              label: "Project",
              footer:
                actions &&
                menuItem({
                  key: "draft-add-project",
                  symbol: "plus",
                  title: "Add project",
                  onPress: choose(() => patch("new", { addProject: true })),
                }),
            },
            projects.map((entry) =>
              menuItem({
                key: "draft-project-" + (entry.noProject ? "none" : entry.id),
                leading: tile(entry, 16),
                title: entry.title,
                marked: entry.id === project.id,
                onPress: choose(() => {
                  if (actions && drafting.projectId !== entry.id)
                    drafting.worktree = drafting.baseBranch = drafting.machine = undefined;
                  drafting.projectId = entry.id;
                  if (actions) patch("new", { draftProject: entry.id });
                }),
              }),
            ),
          )
        : drafting.open === "draft-workspace"
          ? checkoutMenu({ worktree, branch, checkout, startFrom, dismiss })
          : drafting.open === "draft-group" && group
            ? menu({ key: "draft-group-menu", width: 220, label: "Group" }, [
                menuItem({
                  key: "draft-group-" + group.id,
                  symbol: "group",
                  title: group.name,
                  marked: drafting.group !== null,
                  onPress: choose(() => {
                    drafting.group = group;
                    actions?.chooseGroup(group);
                  }),
                }),
                menuItem({
                  key: "draft-no-group",
                  title: "No group",
                  marked: drafting.group === null,
                  onPress: choose(() => {
                    drafting.group = null;
                    actions?.chooseGroup(null);
                  }),
                }),
              ])
            : drafting.open === "draft-machine" && places
              ? machineMenu({
                  key: "draft-machine",
                  ...places,
                  found: placing,
                  value: machine,
                  onSelect: (name) =>
                    choose(() => {
                      startFrom({ machine: name, baseBranch: undefined });
                    })(),
                })
              : null;
  const draftKey = actions?.draftId ?? "draft";
  const dropTarget = !!actions?.pick;
  const dropOver = dropTarget && dropOverTarget === draftKey;
  const root = col({ key: "draft", w: "full", grow: 1, minH: 0 }, [
    box({ grow: 1, minH: 0 }),
    composer(
      thread,
      null,
      providers,
      actions,
      {
        submit,
        toolbar: below,
        listed: projects.includes(project),
        project,
      },
      null,
      true,
    ),
    box({ grow: 1, minH: 0 }),
    dropOver ? fileDropOverlay() : null,
    overlay
      ? anchored(
          {
            anchor: drafting.open,
            side: "top",
            align: drafting.open === "draft-workspace" ? "end" : "start",
            gap: 6,
            onDismiss: dismiss,
            focusReturn: field,
          },
          [overlay],
        )
      : null,
  ]);
  return dropTarget
    ? dropFiles(
        {
          onDrop: (result) => {
            if (dropOverTarget === draftKey) dropOverTarget = null;
            actions.pick(result);
          },
          onHover: ({ active }) => {
            dropOverTarget = active
              ? draftKey
              : dropOverTarget === draftKey
                ? null
                : dropOverTarget;
          },
        },
        [root],
      )
    : root;
}

function commentChips(threadId) {
  const { comments } = stateOf(threadId);
  if (!comments.length) return null;
  return col(
    { key: "review-comments", w: "full", maxH: 108, scrollY: true, gap: 4 },
    comments.map(({ path, number, text: note, title, symbol }, index) =>
      row(
        {
          key: "review-comment-" + index,
          w: "full",
          h: 32,
          shrink: false,
          align: "center",
          px: 6,
          gap: 8,
          radius: radius.lg,
          fill: "surface-hover",
          shadow: "button",
        },
        [
          icon(symbol || "comment", symbol === "failed" ? "status-danger" : "text-weak", 14),
          label(title || path.split("/").pop() + ":" + number, "reference", {
            color: "text-strong",
            maxW: 152,
            truncate: true,
          }),
          label(firstLine(note), "control", { grow: 1, minW: 0, truncate: true }),
          iconButton({
            key: "remove-comment-" + index,
            title: title ? "Remove from composer" : "Remove comment",
            symbol: "close",
            size: 20,
            onPress: () => comments.splice(index, 1),
          }),
        ],
      ),
    ),
  );
}

const thumbnail = 64;

const entryKinds = { pdf: "file" };

/** An attached file as the gallery lists it. */
function attachedEntry({ name, path, type, mimeType, sizeBytes }) {
  const kind = previewKindForPath(name);
  return {
    name,
    path,
    kind:
      type === "image" || isImagePath(name, mimeType)
        ? "image"
        : (entryKinds[kind] ?? kind ?? "file"),
    sizeBytes: sizeBytes ?? 0,
    modifiedAt: 0,
  };
}

const entryAt = (path) => attachedEntry({ name: path.split("/").pop(), path });

function attachmentTile(file, index, { remove, retry, links, previewFile }) {
  const { name, failed, sent } = file;
  const path = file.path ?? links.detail?.files?.get(file.id)?.entry.path;
  const entry = attachedEntry({ ...file, path });
  const { kind } = entry;
  const opens = path && opensOver(entry);
  const named = col({ w: "full", h: "full", center: true, gap: 4, px: 6 }, [
    failed
      ? iconButton({
          key: "retry-attachment-" + index,
          title: "Retry",
          symbol: "reload",
          size: 20,
          iconSize: 14,
          color: "status-danger",
          onPress: retry && (() => retry(index)),
        })
      : icon(kind === "image" ? "image" : symbolOf(name), "icon-weak", 16),
    label(name, "meta", { w: "full", truncate: true, textAlign: "center" }),
    sent === undefined || failed
      ? null
      : label(Math.floor(sent * 100) + "%", "meta", { tabular: true, color: "text-weaker" }),
  ]);
  const key = "attachment-preview-" + index;
  const plain = row(
    {
      key,
      ...(opens
        ? {
            role: "button",
            label: "Open " + name,
            hover: "surface-hover",
            focusable: true,
            onPress: () => previewFile(entry, key),
          }
        : {}),
      w: thumbnail,
      h: thumbnail,
      radius: radius.lg,
      fill: "surface-1",
      border: "border-base",
      borderWidth: 0.5,
      clip: true,
    },
    [
      path && kind === "image"
        ? image(
            {
              ...(elsewhere(links) ? imageAt(path, links) : sourceOf({ path })),
              maxW: thumbnail,
              maxH: thumbnail,
              radius: radius.lg,
              cover: true,
              zoomable: true,
              alt: name,
            },
            [named],
          )
        : named,
    ],
  );
  const video = opens && mediaKind(name) === "video";
  const copy = video && elsewhere(links) && links.detail?.shownFiles?.file(links.threadId, path);
  const at = copy ? !copy.held && copy.path : !elsewhere(links) && path;
  const face =
    video && at
      ? videoStill(
          {
            key: key + "-play",
            id: file.id,
            path: at,
            name,
            width: thumbnail,
            minWidth: thumbnail,
            height: thumbnail,
            badgeSize: 24,
            onPress: () => previewFile(entry, key + "-play"),
          },
          plain,
        )
      : plain;
  return box({ key: "attachment-" + index, w: thumbnail, h: thumbnail, shrink: false }, [
    tooltip({ text: failed ? name + ". " + failed : name }, [face]),
    box({ pin: { top: 4, right: 4 } }, [
      iconButton({
        key: "remove-attachment-" + index,
        title: "Remove attachment",
        symbol: "close",
        size: 20,
        iconSize: 12,
        corner: radius.md,
        fill: "surface-floating",
        hover: "surface-3",
        border: "border-base",
        borderWidth: 0.5,
        onPress: remove && (() => remove(index)),
      }),
    ]),
  ]);
}

/** What `draw` answers, sent for at once when it asked for files of the thread. */
function drawnWithFiles(detail, draw) {
  const shown = detail?.shownFiles;
  const asked = shown?.asked;
  const drawn = draw();
  return shown?.asked === asked ? drawn : rowWithCalls({}, [drawn]);
}

function attachmentTiles(attachments, options) {
  if (!attachments?.length) return null;
  return drawnWithFiles(options.links.detail, () =>
    row(
      {
        key: "composer-attachments",
        w: "full",
        maxH: 2 * thumbnail + 8,
        scrollY: true,
        wrap: true,
        gap: 8,
      },
      attachments.map((file, index) => attachmentTile(file, index, options)),
    ),
  );
}

function limitRow(failure, actions) {
  if (!failure || actions?.failedRun !== failure.runId) return null;
  if (failure.failure?.class !== "usage_limit" || !actions.limited) return null;
  const info = actions?.limitRecovery;
  const resetAt = info?.resetAt ?? failure.failure?.resetAt ?? null;
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  const stoppedMs = info?.stoppedAt ? Date.parse(info.stoppedAt) : NaN;
  const nowMs = Date.now();
  const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
  const canSchedule =
    !!info &&
    !info.settled &&
    !info.requestPending &&
    resetAt !== null &&
    Number.isFinite(resetMs) &&
    (!Number.isFinite(stoppedMs) || resetMs > stoppedMs);
  const rec = info?.recovery;
  const scheduled =
    canSchedule &&
    rec?.runId === info.runId &&
    rec?.resetAt === resetAt &&
    rec?.autoResume === true;
  const snoozed =
    canSchedule &&
    !resetPassed &&
    rec?.runId === info.runId &&
    rec?.resetAt === resetAt &&
    rec?.snooze === true &&
    info.snoozedUntil != null &&
    Date.parse(info.snoozedUntil) > nowMs;
  const shownAt =
    scheduled && info.snoozedUntil && Date.parse(info.snoozedUntil) > resetMs
      ? info.snoozedUntil
      : resetAt;
  const timeLabel = shownAt ? formatResetTime(shownAt, nowMs) : null;
  const description =
    timeLabel !== null
      ? scheduled && !resetPassed
        ? "Resumes " + timeLabel
        : resetPassed
          ? "Reset " + timeLabel
          : "Resets " + timeLabel
      : "Reset time unavailable; retry manually";
  return {
    key: "usage-limit-banner",
    tone: "warning",
    symbol: "gauge",
    message: "Usage limit reached",
    detail: description,
    actions: canSchedule
      ? [
          dock.action({
            key: "usage-limit-snooze",
            title: snoozed ? "Wake now" : "Snooze until reset",
            disabled: info.pending || (!snoozed && resetPassed),
            onPress: () => info.onChange({ runId: info.runId, resetAt, snooze: !snoozed }),
          }),
          dock.action({
            key: "usage-limit-resume",
            title: scheduled
              ? "Cancel auto-resume"
              : resetPassed
                ? "Resume now"
                : "Resume at reset",
            raised: true,
            disabled: info.pending,
            onPress: () => info.onChange({ runId: info.runId, resetAt, autoResume: !scheduled }),
          }),
        ]
      : [],
  };
}

function fallbackStrip(info) {
  if (!info) return null;
  return row(
    {
      key: "fallback-model-notice",
      role: "status",
      w: "full",
      maxW: column,
      pt: 10,
      shrink: false,
    },
    [
      row(
        {
          w: "full",
          minH: 34,
          py: 5,
          pl: 12,
          pr: 6,
          gap: 8,
          wrap: true,
          align: "center",
          fill: "surface-1",
          radius: radius.panel,
          shadow: "raised",
        },
        [
          row({ grow: 1, minW: 240, gap: 6, align: "center", clip: true }, [
            icon("gauge", "icon-base", 14),
            label("Using " + info.fallbackModelName, "meta", {
              color: "text-strong",
              weight: 500,
              shrink: false,
            }),
            label(
              info.defaultProviderName +
                " is out of usage" +
                (info.resetsAt ? " · resets " + (formatResetTime(info.resetsAt) ?? "") : ""),
              "meta",
              { color: "text-weak", grow: 1, minW: 0, truncate: true },
            ),
          ]),
          row({ gap: 4, align: "center", shrink: false }, [
            row(
              {
                key: "fallback-use-default",
                role: "button",
                label: "Use " + info.defaultModelName,
                focusable: true,
                h: 24,
                px: 6,
                center: true,
                shrink: false,
                radius: radius.lg,
                hover: "surface-hover",
                onPress: info.onUseDefault,
              },
              [
                label("Use " + info.defaultModelName, "meta", {
                  color: "text-strong",
                  weight: 500,
                }),
              ],
            ),
            iconButton({
              key: "fallback-dismiss",
              title: "Dismiss fallback model notice",
              symbol: "close",
              size: 22,
              iconSize: 12,
              onPress: info.onDismiss,
            }),
          ]),
        ],
      ),
    ],
  );
}

function errorRow({ key, symbol = "failed", reason, copy, copyKey, copyTitle, action, dismiss }) {
  return {
    key,
    tone: "danger",
    symbol,
    ...dock.sentence(reason),
    actions: [
      copy ? dock.action({ key: copyKey, title: copyTitle, copy }) : null,
      action
        ? dock.action({
            key: action.key,
            title: action.title,
            raised: true,
            disabled: action.disabled,
            onPress: action.onPress,
          })
        : null,
    ],
    dismiss,
    dismissKey: key + "-dismiss",
  };
}

function planStep(detail, runId) {
  const items = detail.items ?? [];
  const plan = items.findLast((item) => item.type === "todo_list" && item.runId === runId);
  const steps = plan?.steps ?? [];
  const at = steps.findIndex((step) => step.status === "in_progress");
  if (at < 0) return null;
  const { step, title, text } = steps[at];
  return workLine({ key: "working-plan" }, "details", [
    label(at + 1 + " of " + steps.length + " · " + (step ?? title ?? text ?? ""), "control", {
      color: "text-weak",
      minW: 0,
      truncate: true,
    }),
  ]);
}

function workingState(threadId, detail, working) {
  const latest = detail.items?.findLast(
    (item) =>
      item.runId === working.id &&
      item.status === "running" &&
      workKind(item) &&
      !isUnwritten(item),
  );
  const { agent } = working;
  const left = subagents.leftAtWork(detail.items ?? [], working.id);
  return {
    key: "working-pill",
    lead: () =>
      agent
        ? agentIcon(agent.driver, 16, agent.id, agent.accentColor)
        : spinner("working-" + threadId),
    message: agent?.text ?? (left > 0 ? subagents.waitingOn(left) : "Working"),
    time: elapsed("working-elapsed", workingSince(threadId, working), "control", {
      color: "text-weaker",
    }),
    children: [
      planStep(detail, working.id),
      latest ? toolsLine([latest], undefined, { key: "working-step" }) : null,
    ].filter(Boolean),
  };
}

function doneState(state, detail, working, waits) {
  if (working) state.ran = working.id;
  else if (state.ran) {
    const run = detail?.runs?.get(state.ran);
    state.ran = null;
    if (run?.status === "completed" && run.startedAt && run.completedAt) {
      const done = { time: duration(seconds(run.startedAt, run.completedAt)) };
      state.done = done;
      setTimeout(() => {
        if (state.done === done) state.done = null;
      }, doneShows);
    }
  }
  if (!state.done || working || waits) return null;
  return {
    key: "done",
    lead: () => icon("passed", "status-success", 16),
    message: "Done",
    detail: state.done.time,
  };
}

function threadError(error) {
  if (!error) return null;
  return error.symbol || error.isBusy
    ? {
        key: error.key,
        tone: error.isBusy ? "neutral" : "warning",
        symbol: error.symbol,
        lead: error.isBusy ? () => spinner(error.key) : undefined,
        ...dock.sentence(error.reason),
        actions: [error.action ? dock.action(error.action) : null],
      }
    : errorRow(error);
}

function aboveComposer(threadId, actions, failure, { list = null, request = null } = {}) {
  const state = stateOf(threadId);
  const bot = actions?.bot;
  const maxW = bot ? botColumn : column;
  const rewind = actions?.rewind;
  const notice = rewind?.notice;
  const recovery = actions?.recovery;
  const commandError = actions?.commandError;
  const queued = actions?.queue;
  const detail = transcripts[threadId];
  const working = bot || !list ? null : detail?.working;
  const runFailed =
    failure &&
    actions?.failedRun === failure.runId &&
    failure.failure?.class !== "usage_limit" &&
    state.dismissedFailure !== failure.id;
  const runDetail = failure?.failure?.message ?? failure?.title ?? null;
  const background = actions?.background?.();
  const waitsOnUser = background?.tone === "warning";
  const kept = state.secrets.find(({ link }) => link === state.keptSecret?.link);
  const editing = actions?.editing;
  const states = [
    kept
      ? secrets.kept({
          asText() {
            cite(state, state.keptSecret.value, kept.at);
            state.keptSecret = null;
          },
          dismiss() {
            state.keptSecret = null;
          },
        })
      : null,
    recovery
      ? errorRow({
          key: "send-warning",
          reason: recovery.reason,
          copy: recovery.copy,
          copyKey: "copy-unsent",
          copyTitle: "Copy submitted text",
        })
      : null,
    runFailed
      ? {
          key: "run-error",
          tone: "danger",
          symbol: "failed",
          message: "The run failed",
          detail: runDetail === "The run failed." ? null : runDetail,
          dismiss: () => {
            state.dismissedFailure = failure.id;
          },
        }
      : null,
    threadError(actions?.threadError),
    ...(queued?.errors ?? []),
    commandError
      ? errorRow({
          key: commandError.key,
          reason: commandError.reason,
          copy: commandError.copy,
          copyKey: "copy-unsent",
          copyTitle: "Copy submitted text",
          action: commandError.action,
          dismiss: commandError.dismiss,
        })
      : null,
    actions?.attachmentError
      ? errorRow({
          key: "attachment-error",
          symbol: "attach",
          reason: actions.attachmentError,
          dismiss: actions.dismissAttachmentError,
        })
      : null,
    queued?.paused,
    limitRow(failure, actions),
    waitsOnUser ? background : null,
    notice
      ? {
          key: "rollback-notice",
          symbol: "reload",
          ...dock.sentence(checkpointsUi.noticeText(notice)),
          actions: [
            notice.restoreFiles && !notice.restoredBefore && notice.beforeRollback
              ? dock.action({
                  key: "rollback-undo-files",
                  title: "Undo file revert",
                  disabled: !!rewind.busy,
                  onPress: rewind.undoFiles,
                })
              : null,
          ],
          dismiss: rewind.dismiss,
        }
      : null,
    working ? workingState(threadId, detail, working) : null,
    bot || !list ? null : doneState(state, detail, working, background?.waits),
    waitsOnUser ? null : background,
  ];
  const reply = state.replyTo
    ? dock.item({
        key: "composer-reply-bar",
        symbol: state.replyTo.sideChat ? "comment" : "revert",
        message: state.replyTo.sideChat ? "From side chat" : "Replying to",
        detail: state.replyTo.preview,
        detailKey: "composer-reply-preview",
        dismiss: () => {
          state.replyTo = null;
        },
        dismissKey: "composer-reply-dismiss",
        dismissTitle: "Cancel reply",
      })
    : null;
  const edited = editing
    ? dock.item({
        key: "queued-edit-bar",
        tone: editing.left || editing.changed ? "warning" : "neutral",
        symbol: "rename",
        message: editing.left
          ? "No longer in the queue"
          : editing.changed
            ? "Changed while you were editing"
            : "Editing queued message",
        dismiss: editing.cancel,
        dismissTitle: editing.left ? "Discard" : "Cancel edit",
      })
    : null;
  return col({ w: "full", maxW, shrink: false }, [
    island({
      threadId,
      states: states.filter(Boolean),
      request,
      queue: queued?.count
        ? {
            count: queued.count,
            list: () =>
              drawnWithFiles(detail, () =>
                queued.list((file) => attachedImage(file, threadId, detail, !!actions.elsewhere)),
              ),
          }
        : null,
      folds: state.islandFolds,
      reopens: state.reopens,
      list,
      maxW,
      room: aroundComposer,
    }),
    dock.dock(threadId, [edited, reply], maxW),
  ]);
}

/** What a slim composer's "+" adds to the message: files, or a name that starts at the caret. */
function addMenu(state, actions) {
  const close = () => {
    state.adding = false;
  };
  const start = (sign) => () => {
    close();
    state.referred = { request: (state.referred?.request ?? 0) + 1, source: sign };
    state.replyFocus++;
  };
  return [
    iconButton({
      key: "composer-add",
      title: "Add",
      symbol: "plus",
      color: "text-weak",
      pressed: state.adding,
      onPress: () => {
        state.adding = !state.adding;
      },
    }),
    state.adding
      ? anchored(
          {
            anchor: "composer-add",
            side: "top",
            align: "start",
            gap: 12,
            onDismiss: close,
            focusReturn: "composer-add",
          },
          [
            menu({ key: "composer-add-menu", width: 268, label: "Add" }, [
              pickFiles({ onPick: actions.pick, onOpen: close }, [
                menuItem({
                  key: "attach",
                  title: "Attach files",
                  symbol: "attach",
                  onPress: actions.pick && close,
                }),
              ]),
              menuItem({
                key: "composer-mention",
                title: actions.refer?.known
                  ? "Mention a bot, routine or thread"
                  : "Mention a thread",
                symbol: "at",
                onPress: start("@"),
              }),
              menuItem({
                key: "composer-skill",
                title: "Use a skill",
                symbol: "book",
                onPress: start("$"),
              }),
            ]),
          ],
        )
      : null,
  ];
}

/** Puts the message sent before the one shown, or after it, in the composer. Its draft waits. */
function recall(state, { messages, more }, step, text) {
  const { id, written, edits } = state.recalled?.id
    ? state.recalled
    : { written: text, edits: new Map() };
  const at = id && text.trim() ? messages.findIndex((message) => message.id === id) : -1;
  if (at >= 0) edits.set(id, text);
  const next = Math.max(at - step, -1);
  if (next === at && !id) return;
  if (next >= messages.length - 1) more();
  if (next >= messages.length) return;
  const message = messages[next];
  state.recalled = message
    ? { id: message.id, written, edits, text: edits.get(message.id) ?? message.text }
    : { text: written };
  state.recalls++;
}

function composer(thread, request, providers, actions, draftControls, failure, isCentered = false) {
  const threadId = thread.threadId;
  if (thread.move?.state === "departed") return movedNotice(thread, actions);
  if (actions?.readOnly && !request)
    return composerFrame(
      threadId,
      { key: "subagent-bar", pb: 14 },
      [subagents.bar(actions.readOnly)],
      null,
      aboveComposer(threadId, actions, failure, { list: "transcript-" + threadId }),
    );
  if (request)
    return requestComposer(threadId, request, actions, actions?.answer(request), failure);
  const editing = actions?.editing;
  const slim = !!actions?.bot;
  const maxW = slim ? botColumn : column;
  const state = stateOf(threadId);
  const composerId = "composer-" + (actions?.draftId ?? actions?.bot?.id ?? threadId);
  const field = editing ? editing.field : composerId;
  const saves = !!editing && !editing.left;
  const picked = controls(thread, providers, actions);
  const attach = iconButton({
    key: "attach",
    title: "Attach files",
    symbol: "attach",
    color: actions && !actions.pick ? "icon-weaker" : "text-weak",
  });
  const filled =
    !!actions?.attachments.length || state.comments.length > 0 || !!actions?.keepingSecret;
  const recovery = actions?.recovery;
  const canSubmit =
    !actions ||
    (!recovery?.checking &&
      !actions.busy &&
      (!draftControls || (thread.modelSelection && draftControls.listed)));

  // A page note is sent once its picture is up. When that fails, the message stays to be sent.
  if (state.sendSoon && !actions?.uploading) {
    state.sendSoon = false;
    if (canSubmit) state.sendRequest++;
  }

  const launch = isCentered ? nextLaunch(threadId) : state.launched?.launch;
  const focusNow = state.focusNext && !actions?.unavailable;
  if (focusNow) state.focusNext = false;

  const submit = ({ text: given, primary, caret }) => {
    references.leave();
    if (!editing) state.recalled = null;
    const typed = actions?.nameSecrets?.(given, caret) ?? given;
    const asked = actions?.sideChat && !draftControls && !editing ? sideQuestion(typed) : null;
    if (asked === "") return actions.sideChat({});
    const message = asked ?? typed;
    const reply = state.replyTo;
    if (reply && !editing) state.replyTo = null;
    const quoted = formatReplyPrefix(reply);
    const attachedNotes = actions
      ? state.comments.map(({ path, number, side, source, text: note, title, url }) =>
          title
            ? title + " · " + url + "\n" + note
            : path + ":" + number + " (" + side + ", " + source + ") — " + note,
        )
      : [];
    if (actions && !editing && attachedNotes.length) state.comments.length = 0;
    const body = [message, ...attachedNotes].filter(Boolean).join("\n\n");
    const outgoing = quoted ? (body.trim() ? quoted + "\n\n" + body : quoted) : body;
    if (editing) return editing.submit(outgoing.trim(), primary);
    if (asked) actions.sideChat({ text: outgoing });
    else if (draftControls) draftControls.submit(outgoing, picked.selection());
    else if (actions) actions.send(outgoing, primary, reply && { target: reply, text: message });
    else send(thread, outgoing, picked.selection());
  };

  const refer =
    typeof actions?.refer === "function"
      ? actions.refer(draftControls?.project, picked.selection().modelSelection)
      : actions?.refer;
  const pointing =
    refer &&
    references.menu(threadId, actions.draftId ? "composer-new" : composerId, (source, command) => {
      state.referred = { request: (state.referred?.request ?? 0) + 1, source };
      state.replyFocus++;
      if (command === "model") openModel();
    });

  const text = textField({
    id: field,
    focusId: editing ? composerId : actions?.draftId ? "composer-new" : undefined,
    markdown: true,
    ...(state.replyFocus ? { focusRequest: state.replyFocus } : {}),
    onCitation: ({ at, link, anchor }) => {
      const note = pageNotes.all(link)[0];
      if (note) {
        state.passage = null;
        state.citing = { note, comment: note.comment ?? "", at, anchor };
        return;
      }
      const terminal = citations.terminalOf(link);
      if (terminal) {
        state.passage = null;
        state.citing = { terminal, comment: terminal.comment ?? "", at, anchor };
        return;
      }
      const citation = citations.of(link);
      if (!citation)
        return actions?.draftId
          ? undefined
          : openNamed(threadId, link, refer, actions?.previewFile);
      state.passage = null;
      state.citing = { ...citation, comment: citation.comment ?? "", at, anchor };
    },
    ...(!actions?.keepSecret ? {} : { onPasteSecret: actions.keepSecret }),
    onFollow: actions?.follow,
    onNotes: ({ notes }) => {
      state.secrets = notes.filter(({ link }) => secrets.holds(link));
      state.pageNotes = notes.flatMap(({ at, link }) =>
        pageNotes.all(link).map((note) => ({ ...note, at })),
      );
    },
    ...(state.cited
      ? {
          citation: state.cited.link,
          citationRequest: state.cited.request,
          citationAt: state.cited.at,
        }
      : {}),
    ...(refer
      ? {
          onTrigger: (word) => references.follow(refer, word),
          onChoose: pointing?.onChoose,
        }
      : {}),
    ...(actions?.sent && !editing
      ? {
          onHistory: ({ step, text: written }) => recall(state, actions.sent(), step, written),
          recallRequest: state.recalls,
          ...(state.recalled ? { recalled: state.recalled.text } : {}),
        }
      : {}),
    ...(state.referred
      ? { reference: state.referred.source, referenceRequest: state.referred.request }
      : {}),
    ...(state.sendRequest ? { submitRequest: state.sendRequest } : {}),
    onChange: recovery?.onChange,
    ...(editing
      ? {
          initial: editing.text,
          transient: true,
          keepText: true,
          onChange: editing.onChange,
        }
      : {}),
    onEscape:
      pointing?.dismiss ??
      editing?.cancel ??
      (state.replyTo
        ? () => {
            state.replyTo = null;
          }
        : undefined),
    ...(state.draft !== undefined
      ? {
          initial: state.draft,
          transient: true,
          onChange: ({ text: message }) => {
            state.draft = message;
          },
        }
      : {}),
    placeholder: slim
      ? "Message " + actions.bot.name + ", @ to mention, / for skills"
      : actions
        ? "Ask anything"
        : "Ask anything, @ files, $ skills, / commands",
    autoFocus: focusNow || !!draftControls || !!editing || state.draft !== undefined,
    follow: actions && !draftControls ? "transcript-" + threadId + "-viewport" : undefined,
    maxLines: 8,
    pasteFiles: !!actions,
    onPasteFiles: actions?.pick,
    onSubmit: canSubmit ? submit : undefined,
    onSubmitBlank:
      canSubmit && filled
        ? ({ primary }) => submit({ text: "", primary })
        : actions?.queue?.sendNext
          ? ({ primary }) => {
              if (primary) actions.queue.sendNext();
            }
          : undefined,
  });
  const act = saves
    ? saveAction(field, canSubmit, filled)
    : composerAction(field, actions, canSubmit, filled);

  return composerFrame(
    threadId,
    {
      key: "composer-body",
      field,
      size: [state.comments.length, actions?.attachments.length, field],
      maxW,
      slim,
    },
    [
      commentChips(threadId),
      attachmentTiles(actions?.attachments, {
        remove: actions?.removeAttachment,
        retry: actions?.retryAttachment,
        links: {
          threadId,
          here: !thread.machine || !!actions?.previewStaged,
          detail: transcripts[threadId],
        },
        previewFile: actions?.previewStaged ?? actions?.previewFile,
      }),
      box({
        key: "prompt-" + nextLaunch(threadId),
        matched: actions?.unavailable ? undefined : "prompt-" + nextLaunch(threadId),
        pin: slim
          ? { top: 4, left: 34, right: 38, bottom: 4 }
          : { top: 4, left: 2, right: 2, bottom: 40 },
      }),
      slim ? null : text,
      slim
        ? row({ key: "composer-controls", w: "full", align: "end", gap: 8 }, [
            ...addMenu(state, actions),
            col({ key: "composer-line", grow: 1, minW: 0, py: 3 }, [text]),
            act,
          ])
        : row({ key: "composer-controls", w: "full", align: "center", gap: toolbarLayout.gap }, [
            actions && !actions.uploading ? pickFiles({ onPick: actions.pick }, [attach]) : attach,
            saves ? null : picked.access,
            box({ grow: 1 }),
            saves ? null : picked.model,
            act,
          ]),
      slim ? null : picked.overlay,
      slim ? null : picked.floating,
      pointing?.node ?? null,
    ],
    draftControls?.toolbar ?? fallbackStrip(actions?.fallbackNotice),
    aboveComposer(threadId, actions, failure, {
      list: !isCentered && !draftControls ? "transcript-" + threadId : null,
      request: actions?.secretRequest ?? null,
    }),
    isCentered,
    launch,
    actions?.bot
      ? botStatus(
          actions.bot,
          launch,
          isCentered,
          isCentered || actions.answered || actions.bot.isAway
            ? null
            : transcripts[threadId]?.working,
        )
      : null,
  );
}

module.exports = {
  fullPage,
  comments(threadId) {
    return stateOf(threadId).comments;
  },
  /** Lets the pasted `value` back in the composer in place of its `link`. */
  keptSecret(threadId, link, value) {
    stateOf(threadId).keptSecret = { link, value };
  },
  /** The page notes in the composer's text, and what puts one there. */
  pageNotes(threadId) {
    const state = stateOf(threadId);
    return {
      notes: state.pageNotes,
      editing: state.citing?.note?.id ?? null,
      put(note, sends) {
        const at = state.pageNotes.find(({ id }) => id === note.id)?.at;
        cite(state, pageNotes.format(note), at);
        state.sendSoon = !!sends;
      },
    };
  },
  /** Puts `text` from a terminal in the message, which takes the keyboard. */
  quoteTerminal(threadId, text) {
    const state = stateOf(threadId);
    cite(state, citations.formatTerminal({ text }));
    state.replyFocus++;
  },
  git(threadId) {
    return transcripts[threadId]?.git ?? null;
  },
  usage(threadId) {
    return transcripts[threadId]?.contextUsage ?? null;
  },
  initialize(data, timestamp) {
    transcripts = data.threads;
    now = timestamp;
  },
  patch,
  launch(threadId) {
    const launch = nextLaunch(threadId);
    launches++;
    return launch;
  },
  workingSince,
  /** The message on its way to the queue. */
  waiting: (threadId) => {
    const sent = transcripts[threadId]?.submitted;
    return sent?.queued ? sent : null;
  },
  replyTarget: (threadId) => local.get(threadId)?.replyTo,
  restoreReply(threadId, target) {
    const state = stateOf(threadId);
    state.replyTo ??= target;
  },
  dropReply(threadId, target) {
    const state = stateOf(threadId);
    if (state.replyTo === target) state.replyTo = null;
  },
  /** A message as another thread's composer quotes it, whole. */
  quoteOf: (message) => ({
    ...makeReplyTarget(message),
    quote: String(message.text ?? "").trim(),
    sideChat: true,
  }),
  quote(threadId, target) {
    const state = stateOf(threadId);
    state.replyTo = target;
    state.replyFocus++;
  },
  /** Sets aside what the thread's draft carries besides its text while its composer edits. */
  parkDraft(threadId) {
    const state = stateOf(threadId);
    state.parked = { comments: state.comments.splice(0), replyTo: state.replyTo };
    state.replyTo = null;
    state.pageNotes = [];
    state.secrets = [];
  },
  /** Brings it back, with the comments and reply the edit had if `keepNotes`. */
  unparkDraft(threadId, keepNotes) {
    const state = stateOf(threadId);
    if (!keepNotes) state.comments.length = 0;
    state.comments.unshift(...(state.parked?.comments ?? []));
    state.replyTo = state.parked?.replyTo ?? (keepNotes ? state.replyTo : null);
    state.parked = null;
    state.pageNotes = [];
    state.secrets = [];
  },
  /** Puts the caret in the thread's composer once it is on screen. */
  focusComposer(threadId) {
    stateOf(threadId).focusNext = true;
  },
  startThread,
  draft,
  draftProject,
  draftStart,
  changes: patchesSince,
  resetDraft() {
    drafting.from = null;
  },
  update(
    threadId,
    items,
    decisions,
    working,
    starting,
    agent,
    runs,
    submitted,
    older,
    requests,
    conversationMessages,
    checkpointsData,
    files,
    shownFiles,
    knownSubagents,
    waiting,
    outliving,
  ) {
    const state = stateOf(threadId);
    if (submitted?.sentAt) state.launched = submitted;
    if (!working && starting && state.launched?.launch)
      working = { id: "starting", startedAt: state.launched.sentAt };
    if (working && agent) working = { ...working, agent };
    answers = decisions;
    runtimeRequests = requests ?? new Map();
    const activeIds = new Set();
    for (const item of items) {
      if (item.requestId && waitsOn(item)) activeIds.add(item.requestId);
    }
    for (const id of choices.keys()) {
      if (!activeIds.has(id)) choices.delete(id);
    }
    transcripts = {
      [threadId]: {
        items,
        working,
        runs,
        submitted,
        older,
        runtimeRequests,
        messages: conversationMessages ?? null,
        checkpoints: checkpointsData ?? null,
        files,
        shownFiles,
        subagents: knownSubagents,
        waiting,
        outliving,
      },
    };
    state.version++;
    state.received++;
  },
  setChanges(changes) {
    extensionChanges = changes;
  },
  column,
  appendText,
  /** Draws what `threadId` missed while closed in place, as opening it does. */
  reopen(threadId) {
    stateOf(threadId).reopens++;
  },
  render(view, { thread, cwd }, providers, actions) {
    const threadId = thread.threadId;
    const find = actions?.find;
    const older = find?.result?.history ? null : actions?.older;
    const derived = derive(threadId, find?.result ?? actions?.jump, !!actions?.bot);
    const { rows: allRows, live, request, hit, failure, rowVersions: allVersions } = derived;
    const rows = [];
    const rowVersions = [];
    const agents = actions?.allProviders ?? providers;
    const stop = actions?.stopSubagent;
    const rewind = actions?.rewind;
    const rewindVersion = rewind ? ":" + rewind.version + (rewind.busy ? ":busy" : "") : "";
    for (let i = 0; i < allRows.length; i++) {
      const entry = allRows[i];
      if (!isListed(entry)) continue;
      if (
        actions?.bot &&
        !entry.user &&
        !entry.message &&
        !entry.plan &&
        !entry.surface &&
        botArtifacts(entry.tools ?? entry.fold ?? []).length === 0
      ) {
        continue;
      }
      rows.push(entry);
      rowVersions.push(
        entry.user
          ? allVersions[i] +
              rewindVersion +
              references.skillsVersion() +
              delegatesIn(entry.user, { threadId, detail: transcripts[threadId] }).version
          : entry.event
            ? allVersions[i] +
              ":" +
              events.names(entry.event, agents, transcripts[threadId]?.subagents)
            : entry.agent
              ? allVersions[i] + ":" + stop?.busy({ id: subagents.idOf(entry.agent) })
              : allVersions[i],
      );
    }
    const upcoming =
      !actions?.bot && !find && !hit && rows.length
        ? events.pendingHandoff(transcripts[threadId]?.runs, thread.modelSelection, agents)
        : null;
    if (upcoming) {
      const sent = rows.findIndex((entry) => entry.key === "user-pending");
      const at = sent < 0 ? rows.length : sent;
      if (at) rowVersions[at - 1] += ":handoff";
      rows.splice(at, 0, { key: "event-" + upcoming.id, event: upcoming });
      rowVersions.splice(at, 0, "handoff:" + events.names(upcoming, agents) + ":" + (sent < 0));
    }
    const moves = (rows.length && !find && !hit && actions?.bot?.moves) || [];
    addMoves(moves, rows, rowVersions, transcripts[threadId], !!older);
    const activities = actions?.bot && Array.isArray(actions.activities) ? actions.activities : [];
    if (activities.length > 0) {
      let prevStamp = 0;
      const activityRows = activities.map((activity) => {
        const showTime = !prevStamp || (activity.createdAt || 0) - prevStamp > 10 * 60 * 1000;
        if (showTime) prevStamp = activity.createdAt || 0;
        return {
          key: "act-" + activity.id,
          activity,
          showTime,
        };
      });
      if (rows.length === 0) {
        for (const aRow of activityRows) {
          rows.push(aRow);
          rowVersions.push(1);
        }
      } else {
        for (let i = activityRows.length - 1; i >= 0; i--) {
          rows.unshift(activityRows[i]);
          rowVersions.unshift(1);
        }
      }
    }
    const match = hit ? (hit.location ??= locate(hit, cwd)) : null;
    const selected = hit
      ? rows.findIndex(
          (entry) =>
            entry.message?.id === hit.item.id ||
            entry.plan?.id === hit.item.id ||
            entry.key === match.key ||
            (entry.fold ?? entry.tools)?.some((item) => item.id === hit.item.id),
        )
      : -1;
    if (rows[selected]?.fold && !hit.revealed) {
      opened.add(rows[selected].key);
      hit.revealed = true;
      rowVersions[selected] += ":revealed";
    }
    if (rows[selected]?.plan && collapsedPlans.has(rows[selected].plan.id)) {
      collapsedPlans.delete(rows[selected].plan.id);
      rowVersions[selected] += ":expanded";
    }
    const list = "transcript-" + threadId;
    const state = stateOf(threadId);
    const activeRequest = actions?.unavailable ? null : request;
    const emptyPane =
      rows.length === 0 &&
      !older &&
      !activeRequest &&
      !actions?.hasQueue &&
      !actions?.rewind?.notice &&
      !failure &&
      thread.move?.state !== "departed" &&
      (actions ? !!actions.canCenterEmpty : true);
    const drawComposer = () =>
      composer(thread, activeRequest, providers, actions, null, failure, false);
    const docks = (node) => {
      const docked = col({ w: "full", shrink: false }, [node]);
      return actions?.dock ? actions.dock(docked) : docked;
    };
    const body = emptyPane
      ? col({ key: "thread-empty-" + threadId, w: "full", grow: 1, minH: 0 }, [
          box({ grow: 1, minH: 0 }),
          composer(thread, null, providers, actions, null, null, true),
          box({ grow: 1, minH: 0 }),
        ])
      : virtualRows(
          {
            instantHeight: true,
            onNearStart: older && !older.error && !older.key ? older.load : undefined,
            stickBottom: !hit && (!!actions || live || state.sent > 0),
            scrollBar: true,
            grow: 1,
            minH: 96,
            w: "full",
          },
          {
            key: list,
            scrollY: false,
            count: rows.length,
            estimatedRowHeight: 60,
            rowHeights: heightsOf(rows),
            version: [
              threadId,
              derived.list,
              !!older,
              state.listVersion,
              cwd ?? "",
              hit?.key ?? "",
              actions?.bot?.id ?? "",
              !!actions?.bot?.index,
              !!actions?.forking,
              !!actions?.unavailable,
              activities.length,
              activities[activities.length - 1]?.id ?? "",
              moves.length,
            ],
            ...(selected >= 0 ? { scrollToIndex: selected } : {}),
            rowVersions,
            rowKey: (index) => "row-" + rows[index].key,
            renderRow(index) {
              const shown = transcripts[threadId]?.shownFiles;
              const asks = () => (shown?.asked ?? 0) + references.asks();
              const asked = asks();
              const drawn = drawRow(
                rows[index],
                index === 0 && !older,
                index === rows.length - 1,
                threadId,
                {
                  threadId,
                  cwd,
                  providers: agents,
                  bot: actions?.bot,
                  match,
                  hit,
                  refer: actions?.refer,
                  addToChat: actions?.addToChat,
                  show: actions?.show,
                  fork: actions?.fork,
                  forking: actions?.forking,
                  unavailable: actions?.unavailable,
                  rewind: actions?.rewind,
                  previewFile: actions?.previewFile,
                  follow: actions?.follow,
                  openHere: actions?.openHere,
                  here: !thread.machine,
                  drawChange: actions?.drawChange,
                  stopSubagent: stop,
                  detail: transcripts[threadId],
                },
              );
              const child = asks() === asked ? drawn : rowWithCalls({}, [drawn]);
              return index === selected && rows[index].fold && opened.has(rows[index].key)
                ? reveal({ target: "thread-match" }, [child])
                : child;
            },
          },
          [box({ h: itemGap, shrink: false })],
          docks(
            actions?.drawing
              ? view.Memo(
                  "thread-composer",
                  state.comments.length
                    ? actions.drawing +
                        "\0" +
                        state.comments
                          .map((c) => (c.url ?? c.path + ":" + c.number) + "=" + c.text)
                          .join("\0")
                    : actions.drawing,
                  () => col({ w: "full", shrink: false }, [drawComposer()]),
                )
              : drawComposer(),
          ),
        );
    const dropTarget =
      !actions?.readOnly && !activeRequest && thread.move?.state !== "departed" && !!actions?.pick;
    const dropOver = dropTarget && dropOverTarget === threadId;
    const records = transcripts[threadId]?.subagents;
    const peeked = state.peek && allRows.find(({ agent }) => agent?.id === state.peek)?.agent;
    const root = col({ key: "thread-" + threadId, w: "full", grow: 1, minH: 0 }, [
      body,
      dropOver ? fileDropOverlay() : null,
      thread.move?.state === "departed" || actions?.readOnly
        ? null
        : passageToolbar(thread, state, {
            sideChat: actions?.sideChat,
            canSend: !activeRequest,
          }),
      peeked ? subagents.card(peeked, { providers: agents, records }) : null,
      find
        ? anchored({ anchor: "options-anchor", side: "bottom", align: "start", gap: 6 }, [
            findBar("thread", find, null, find.dismiss),
          ])
        : null,
      checkpointsUi.confirmRewind({
        dialog: actions?.rewind?.dialog,
        onCancel: actions?.rewind?.cancel,
        onConfirm: actions?.rewind?.confirm,
      }),
    ]);
    return dropTarget
      ? dropFiles(
          {
            onDrop: (result) => {
              if (dropOverTarget === threadId) dropOverTarget = null;
              actions.pick(result);
            },
            onHover: ({ active }) => {
              dropOverTarget = active
                ? threadId
                : dropOverTarget === threadId
                  ? null
                  : dropOverTarget;
            },
          },
          [root],
        )
      : root;
  },
};
