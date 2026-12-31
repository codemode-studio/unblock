const {
  box,
  col,
  fadeScroll,
  grip,
  icon,
  iconButton,
  image,
  keycap,
  keymap,
  label,
  radius,
  row,
  slideRow,
  toolbarActions,
  toolbarLayout,
} = require("./view");
const citations = require("./citations");
const botMessage = require("./bot-message");
const references = require("./references");
const dock = require("./dock");
const queuedEdit = require("./queued-edit");

const rowH = 34;
const listH = 194;
const picture = { w: 28, h: 20, most: 3 };
const LANES = ["completion", "notification", "message"];
const errors = new Map();
const drags = new Map();
const moves = new Map();

function firstLine(content) {
  return content.split("\n")[0];
}

function titleOf(text, attachments) {
  return (
    firstLine(references.plain(citations.preview(text))) ||
    attachments?.map(({ name }) => name).join(", ") ||
    "Queued message"
  );
}

function queueLane(message) {
  if (message?.delegatedCompletion !== undefined) return "completion";
  if (message?.notification !== undefined) return "notification";
  return "message";
}

function findTurnUserMessage(items, run) {
  for (const item of items.values()) {
    if (
      item.type === "user_message" &&
      (item.messageId === run.userMessageId || item.runId === run.id)
    )
      return item;
  }
  return null;
}

/** `queued` in the order a drop left it, until the kernel's own order has changed to match. */
function withMove(threadId, queued) {
  const move = moves.get(threadId);
  if (!move) return queued;
  const from = queued.findIndex(({ id }) => id === move.runId);
  const others = queued.toSpliced(from, 1);
  const to =
    move.beforeRunId === null
      ? others.length
      : others.findIndex(({ id }) => id === move.beforeRunId);
  const order = queued.map(({ id }) => id).join();
  move.order ??= order;
  if (from < 0 || to < 0 || from === to || (move.saved && move.order !== order)) {
    moves.delete(threadId);
    return queued;
  }
  return others.toSpliced(to, 0, queued[from]);
}

function orderedQueuedRuns(threadId, runs, messages, items) {
  const queued = [];
  for (const run of runs.values()) {
    if (run.status === "queued") queued.push(run);
  }
  if (!queued.length) return [];
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal ?? 0) - (right.queuePosition ?? right.ordinal ?? 0) ||
      (left.ordinal ?? 0) - (right.ordinal ?? 0),
  );
  const waiting = withMove(threadId, queued);
  const byRun = new Map();
  for (const run of waiting) {
    const message = messages.get(run.userMessageId) ?? findTurnUserMessage(items, run);
    byRun.set(run.id, { run, message, lane: queueLane(message) });
  }
  const lanes = LANES.map((lane) => ({
    entries: waiting.filter((run) => byRun.get(run.id).lane === lane),
    index: 0,
  }));
  const ordered = [];
  for (;;) {
    let next = null;
    for (const lane of lanes) {
      const candidate = lane.entries[lane.index];
      if (!candidate) continue;
      const candidateTime = Date.parse(candidate.requestedAt ?? "") || 0;
      const nextTime = next ? Date.parse(next.run.requestedAt ?? "") || 0 : Infinity;
      if (!next || candidateTime < nextTime) next = { lane, run: candidate };
    }
    if (!next) break;
    ordered.push(byRun.get(next.run.id));
    next.lane.index += 1;
  }
  return ordered;
}

