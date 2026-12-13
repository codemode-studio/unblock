const {
  box,
  col,
  fold,
  icon,
  iconButton,
  label,
  radius,
  rich,
  row,
  submitField,
  textField,
  virtualRows,
} = require("./view");
const { approval, pending, question } = require("./request");

const column = 744;
const itemGap = 20;
let transcripts = {};
const opened = new Set();
const answers = new Map();
const choices = new Map();
let revision = 0;

function seconds(from, to) {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

function duration(total) {
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + "m " + (total % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

function paragraphs(content) {
  return content
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function firstLine(content) {
  return content.split("\n")[0];
}

const hidden = new Set(["reasoning", "checkpoint", "user_message"]);

function toolRow(item) {
  const running = item.status === "running" || item.status === "pending";
  const failed =
    item.status === "failed" ||
    item.type === "error" ||
    (item.type === "command_execution" && item.exitCode !== undefined && item.exitCode !== 0);
  const resolution = item.requestId ? answers.get(item.requestId) : undefined;
  const declined = resolution && ["decline", "cancel", "skip"].includes(resolution.decision);
  const waiting = item.status === "waiting" && !resolution;
  const glyph = declined
    ? icon("failed", "text-weaker", 14)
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
  switch (item.type) {
    case "command_execution":
      title ??= firstLine(item.input);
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
      if (resolution)
        meta = resolution.note
          ? "Redirected"
          : (item.options?.find((option) => option.decision === resolution.decision)?.label ??
            resolution.decision);
      break;
    case "error":
      title = item.failure?.message ?? title ?? "Error";
      break;
    case "user_input_request":
      title = item.questions[0]?.question ?? item.title ?? "Question";
      if (resolution)
        meta =
          resolution.note ?? (resolution.decision === "skip" ? "Skipped" : resolution.decision);
      break;
    default:
      title ??= item.type.replaceAll("_", " ");
  }
  const took = item.startedAt && item.completedAt ? seconds(item.startedAt, item.completedAt) : 0;
  if (!meta && took) meta = duration(took);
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
  return row(
    { key: "tool-" + item.id, w: "full", h: 36, shrink: false, px: 14, gap: 10, align: "center" },
    [
      glyph,
      label(title, "control", {
        grow: 1,
        truncate: true,
        mono:
          (item.type === "command_execution" && !item.title) ||
          (item.type === "approval_request" && item.prompt?.includes("`")),
        color: (failed || waiting) && !resolution ? "text-strong" : "text-weak",
      }),
      changes ?? (meta ? label(meta, "reference") : null),
    ],
  );
}

function toolCard(items) {
  const rows = [];
  items.forEach((item, i) => {
    if (i > 0) rows.push(box({ w: "full", h: 1, shrink: false, fill: "border-weak" }));
    rows.push(toolRow(item));
  });
  return col(
    {
      key: "tools-" + items[0].id,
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

function spans(content) {
  const out = [];
  content.split("`").forEach((part, i) => {
    if (i % 2) return out.push({ text: part, mono: true, size: 13 });
    part.split("**").forEach((piece, k) => {
      if (piece) out.push(k % 2 ? { text: piece, weight: 600 } : piece);
    });
  });
  return out;
}

function text(key, content, props = {}) {
  const style = {
    key,
    w: "full",
    size: 14,
    lineHeight: 22,
    color: "text-strong",
    wrap: true,
    ...props,
  };
  if (!content.includes("`") && !content.includes("**")) return label(content, "body", style);
  return rich(spans(content), style);
}

function workBlocks(items) {
  const blocks = [];
  let tools = [];
  const flush = () => {
    if (tools.length) blocks.push({ tools });
    tools = [];
  };
  for (const item of items) {
    if (hidden.has(item.type)) continue;
    if (item.status === "waiting" && item.requestId && !answers.has(item.requestId)) continue;
    if (item.type === "assistant_message") {
      flush();
      blocks.push({ message: item });
    } else tools.push(item);
  }
  flush();
  return blocks;
}

function drawBlock(block) {
  if (block.tools) return toolCard(block.tools);
  return col(
    { key: "message-" + block.message.id, w: "full", gap: itemGap },
    paragraphs(block.message.text).map((part, i) => text(block.message.id + "-" + i, part)),
  );
}

function timeline(detail) {
  const items = detail.visibleTurnItems.map((visible) => visible.item);
  const runs = [];
  for (const item of items) {
    const last = runs.at(-1);
    if (last && last.runId === item.runId) last.items.push(item);
    else runs.push({ runId: item.runId, items: [item] });
  }
  const rows = [];
  for (const run of runs) {
    const ask = run.items.find((item) => item.type === "user_message");
    if (ask) rows.push({ key: "user-" + ask.id, user: ask });
    const rest = run.items.filter((item) => item !== ask);
    const answerAt = rest.findLastIndex(
      (item) => item.type === "assistant_message" && item.phase === "final_answer",
    );
    const live = rest.some(
      (item) => item.streaming || item.status === "running" || item.status === "waiting",
    );
    if (!live && answerAt >= 0) {
      const work = rest.slice(0, answerAt);
      const timed = work.filter((item) => item.startedAt);
      if (workBlocks(work).length) {
        const start = timed[0]?.startedAt;
        const end = timed.at(-1)?.completedAt ?? timed.at(-1)?.startedAt;
        rows.push({
          key: "fold-" + run.runId,
          fold: work,
          worked: start && end ? duration(seconds(start, end)) : null,
        });
      }
      const answer = rest[answerAt];
      paragraphs(answer.text).forEach((part, i) =>
        rows.push({ key: answer.id + "-" + i, paragraph: part }),
      );
      continue;
    }
    for (const block of workBlocks(rest)) {
      if (block.tools) rows.push({ key: "tools-" + block.tools[0].id, tools: block.tools });
      else
        paragraphs(block.message.text).forEach((part, i) =>
          rows.push({ key: block.message.id + "-" + i, paragraph: part }),
        );
    }
  }
  return rows;
}

function centered(child, props = {}) {
  return row({ w: "full", justify: "center", px: 24, ...props }, [
    col({ w: "full", maxW: column }, [child]),
  ]);
}

function drawRow(entry, first, last, threadId) {
  const frame = { w: "full", pt: first ? 32 : 0, pb: last ? 16 : itemGap };
  if (entry.user)
    return fold(frame, [
      centered(
        row({ key: entry.key, w: "full", justify: "end" }, [
          col(
            {
              maxW: 460,
              minW: 0,
              shrink: true,
              py: 10,
              px: 14,
              fill: "surface-1",
              radius: radius.xl,
            },
            [label(entry.user.text, "body", { color: "text-strong", wrap: true })],
          ),
        ]),
      ),
    ]);
  if (entry.paragraph) return fold(frame, [centered(text(entry.key, entry.paragraph))]);
  if (entry.tools) return fold(frame, [centered(toolCard(entry.tools))]);
  const open = opened.has(entry.key);
  const title = entry.worked ? "Worked for " + entry.worked : "Work";
  return fold(
    {
      ...frame,
      keepOnScreen: entry.key,
      list: "transcript-" + threadId,
      onPress() {
        if (open) opened.delete(entry.key);
        else opened.add(entry.key);
        revision++;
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
              col({ w: "full", gap: itemGap, pt: 12 }, workBlocks(entry.fold).map(drawBlock)),
            ),
          ]
        : []),
    ],
  );
}

function composerFrame(children, props = {}) {
  return col({ key: "composer-area", w: "full", shrink: false, align: "center", px: 24, pb: 16 }, [
    col(
      {
        key: "composer",
        w: "full",
        maxW: column,
        fill: "surface-1",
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
  ]);
}

function settle(request, resolution) {
  answers.set(request.requestId, resolution);
  revision++;
}

function requestComposer(threadId, request) {
  const answer = (decision, note) => settle(request, { decision, note });
  const card =
    request.type === "approval_request"
      ? approval(request, answer)
      : question(request, answer, choices.get(request.requestId) ?? 0, (i) => {
          choices.set(request.requestId, i);
        });
  return composerFrame(
    [
      ...card.body,
      textField({
        id: "composer-" + threadId,
        placeholder: card.placeholder,
        maxLines: 8,
        onSubmit: ({ text: note }) => answer("decline", note),
      }),
      row({ w: "full", align: "center", gap: 8, justify: "end" }, card.actions),
    ],
    { key: "request-" + request.requestId, enter: "fade scale:0.98 spring:0.18" },
  );
}

function composer(threadId, detail) {
  const request =
    detail &&
    pending(
      detail.visibleTurnItems.map(({ item }) => item),
      answers,
    );
  if (request) return requestComposer(threadId, request);
  const field = "composer-" + threadId;
  return composerFrame([
    textField({
      id: field,
      placeholder: "Ask anything, @ files, $ skills, / commands",
      maxLines: 8,
    }),
    row({ w: "full", align: "center", gap: 4 }, [
      iconButton({ key: "attach", title: "Attach files", symbol: "attach", color: "text-weak" }),
      iconButton({ key: "access", title: "Access", symbol: "access", color: "text-weak" }),
      box({ grow: 1 }),
      row(
        {
          key: "model",
          role: "button",
          label: "Model",
          focusable: true,
          h: 28,
          px: 8,
          gap: 6,
          radius: radius.md,
          align: "center",
          hover: "surface-hover",
        },
        [
          icon("claude", "icon-strong", 15),
          label("Opus 5.5", "control"),
          label("High", "control", { color: "text-weaker" }),
        ],
      ),
      submitField({ field }, [
        row(
          {
            key: "send",
            role: "button",
            label: "Send",
            w: 28,
            h: 28,
            center: true,
            radius: radius.lg,
            fill: "surface-inverse",
            shadow: "raised",
          },
          [icon("send", "text-on-inverse", 14)],
        ),
      ]),
    ]),
  ]);
}

module.exports = {
  git(threadId) {
    return transcripts[threadId]?.git ?? null;
  },
  usage(threadId) {
    return transcripts[threadId]?.contextUsage ?? null;
  },
  initialize(fixture) {
    transcripts = fixture?.threads ?? {};
  },
  render(view, { thread }) {
    const detail = transcripts[thread.threadId];
    const rows = detail ? timeline(detail) : [];
    const live = detail?.visibleTurnItems.some(
      ({ item }) => item.streaming || item.status === "running" || item.status === "waiting",
    );
    const list = "transcript-" + thread.threadId;
    const body = virtualRows(
      { key: list, stickBottom: Boolean(live), grow: 1, minH: 0, w: "full" },
      {
        key: list,
        count: rows.length,
        estimatedRowHeight: 60,
        version: [thread.threadId, revision],
        rowKey: (index) => "row-" + rows[index].key,
        renderRow(index) {
          return drawRow(rows[index], index === 0, index === rows.length - 1, thread.threadId);
        },
      },
    );
    return col({ key: "thread-" + thread.threadId, w: "full", grow: 1, minH: 0 }, [
      body,
      composer(thread.threadId, detail),
    ]);
  },
};
