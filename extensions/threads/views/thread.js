const {
  anchored,
  backdrop,
  box,
  col,
  elapsed,
  feedback,
  fieldAction,
  findBar,
  pickFiles,
  dialogActions,
  fold,
  icon,
  iconButton,
  label,
  menu,
  menuItem,
  radius,
  rich,
  reveal,
  row,
  submitField,
  textField,
  tile,
  toolbarLayout,
  virtualRows,
} = require("./view");
const { approval, pending, question } = require("./request");
const { controls } = require("./pickers");

const column = 744;
const itemGap = 20;
let transcripts = {};
const opened = new Set();
let answers = new Map();
let runtimeRequests = new Map();
const choices = new Map();
const local = new Map();
const unacknowledged = [];
let patched = 0;
let now;
const drafting = {
  from: null,
  projectId: null,
  group: null,
  worktree: true,
  open: null,
  started: 0,
};

function patch(threadId, fields) {
  patched++;
  unacknowledged.push({ version: patched, threadId, fields });
}

function patchesSince(since) {
  while (unacknowledged.length && unacknowledged[0].version <= since) unacknowledged.shift();
  if (!unacknowledged.length) return null;
  const dirty = {};
  for (const { threadId, fields } of unacknowledged)
    dirty[threadId] = { ...dirty[threadId], ...fields };
  return { version: patched, patches: dirty };
}