function derive({
  threadId,
  runs,
  messages,
  items,
  running,
  steering,
  selectedThread,
  departed,
  hasPendingRequest,
  bot,
}) {
  const ordered = orderedQueuedRuns(threadId, runs, messages, items);
  const paused = ordered.some(({ run }) => run.queueHeld === true);
  const settled = selectedThread?.settledOverride === "settled";
  let stopRequested = false;
  if (running) {
    for (const item of items.values()) {
      if (
        item.runId === running.id &&
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled"
      ) {
        stopRequested = true;
        break;
      }
    }
  }
  const canSteerAny =
    !!running &&
    !hasPendingRequest &&
    !stopRequested &&
    steering !== false &&
    !settled &&
    !departed;
  const canStartAny = !running && !settled && !departed;
  const movable = ordered.filter(({ lane }) => lane === "message").length > 1;
  const entries = ordered.map(({ run, message, lane }) => {
    const automatic = lane !== "message";
    const guest = message?.context?.guest !== undefined;
    const said = message?.context?.guest?.text ?? message?.text ?? "";
    const { text, wrap } = bot ? botMessage.read(said) : { text: said };
    const startsOwnTurn = run.freshContext === true || run.outputSchema !== undefined;
    const canSteer = canSteerAny && !automatic && !startsOwnTurn;
    const canStart = canStartAny && !automatic;
    return {
      runId: run.id,
      messageId: run.userMessageId ?? run.id,
      message,
      text,
      wrap,
      title: titleOf(text, message?.attachments),
      automatic,
      editable: !automatic && !guest,
      send: canSteer ? "steer" : canStart ? "start" : null,
      canMove: !automatic && movable,
    };
  });
  return { entries, paused, settled, departed };
}

function recordResult(threadId, id, error, text) {
  if (id === "threads.moveQueued") {
    const move = moves.get(threadId);
    if (error) moves.delete(threadId);
    else if (move) move.saved = true;
  }
  const editing = id === "threads.editQueued";
  if (editing) queuedEdit.settle(threadId, !!error);
  if (error) errors.set(threadId, { reason: error, text: editing ? null : text });
  else errors.delete(threadId);
}

/** Follows a drag of `runId` through `shown`, the rows on screen, and moves it where it drops. */
function reorder(threadId, runId, shown, entries, actions, { phase, steps, y, height }) {
  if (phase === "move") {
    drags.set(threadId, { runId, shown, steps, y, height });
    return;
  }
  drags.delete(threadId);
  if (phase === "cancel" || !steps) return;
  const from = shown.indexOf(runId);
  const to = Math.min(shown.length - 1, Math.max(0, from + steps));
  const movable = entries.filter(({ canMove }) => canMove).map((entry) => entry.runId);
  const others = movable.filter((id) => id !== runId);
  const dropped = shown.toSpliced(from, 1).toSpliced(to, 0, runId);
  const next = dropped.slice(to + 1).find((id) => others.includes(id));
  const previous = dropped.slice(0, to).findLast((id) => others.includes(id));
  const beforeRunId = next ?? others[others.indexOf(previous) + 1] ?? null;
  if (beforeRunId === (movable[movable.indexOf(runId) + 1] ?? null)) return;
  if (actions.move(runId, beforeRunId)) moves.set(threadId, { runId, beforeRunId, saved: false });
}

/** Where the row at `index` is drawn from its place while another, or itself, is dragged. */
function slideOf(drag, index) {
  if (!drag) return { y: 0, held: false };
  const from = drag.shown.indexOf(drag.runId);
  if (index === from) return { y: drag.y, held: true };
  const to = from + drag.steps;
  if (index > from && index <= to) return { y: -drag.height, held: false };
  if (index < from && index >= to) return { y: drag.height, held: false };
  return { y: 0, held: false };
}

function sendNow(entry, first, onPress) {
  const caps = first ? keymap.keycaps({ modKey: true, key: "enter" }) : [];
  return row(
    {
      key: "queue-send-" + entry.runId,
      role: "button",
      label: "Send now",
      ...(onPress ? { focusable: true, onPress } : { disabled: true }),
      h: 26,
      pl: 8,
      pr: caps.length ? 4 : 8,
      gap: 8,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      press: "surface-press",
    },
    [
      row({ gap: 6, align: "center" }, [
        icon("send", "icon-weak", 14),
        label("Send now", "meta", { color: "text-weak" }),
      ]),
      caps.length ? toolbarActions(caps.map((text) => keycap(text, 18))) : null,
    ],
  );
}

/** What a row shows of the images in its message, and that it carries other files. */
function files(entry, pictureOf) {
  const shown = (entry.message?.attachments ?? []).map((file) => ({ file, ...pictureOf(file) }));
  const images = shown.filter(({ image: isImage }) => isImage).slice(0, picture.most);
  return [
    ...images.map(({ file, source }, index) => {
      const empty = row(
        {
          key: "queue-image-empty-" + entry.runId + "-" + index,
          w: picture.w,
          h: picture.h,
          center: true,
          fill: "surface-3",
        },
        [icon("image", "icon-weak", 12)],
      );
      return box(
        {
          key: "queue-image-" + entry.runId + "-" + index,
          w: picture.w,
          h: picture.h,
          shrink: false,
          clip: true,
          radius: radius.sm,
          border: "border-base",
          borderWidth: 0.5,
        },
        [
          source
            ? image(
                {
                  ...source,
                  maxW: picture.w,
                  maxH: picture.h,
                  radius: radius.sm,
                  cover: true,
                  alt: file.name,
                },
                [empty],
              )
            : empty,
        ],
      );
    }),
    shown.some(({ image: isImage }) => !isImage) ? icon("attach", "icon-weak", 14) : null,
  ];
}

function waitingRow(
  entry,
  { first, enabled, editing, actions, pictureOf, shown, held, onMove, onEdit },
) {
  const control = (key, title, symbol, onPress) =>
    iconButton({
      key: key + "-" + entry.runId,
      title,
      symbol,
      size: 26,
      iconSize: 14,
      color: "icon-weak",
      onPress: enabled ? onPress : undefined,
    });
  const send =
    entry.send && !editing
      ? sendNow(entry, first, enabled ? () => actions[entry.send](entry.runId) : undefined)
      : null;
  const more = [
    entry.editable && !editing
      ? control("queue-edit", "Edit queued message", "rename", onEdit)
      : null,
    entry.runId && !editing
      ? control("queue-cancel", "Remove from queue", "close", () => actions.cancel(entry.runId))
      : null,
    first ? null : send,
  ].filter(Boolean);
  return row(
    {
      key: "queue-row-" + (entry.runId ?? "sent"),
      role: "listitem",
      label: entry.title,
      w: "full",
      h: rowH,
      pl: entry.canMove ? 2 : 10,
      pr: 4,
      gap: 8,
      align: "center",
      shrink: false,
      radius: radius.panel,
      fill: held ? "surface-3" : undefined,
      hover: held ? undefined : "surface-2",
      hoverGroup: true,
      enter: "none",
      exit: "none",
    },
    [
      entry.canMove
        ? grip({
            key: "queue-grip-" + entry.runId,
            title: "Reorder",
            color: "text-weak",
            rows: shown,
            row: entry.runId,
            onMove: enabled ? onMove : undefined,
          })
        : null,
      ...files(entry, pictureOf),
      row({ grow: 1, minW: 0, h: "full", gap: toolbarLayout.gap, align: "center" }, [
        row({ grow: 1, minW: 0, h: "full", pr: 4, gap: 8, align: "center" }, [
          label(entry.title, "control", {
            color: entry.automatic ? "text-weak" : "text-strong",
            minW: 0,
            truncate: true,
          }),
          entry.automatic || editing
            ? label(editing ? "Editing" : "Auto", "meta", { color: "text-weaker", shrink: false })
            : null,
          more.length && !held
            ? row(
                {
                  pin: { right: 0, top: 0, bottom: 0 },
                  pl: 8,
                  gap: toolbarLayout.gap,
                  align: "center",
                  fill: "surface-2",
                  revealOnHover: true,
                  hoverTransition: 0,
                },
                more,
              )
            : null,
        ]),
        first && !held ? send : null,
      ]),
    ],
  );
}