function stateOf(threadId) {
  let state = local.get(threadId);
  if (!state) {
    state = { comments: [], version: 0, listVersion: 0, sent: 0, derived: null };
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

function seconds(from, to) {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

function duration(total) {
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + "m " + (total % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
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

const hidden = new Set(["reasoning", "checkpoint", "run_interrupt_request", "error"]);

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

function toolRow(item) {
  const running = item.status === "running" || item.status === "pending";
  const failed =
    item.status === "failed" ||
    (item.type === "command_execution" && item.exitCode !== undefined && item.exitCode !== 0);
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
      title ??= "Searched the web";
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
      title ??= item.type.replaceAll("_", " ");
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
    ],
  );
  if (!reply) return line;
  return col({ key: "answered-" + item.id, w: "full", shrink: false, pb: 10 }, [
    line,
    label(reply, "control", { color: "text-strong", wrap: true, pl: 38, pr: 14, mt: -4 }),
  ]);
}

function toolCard(items) {
  const rows = [];
  items.forEach((item, i) => {
    if (i > 0) rows.push(box({ w: "full", h: 1, shrink: false, fill: "border-weak" }));
    rows.push(toolRow(item));
  });
  return col(
    {
      key: "tool-card-" + items[0].id,
      w: "full",
      fill: "bg-weak",
      radius: radius.xl,
      border: "border-base",
      borderWidth: 0.5,
      clip: true,
    },
    rows,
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
  const parts = user ? [item.text] : paragraphs(item.text ?? item.markdown);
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

function highlight(pieces, { start, end }) {
  let offset = 0;
  return pieces.flatMap((piece) => {
    const value = piece.text ?? piece;
    const from = Math.max(0, start - offset);
    const to = Math.min(value.length, end - offset);
    offset += value.length;
    if (to <= from) return [piece];
    const style = typeof piece === "string" ? {} : piece;
    return [
      from ? { ...style, text: value.slice(0, from) } : null,
      { ...style, text: value.slice(from, to), color: "status-warning", underline: true },
      to < value.length ? { ...style, text: value.slice(to) } : null,
    ].filter(Boolean);
  });
}

function text(key, content, links) {
  const hit = key === links?.match?.key;
  const style = {
    key: hit ? "thread-match" : key,
    w: "full",
    size: 14,
    lineHeight: 22,
    color: "text-strong",
    wrap: true,
  };
  if (
    !hit &&
    !content.includes("`") &&
    !content.includes("**") &&
    !(links?.cwd && content.includes("]("))
  )
    return label(content, "body", style);
  const pieces = spans(content, links, style);
  return rich(hit ? highlight(pieces, links.match) : pieces, style);
}

function commandKey(item) {
  const ref = item.nativeItemRef;
  return ref?.strength === "strong" && ref.driver && ref.nativeId && item.runId
    ? JSON.stringify([item.runId, item.providerTurnId, ref.driver, ref.nativeId])
    : null;
}

function withApprovals(items, working) {
  const commands = new Map();
  const skip = new Set();
  for (const item of items) {
    if (item.type !== "command_execution") continue;
    const key = commandKey(item);
    if (key) commands.set(key, item);
    if (item.status === "running" && item.runId === working?.id && working) item.tracking = true;
  }
  for (const item of items) {
    if (item.type !== "approval_request") continue;
    const command = commands.get(commandKey(item));
    if (!command) continue;
    command.approval = item;
    skip.add(item);
  }
  return items.filter((item) => !skip.has(item));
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
    if (item.type === "assistant_message") {
      flush();
      blocks.push({ message: item });
    } else if (item.requestId || item.type === "run_interrupt_result") {
      flush();
      blocks.push({ tools: [item], notice: true });
    } else tools.push(item);
  }
  flush();
  return blocks;
}

function drawBlock(block, links) {
  if (block.tools) return toolCard(block.tools);
  return col(
    { key: "message-" + block.message.id, w: "full", gap: itemGap },
    paragraphs(block.message.text).map((part, i) => text(block.message.id + "-" + i, part, links)),
  );
}

function timeline(detail, messages, request, hit) {
  const items = withApprovals(
    messages.map((item) => {
      if (item.type === "proposed_plan" && item.id === hit?.item.id)
        return { ...item, type: "assistant_message", text: item.markdown };
      return item.type === "command_execution" ? { ...item } : item;
    }),
    detail.working,
  );
  const runs = [];
  const lastByRun = new Map();
  for (const item of items) {
    if (hidden.has(item.type)) continue;
    if (
      item.type === "user_message" &&
      ((item.inputIntent === "queued_turn" &&
        (item.status === "pending" || item.status === "cancelled")) ||
        (item.runId && detail.runs?.get(item.runId)?.status === "queued"))
    )
      continue;
    const last = runs.at(-1);
    if (last && last.runId === item.runId && item.type !== "user_message") last.items.push(item);
    else {
      const segment = { runId: item.runId, items: [item] };
      runs.push(segment);
      lastByRun.set(item.runId, segment);
    }
  }
  const rows = [];
  const streams = new Map();
  let working = request ? null : detail.working;
  for (const run of runs) {
    const ask = run.items.find((item) => item.type === "user_message");
    if (ask) rows.push({ key: "user-" + ask.id, user: ask });
    const rest = run.items.filter((item) => item !== ask);
    const summary = detail.runs?.get(run.runId);
    const last = lastByRun.get(run.runId) === run;
    const completed = last && summary?.status === "completed";
    const answerAt = rest.findLastIndex(
      (item) => item.type === "assistant_message" && item.phase === "final_answer",
    );
    const live = (detail.working && detail.working.id === run.runId) || rest.some(isLive);
    const foldWork = last && !live && answerAt >= 0;
    if (foldWork || completed) {
      const work = foldWork ? rest.slice(0, answerAt) : [];
      const timed = work.filter((item) => item.startedAt);
      const start = summary?.startedAt ?? summary?.requestedAt ?? timed[0]?.startedAt;
      const end = summary?.completedAt ?? timed.at(-1)?.completedAt ?? timed.at(-1)?.startedAt;
      const worked = start && end ? duration(seconds(start, end)) : null;
      if (workBlocks(work).length) rows.push({ key: "fold-" + run.runId, fold: work, worked });
      else if (completed && worked) rows.push({ key: "worked-" + run.runId, worked });
    }
    for (const block of workBlocks(foldWork ? rest.slice(answerAt) : rest)) {
      if (
        working &&
        last &&
        working.id === run.runId &&
        block.message &&
        block.message === rest[answerAt]
      ) {
        rows.push({ key: "working-" + working.id, working });
        working = null;
      }
      if (block.tools) rows.push({ key: "tools-" + block.tools[0].id, ...block });
      else {
        const { parts, nextCut } = splitParagraphs(block.message.text);
        const start = rows.length;
        parts.forEach((part, i) => rows.push({ key: block.message.id + "-" + i, paragraph: part }));
        if (block.message.streaming) {
          streams.set(block.message.id, {
            item: block.message,
            start,
            count: parts.length,
            keep: Math.max(0, parts.length - 1),
            cut: nextCut,
          });
        }
      }
    }
  }
  if (detail.submitted) rows.push({ key: "user-pending", user: detail.submitted });
  if (working) rows.push({ key: "working-" + working.id, working });
  return { rows, streams };
}

function centered(child, props = {}) {
  return row({ w: "full", justify: "center", px: 24, ...props }, [
    col({ w: "full", maxW: column }, [child]),
  ]);
}

function botMessage(message, bot) {
  if (!bot || !message) return message;
  for (const [tag, source] of [
    ["bot-instructions", bot.instructions],
    ["bot-memory-index", bot.index],
  ]) {
    if (!source?.trim()) continue;
    const prefix = "<" + tag + ">\n" + source.trim() + "\n</" + tag + ">\n\n";
    if (message.startsWith(prefix)) message = message.slice(prefix.length);
  }
  const peerMatch = message.match(
    /^The message below came from another bot \(([^,]+), depth \d+\/\d+\)[^\n]*\n<bot-message[^>]*>\n([\s\S]*?)\n<\/bot-message>/,
  );
  if (peerMatch) {
    return { fromBot: peerMatch[1], text: peerMatch[2].replaceAll("\\u003c", "<") };
  }
  return message;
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
                [icon("comment", "icon-strong", 15)],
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

function drawRow(entry, first, last, threadId, links) {
  const frame = { w: "full", pt: first ? 32 - itemGap : 0, pb: last ? 16 : itemGap };
  if (entry.working)
    return fold(frame, [
      centered(
        row({ key: "working-indicator", align: "center", h: 24 }, [
          elapsed("working-elapsed", entry.working.startedAt ?? entry.working.requestedAt, "body", {
            shimmer: label("Working for", "body", { key: "working-label" }),
          }),
        ]),
      ),
    ]);
  if (entry.user) {
    const parsed = botMessage(entry.user.text, links.bot);
    const fromBot = typeof parsed === "object" && parsed ? parsed.fromBot : null;
    const message = typeof parsed === "object" && parsed ? parsed.text : parsed;
    const isBotChat = !!links.bot;
    return fold(first ? { ...frame, fadeIn: stateOf(threadId).entrance } : frame, [
      centered(
        row({ key: entry.key, w: "full", justify: fromBot ? "start" : "end" }, [
          col(
            {
              maxW: isBotChat ? 420 : 460,
              minW: 0,
              shrink: true,
              py: 10,
              px: 14,
              gap: fromBot ? 4 : 0,
              fill: fromBot ? "surface-hover" : isBotChat ? "surface-2" : "surface-1",
              border: fromBot ? "border-weak" : undefined,
              borderWidth: fromBot ? 1 : 0,
              radius: isBotChat ? radius.panel : radius.xl,
            },
            [
              fromBot
                ? label("From " + fromBot, "meta", { color: "text-weaker", weight: 500 })
                : null,
              ...(entry.user.attachments ?? []).map((a) =>
                label(a.name, "reference", { truncate: true }),
              ),
              entry.key === links.match?.key
                ? rich(highlight([entry.user.text], links.match), {
                    key: "thread-match",
                    size: 14,
                    lineHeight: 22,
                    color: "text-strong",
                    wrap: true,
                  })
                : message
                  ? label(message, "body", { color: "text-strong", wrap: true })
                  : null,
            ],
          ),
        ]),
      ),
    ]);
  }
  if (entry.paragraph) {
    if (links.bot) {
      return fold(frame, [
        centered(
          row({ key: "bot-bubble-" + entry.key, w: "full", justify: "start" }, [
            col(
              {
                maxW: 480,
                minW: 0,
                shrink: true,
                py: 10,
                px: 14,
                fill: "surface-hover",
                border: "border-weak",
                borderWidth: 1,
                radius: radius.panel,
              },
              [text(entry.key, entry.paragraph, links)],
            ),
          ]),
        ),
      ]);
    }
    return fold(frame, [centered(text(entry.key, entry.paragraph, links))]);
  }
  if (links.bot) {
    const artifacts = botArtifacts(entry.tools ?? entry.fold);
    const rendered = renderBotArtifacts(artifacts, threadId);
    return rendered ? fold(frame, [centered(rendered)]) : null;
  }
  if (entry.notice) return fold(frame, [centered(toolCard(entry.tools))]);
  const open = opened.has(entry.key);
  const count = entry.tools?.length;
  const current = entry.tools?.find((item) => item.tracking);
  const title = count
    ? count + (count === 1 ? " tool call" : " tool calls")
    : entry.worked
      ? "Worked for " + entry.worked
      : "Work";
  if (!entry.fold && !entry.tools)
    return fold(frame, [
      centered(label(title, "control", { key: entry.key, color: "text-weaker", h: 24 })),
    ]);
  return fold(
    {
      ...frame,
      keepOnScreen: entry.key,
      list: entry.tools ? undefined : "transcript-" + threadId,
      onPress() {
        if (open) opened.delete(entry.key);
        else opened.add(entry.key);
        const derived = stateOf(threadId).derived;
        const index = derived?.rows.indexOf(entry) ?? -1;
        if (index >= 0) derived.rowVersions[index]++;
      },
    },
    [
      centered(
        row(
          {
            gap: 4,
            h: 22,
            align: "center",
            shrink: false,
          },
          [
            label(title, "control", { color: "text-weaker" }),
            open ? null : toolTime(current),
            row({ w: 12, h: 12, center: true, rotate: open ? 90 : 0 }, [
              icon("right", "text-weaker", 12),
            ]),
          ],
        ),
        { key: entry.key, role: "button", focusable: true, label: title },
      ),
      ...(open
        ? [
            centered(
              col(
                { w: "full", gap: itemGap, pt: 12 },
                entry.tools
                  ? [toolCard(entry.tools)]
                  : workBlocks(entry.fold).map((b) => drawBlock(b, links)),
              ),
            ),
          ]
        : []),
    ],
  );
}

function composerFrame(
  children,
  props = {},
  below = null,
  recovery = null,
  above = null,
  isCentered = false,
) {
  return col(
    {
      key: "composer-area",
      w: "full",
      minH: 0,
      shrink: false,
      align: "center",
      px: 24,
      pt: isCentered ? 16 : 0,
      pb: 16,
    },
    [
      above,
      recovery
        ? col(
            {
              key: "send-recovery",
              w: "full",
              maxW: column,
              px: 20,
              shrink: false,
              enter: "none",
              exit: "none",
            },
            [
              row(
                {
                  key: "send-warning",
                  role: "status",
                  w: "full",
                  gap: 6,
                  align: "center",
                  fill: "surface-1",
                  shadow: "floating",
                  radius: radius.panel,
                  pl: 12,
                  pr: recovery.copy ? 5 : 12,
                  pt: recovery.copy ? 4 : 7,
                  pb: (recovery.copy ? 4 : 7) + radius.panel,
                  mb: -radius.panel,
                },
                [
                  label(recovery.reason, "meta", {
                    grow: 1,
                    minW: 0,
                    wrap: true,
                    color: "status-danger",
                  }),
                  recovery.copy,
                ],
              ),
            ],
          )
        : null,
      backdrop(
        {
          key: "composer",
          w: "full",
          minH: 0,
          shrink: true,
          maxW: column,
          tint: "surface-1",
          tintOpacity: 0.78,
          sigma: 12,
          radius: radius.panel,
          shadow: "floating",
          pt: 14,
          pl: 16,
          pr: 10,
          pb: 10,
          gap: 12,
          ...props,
        },
        children,
      ),
      below,
    ],
  );
}

function derive(threadId, find) {
  const state = stateOf(threadId);
  if (state.derived?.version === state.version && state.derived.hit === find?.hit)
    return state.derived;
  const detail = transcripts[threadId];
  const items = detail?.items ?? detail?.visibleTurnItems.map(({ item }) => item) ?? [];
  const request = pending(items, answers, detail?.runtimeRequests ?? runtimeRequests);
  const messages = find?.history
    ? find.history.map(({ item }) => item)
    : detail?.older?.size
      ? [...detail.older.values(), ...items]
      : items;
  const { rows, streams } = timeline(
    find?.history ? {} : (detail ?? {}),
    messages,
    request,
    find?.hit,
  );
  state.derived = {
    hit: find?.hit,
    history: !!find?.history,
    version: state.version,
    rows,
    rowVersions: rows.map((entry) => (opened.has(entry.key) ? 1 : 0)),
    streams,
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
    const { parts, nextCut } = splitParagraphs(span.item.text, span.cut);
    const oldTail = span.count - span.keep;
    const newTail = parts.length;
    if (newTail < oldTail) return false;
    if (oldTail === 1 && newTail >= 1) {
      const tailIndex = span.start + span.keep;
      if (derived.rows[tailIndex].paragraph !== parts[0]) {
        derived.rows[tailIndex].paragraph = parts[0];
        derived.rowVersions[tailIndex]++;
      }
    }
    const added = newTail - oldTail;
    if (added > 0) {
      const insertAt = span.start + span.count;
      const extraRows = [];
      const extraVersions = [];
      for (let i = oldTail; i < newTail; i++) {
        extraRows.push({ key: id + "-" + (span.keep + i), paragraph: parts[i] });
        extraVersions.push(0);
      }
      derived.rows.splice(insertAt, 0, ...extraRows);
      derived.rowVersions.splice(insertAt, 0, ...extraVersions);
      span.count += added;
      for (const other of derived.streams.values()) {
        if (other !== span && other.start >= insertAt) other.start += added;
      }
      state.listVersion++;
    }
    if (parts.length >= 2) {
      span.keep += parts.length - 1;
      span.cut = nextCut;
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
    [
      col(
        { key: "request-body", w: "full", gap: 12, minH: 0, shrink: true, scrollY: true },
        card.body,
      ),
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
        : null,
      actions?.commandFeedback,
      dialogActions(actionButtons, { key: "request-actions" }),
    ],
    { key: "request-card-" + request.requestId, enter: "fade scale:0.98 spring:0.18" },
    null,
    null,
    actions?.queueNode,
  );
}

function movedNotice(thread) {
  return composerFrame(
    [
      row({ w: "full", align: "center", gap: 10 }, [
        icon("handoff", "text-weak", 15),
        label("This thread continues on " + thread.move.machine, "control", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: "text-strong",
        }),
      ]),
    ],
    { key: "moved", pb: 14 },
  );
}

function primaryButton(name, child, props) {
  return row(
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
  );
}

function stopButton(onPress) {
  return primaryButton(
    "Stop",
    box({ w: 8, h: 8, radius: 1.5, fill: onPress ? "text-on-accent" : "text-weaker" }),
    {
      key: "interrupt",
      focusable: !!onPress,
      disabled: !onPress,
      fill: onPress ? "status-danger" : "surface-press",
      onPress,
    },
  );
}

function sendButton(field, name = "Send") {
  return submitField({ field }, [
    primaryButton(
      name,
      icon(name.toLowerCase(), "text-on-inverse", 14),
      name === "Send"
        ? {
            fill: "surface-inverse",
            hover: "surface-inverse-hover",
            press: "surface-inverse-hover",
          }
        : { fill: "status-info" },
    ),
  ]);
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

function toolbarButton(key, title, leading, onPress) {
  return row(
    {
      key,
      role: "button",
      label: title,
      focusable: !!onPress,
      onPress,
      h: 28,
      px: 8,
      gap: 6,
      align: "center",
      radius: radius.md,
      fill: drafting.open === key ? "surface-press" : undefined,
      hover: "surface-hover",
    },
    [
      leading,
      label(title, "control", { color: "text-weak" }),
      row({ w: 10, h: 10, center: true, rotate: 90 }, [icon("right", "text-weaker", 10)]),
    ],
  );
}

function startThread(project, title, selection, { group = null, worktree = true, draft: initial }) {
  drafting.started++;
  const threadId = "thread-new-" + drafting.started;
  stateOf(threadId).draft = initial;
  if (!initial) stateOf(threadId).entrance = drafting.started;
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

function draftProject({ project: asked, group, projects, draftVersion }, live = false) {
  const from = live ? draftVersion : asked.id + "/" + (group?.id ?? "");
  if (drafting.from !== from) {
    drafting.from = from;
    drafting.projectId = asked.id;
    if (live) drafting.worktree = undefined;
    drafting.group = group;
    drafting.open = null;
  } else if (drafting.group) drafting.group = group;
  return (
    projects.find((entry) => entry.id === drafting.projectId) ??
    (live && (!group || drafting.projectId !== asked.id) ? projects[0] : null) ??
    asked
  );
}

function draft(view, input, providers, actions) {
  const { group, projects, template } = input;
  const project = input.project && draftProject(input, !!actions);
  const worktree =
    drafting.worktree ?? (project?.defaultThreadEnvMode ?? input.defaultWorkspace) === "worktree";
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
  const submit = (message, selection) => {
    if (!message.trim() && !actions?.attachments.length) return;
    if (actions) return actions.create(project, worktree, message, selection, drafting.group?.id);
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
              toggleMenu("draft-project"),
            ),
            project.noProject
              ? null
              : toolbarButton(
                  "draft-workspace",
                  worktree ? "New worktree" : "Current checkout",
                  icon(worktree ? "branch" : "folder", "text-weaker", 13),
                  toggleMenu("draft-workspace"),
                ),
            group
              ? toolbarButton(
                  "draft-group",
                  drafting.group ? drafting.group.name : "No group",
                  icon("group", "text-weaker", 13),
                  toggleMenu("draft-group"),
                )
              : null,
          ],
  );
  const overlay =
    !project || !projects.length
      ? null
      : drafting.open === "draft-project"
        ? menu(
            { key: "draft-project-menu", width: 220, label: "Project" },
            projects.map((entry) =>
              menuItem({
                key: "draft-project-" + (entry.noProject ? "none" : entry.id),
                leading: tile(entry, 16),
                title: entry.title,
                marked: entry.id === project.id,
                onPress: choose(() => {
                  if (actions && drafting.projectId !== entry.id) drafting.worktree = undefined;
                  drafting.projectId = entry.id;
                }),
              }),
            ),
          )
        : drafting.open === "draft-workspace"
          ? menu({ key: "draft-workspace-menu", width: 220, label: "Workspace" }, [
              menuItem({
                key: "draft-worktree",
                symbol: "branch",
                title: "New worktree",
                marked: worktree,
                onPress: choose(() => {
                  drafting.worktree = true;
                }),
              }),
              menuItem({
                key: "draft-folder",
                symbol: "folder",
                title: "Current checkout",
                marked: !worktree,
                onPress: choose(() => {
                  drafting.worktree = false;
                }),
              }),
            ])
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
            : null;
  return col({ key: "draft", w: "full", grow: 1, minH: 0 }, [
    box({ grow: 1, minH: 0 }),
    composer(
      thread,
      null,
      providers,
      actions,
      {
        submit,
        toolbar,
        listed: projects.includes(project),
      },
      null,
      true,
    ),
    box({ grow: 1, minH: 0 }),
    overlay
      ? anchored(
          {
            anchor: drafting.open,
            side: "top",
            align: "start",
            gap: 6,
            onDismiss: dismiss,
            focusReturn: field,
          },
          [overlay],
        )
      : null,
  ]);
}

function commentChips(threadId, attachments, removeAttachment) {
  const comments = attachments ?? stateOf(threadId).comments;
  if (!comments.length) return null;
  return col(
    { key: "review-comments", w: "full", maxH: 108, scrollY: true, gap: 4 },
    comments.map(({ path, number, text: note, title, symbol, name }, index) =>
      row(
        {
          key: (attachments ? "attachment-" : "review-comment-") + index,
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
          icon(
            attachments ? "attach" : symbol || "comment",
            symbol === "failed" ? "status-danger" : "text-weak",
            14,
          ),
          label(name || title || path.split("/").pop() + ":" + number, "reference", {
            color: "text-strong",
            maxW: attachments ? undefined : 152,
            grow: attachments ? 1 : undefined,
            truncate: true,
          }),
          attachments
            ? null
            : label(firstLine(note), "control", { grow: 1, minW: 0, truncate: true }),
          iconButton({
            key: (attachments ? "remove-attachment-" : "remove-comment-") + index,
            title: attachments
              ? "Remove attachment"
              : title
                ? "Remove from composer"
                : "Remove comment",
            symbol: "close",
            size: 20,
            onPress: attachments
              ? removeAttachment && (() => removeAttachment(index))
              : () => comments.splice(index, 1),
          }),
        ],
      ),
    ),
  );
}

function composer(thread, request, providers, actions, draftControls, failure, isCentered = false) {
  const threadId = thread.threadId;
  if (thread.move?.state === "departed") return movedNotice(thread);
  if (request) return requestComposer(threadId, request, actions, actions?.answer(request));
  const bot = actions?.bot;
  const field = "composer-" + (bot?.id ?? threadId);
  const state = stateOf(threadId);
  const picked = controls(thread, providers, actions);
  const attach = iconButton({
    key: "attach",
    title: "Attach files",
    symbol: "attach",
    color: actions?.uploading ? "icon-weaker" : "text-weak",
  });
  const hasFiles = !!actions?.attachments.length;
  const recovery = actions?.recovery;
  const canSubmit =
    !actions ||
    (!recovery?.checking &&
      !actions.busy &&
      (!draftControls || (thread.modelSelection && draftControls.listed)));
  const submit = ({ text: message, primary }) => {
    if (draftControls) draftControls.submit(message, picked.selection());
    else if (actions) actions.send(message, primary);
    else send(thread, message, picked.selection());
  };
  return composerFrame(
    [
      commentChips(threadId, actions?.attachments, actions?.removeAttachment),
      textField({
        id: field,
        onChange: recovery?.onChange,
        ...(state.draft !== undefined
          ? {
              initial: state.draft,
              transient: true,
              onChange: ({ text: message }) => {
                state.draft = message;
              },
            }
          : {}),
        placeholder: bot
          ? "Message " + bot.name
          : actions
            ? "Ask anything"
            : "Ask anything, @ files, $ skills, / commands",
        autoFocus: !!draftControls || state.draft !== undefined,
        follow: actions && !draftControls ? "transcript-" + threadId + "-viewport" : undefined,
        maxLines: 8,
        onSubmit: canSubmit ? submit : undefined,
        onSubmitBlank:
          canSubmit && (hasFiles || (!actions && state.comments.length))
            ? ({ primary }) => submit({ text: "", primary })
            : undefined,
      }),
      actions?.commandFeedback,
      failure && actions?.failedRun === failure.runId && state.dismissedFailure !== failure.id
        ? feedback("run-error", failure.failure?.message ?? failure.title ?? "The run failed.", {
            dismiss: () => {
              state.dismissedFailure = failure.id;
            },
          })
        : null,
      feedback("attachment-error", actions?.attachmentError, {
        dismiss: actions?.dismissAttachmentError,
      }),
      row({ key: "composer-controls", w: "full", align: "center", gap: toolbarLayout.gap }, [
        bot
          ? null
          : actions && !actions.uploading
            ? pickFiles({ onPick: actions.pick }, [attach])
            : attach,
        bot ? null : picked.access,
        box({ grow: 1 }),
        picked.model,
        composerAction(
          field,
          bot ? null : actions,
          canSubmit,
          hasFiles || state.comments.length > 0,
        ),
      ]),
      picked.overlay,
      picked.floating,
    ],
    bot ? { maxW: 640 } : {},
    draftControls?.toolbar,
    recovery,
    actions?.queueNode,
    isCentered,
  );
}

module.exports = {
  comments(threadId) {
    return stateOf(threadId).comments;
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
  startThread,
  draft,
  draftProject,
  changes: patchesSince,
  resetDraft() {
    drafting.from = null;
  },
  update(threadId, items, decisions, working, runs, submitted, older, requests) {
    if (submitted && (threadId === "new" || submitted.entrance)) {
      submitted.entrance ??= ++drafting.started;
      stateOf(threadId).entrance = submitted.entrance;
    }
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
      [threadId]: { items, working, runs, submitted, older, runtimeRequests },
    };
    stateOf(threadId).version++;
  },
  column,
  appendText,
  render(view, { thread, cwd }, providers, actions) {
    const threadId = thread.threadId;
    const find = actions?.find;
    const older = find?.result?.history ? null : actions?.older;
    const derived = derive(threadId, find?.result);
    const { rows: allRows, live, request, hit, failure, rowVersions: allVersions } = derived;
    const rows = [];
    const rowVersions = [];
    for (let i = 0; i < allRows.length; i++) {
      const entry = allRows[i];
      if (
        actions?.bot &&
        !entry.working &&
        !entry.user &&
        !entry.paragraph &&
        botArtifacts(entry.tools ?? entry.fold).length === 0
      ) {
        continue;
      }
      rows.push(entry);
      rowVersions.push(allVersions[i]);
    }
    const match = hit ? (hit.location ??= locate(hit, cwd)) : null;
    const selected = hit
      ? rows.findIndex(
          (entry) => entry.key === match.key || entry.fold?.some((item) => item.id === hit.item.id),
        )
      : -1;
    if (rows[selected]?.fold && !hit.revealed) {
      opened.add(rows[selected].key);
      hit.revealed = true;
      rowVersions[selected]++;
    }
    const list = "transcript-" + threadId;
    const state = stateOf(threadId);
    const activeRequest = actions?.unavailable ? null : request;
    const emptyPane =
      rows.length === 0 &&
      !older &&
      !activeRequest &&
      !actions?.hasQueue &&
      !failure &&
      thread.move?.state !== "departed" &&
      (actions ? !!actions.canCenterEmpty : true);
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
            grow: 1,
            minH: 96,
            w: "full",
          },
          {
            key: list,
            scrollY: false,
            count: rows.length,
            estimatedRowHeight: 60,
            version: [
              threadId,
              state.version,
              state.listVersion,
              cwd ?? "",
              hit?.key ?? "",
              actions?.bot?.id ?? "",
              !!actions?.bot?.index,
            ],
            ...(selected >= 0 ? { scrollToIndex: selected } : {}),
            rowVersions,
            rowKey: (index) => "row-" + rows[index].key,
            renderRow(index) {
              const child = drawRow(
                rows[index],
                index === 0 && !older,
                index === rows.length - 1,
                threadId,
                {
                  threadId,
                  cwd,
                  bot: actions?.bot,
                  match,
                },
              );
              return index === selected && rows[index].fold && opened.has(rows[index].key)
                ? reveal({ target: "thread-match" }, [child])
                : child;
            },
          },
          [box({ h: itemGap, shrink: false })],
          composer(thread, activeRequest, providers, actions, null, failure, false),
        );
    return col({ key: "thread-" + threadId, w: "full", grow: 1, minH: 0 }, [
      body,
      find
        ? anchored({ anchor: "options-anchor", side: "bottom", align: "start", gap: 6 }, [
            findBar("thread", find, null, find.dismiss),
          ])
        : null,
    ]);
  },
};