/** Whether `entry` is `sent`, which learns the id the kernel gave it only with the reply. */
function isSent({ messageId, text }, sent) {
  if (sent.messageId) return messageId === sent.messageId;
  return !sent.known?.has(messageId) && text.trim() === sent.text.trim();
}

/** What the island says about the queue, and `list`, which draws its messages. */
function render({ threadId, state, sent, kept, running, busy, unavailable, actions }) {
  const { paused, settled, departed } = state;
  const entries = departed ? [] : state.entries;
  const edit = queuedEdit.of(threadId);
  const error = errors.get(threadId);
  const enabled = !unavailable && !settled;
  const next = entries.find(({ send }) => send);
  const pending = !!sent && !entries.some((entry) => isSent(entry, sent));
  const shown = entries.map(({ runId }) => runId);
  if (drags.get(threadId)?.shown.join() !== shown.join()) drags.delete(threadId);
  const drag = drags.get(threadId);
  const list = (pictureOf) => {
    const drawn = entries.map((entry, index) => {
      const slide = slideOf(drag, index);
      return slideRow({ row: entry.runId, ...slide }, [
        waitingRow(entry, {
          first: entry === next,
          enabled,
          editing: entry.runId === edit?.runId,
          actions,
          pictureOf,
          shown,
          held: slide.held,
          onMove: (gesture) => reorder(threadId, entry.runId, shown, entries, actions, gesture),
          onEdit: edit && queuedEdit.isDirty(edit) ? undefined : () => actions.edit(entry),
        }),
      ]);
    });
    for (const each of kept?.rows ?? [])
      drawn.push(
        waitingRow(
          {
            runId: each.messageId,
            message: { attachments: each.files },
            title: titleOf(each.text, each.files),
          },
          { enabled: true, pictureOf, actions: { cancel: () => kept.remove(each) } },
        ),
      );
    if (pending)
      drawn.push(
        waitingRow({ message: sent, title: titleOf(sent.text, sent.attachments) }, { pictureOf }),
      );
    return fadeScroll({ fade: 20, fromTop: true }, [
      col(
        {
          key: "queue-list",
          role: "list",
          label: "Queued messages",
          w: "full",
          maxH: listH,
          pad: 6,
          shrink: false,
        },
        drawn,
      ),
    ]);
  };
  const rows = {
    count: entries.length + (kept?.rows.length ?? 0) + (pending ? 1 : 0),
    list,
    sendNext: next && enabled && !edit ? () => actions[next.send](next.runId) : null,
    paused: null,
    errors: [],
  };
  if (paused) {
    const canResume = enabled && !busy && !running;
    rows.paused = {
      key: "queue-paused",
      tone: "warning",
      symbol: "attention",
      message: "Queue paused",
      actions: [
        dock.action({
          key: "queue-resume",
          title: "Resume",
          raised: true,
          disabled: !canResume,
          onPress: canResume ? () => actions.resume() : undefined,
        }),
      ],
    };
  }
  const held = kept?.rows.find((each) => each.held);
  if (held)
    rows.errors.push({
      key: "queue-held",
      tone: "danger",
      symbol: "failed",
      ...dock.sentence(held.held),
      actions: [
        dock.action({
          key: "queue-send-again",
          title: "Send again",
          onPress: () => kept.again(held),
        }),
        dock.action({ key: "queue-remove", title: "Remove", onPress: () => kept.remove(held) }),
      ],
    });
  if (error) {
    const forget = () => errors.delete(threadId);
    rows.errors.push({
      key: "queue-error",
      tone: "danger",
      symbol: "failed",
      ...dock.sentence(error.reason),
      dismiss: forget,
      actions: [
        error.text
          ? dock.action({
              key: "queue-copy-error",
              title: "Copy queued text",
              copy: { text: error.text, onCopied: forget },
            })
          : null,
      ],
    });
  }
  return rows;
}

module.exports = { derive, recordResult, render };
