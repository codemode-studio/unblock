const {
  box,
  button,
  col,
  fadeScroll,
  fieldAction,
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
  submitField,
  textField,
} = require("./view");
const citations = require("./citations");
const references = require("./references");
const dock = require("./dock");

const rowH = 34;
const listH = 194;
const editingH = 320;
const picture = { w: 28, h: 20, most: 3 };
const LANES = ["completion", "notification", "message"];
const edits = new Map();
const staleNotices = new Map();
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
    const text = message?.context?.guest?.text ?? message?.text ?? "";
    const startsOwnTurn = run.freshContext === true || run.outputSchema !== undefined;
    const canSteer = canSteerAny && !automatic && !startsOwnTurn;
    const canStart = canStartAny && !automatic;
    return {
      runId: run.id,
      messageId: run.userMessageId ?? run.id,
      message,
      text,
      title: titleOf(text, message?.attachments),
      automatic,
      editable: !automatic && !guest,
      send: canSteer ? "steer" : canStart ? "start" : null,
      canMove: !automatic && movable,
    };
  });
  return { entries, paused, settled, departed };
}

function reconcile(threadId, entries) {
  const edit = edits.get(threadId);
  if (!edit) return;
  const current = entries.find((entry) => entry.runId === edit.runId);
  if (!current) {
    edits.delete(threadId);
    if (edit.dirty && edit.text.trim() && !edit.sent) {
      staleNotices.set(threadId, {
        reason: "This queued message is no longer waiting.",
        text: edit.text,
      });
    }
    return;
  }
  if (current.text === edit.baseText) return;
  if (edit.saved || current.text === edit.sent) edits.delete(threadId);
  else if (edit.dirty) edit.staleChanged = true;
  else edit.baseText = edit.text = current.text;
}

function recordResult(threadId, id, error, text) {
  if (id === "threads.moveQueued") {
    const move = moves.get(threadId);
    if (error) moves.delete(threadId);
    else if (move) move.saved = true;
  }
  const edit = id === "threads.editQueued" ? edits.get(threadId) : null;
  if (error) {
    if (edit) edit.sent = null;
    errors.set(threadId, { reason: error, text });
    return;
  }
  errors.delete(threadId);
  if (edit?.sent) edit.saved = true;
}

function clearThread(threadId) {
  edits.delete(threadId);
  staleNotices.delete(threadId);
  errors.delete(threadId);
  drags.delete(threadId);
  moves.delete(threadId);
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
  return row(
    {
      key: "queue-send-" + entry.runId,
      role: "button",
      label: "Send now",
      ...(onPress ? { focusable: true, onPress } : { disabled: true }),
      h: 26,
      px: 6,
      gap: 4,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      press: "surface-press",
    },
    [
      icon("send", "icon-weak", 13),
      label("Send now", "meta", { color: "text-weak" }),
      ...(first
        ? keymap.keycaps({ modKey: true, key: "enter" }).map((text) => keycap(text, 18))
        : []),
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
    shown.some(({ image: isImage }) => !isImage) ? icon("attach", "icon-weak", 13) : null,
  ];
}

function waitingRow(entry, { first, enabled, actions, pictureOf, shown, held, onMove, onEdit }) {
  const control = (key, title, symbol, onPress) =>
    iconButton({
      key: key + "-" + entry.runId,
      title,
      symbol,
      size: 26,
      iconSize: 13,
      color: "icon-weak",
      onPress: enabled ? onPress : undefined,
    });
  const send = entry.send
    ? sendNow(entry, first, enabled ? () => actions[entry.send](entry.runId) : undefined)
    : null;
  const more = [
    entry.editable ? control("queue-edit", "Edit queued message", "rename", onEdit) : null,
    entry.runId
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
      row({ grow: 1, minW: 0, h: "full", gap: 8, align: "center" }, [
        label(entry.title, "control", {
          color: entry.automatic ? "text-weak" : "text-strong",
          minW: 0,
          truncate: true,
        }),
        entry.automatic ? label("Auto", "meta", { color: "text-weaker", shrink: false }) : null,
        more.length && !held
          ? row(
              {
                pin: { right: 0, top: 0, bottom: 0 },
                pl: 8,
                gap: 2,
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
    ],
  );
}

function editor(threadId, entry, edit, enabled, actions) {
  const field = "queue-edit-input-" + entry.runId;
  const cancel = () => {
    edits.delete(threadId);
  };
  const save = ({ text }) => {
    const next = text.trim();
    edit.text = text;
    if (next === edit.baseText.trim()) cancel();
    else if (actions.edit(entry.runId, next)) edit.sent = next;
  };
  const saveButton = (disabled) =>
    button({
      key: disabled ? "queue-edit-blank" : "queue-edit-save",
      title: "Save",
      compact: true,
      primary: true,
      disabled,
    });
  const submit = () => (enabled ? submitField({ field }, [saveButton(false)]) : saveButton(true));
  return col(
    {
      key: "queue-editor-" + entry.runId,
      w: "full",
      pt: 8,
      pb: 6,
      pl: 10,
      pr: 6,
      gap: 6,
      shrink: false,
      radius: radius.panel,
      fill: "bg-base",
      border: "border-focus",
      borderWidth: 1,
      enter: "none",
      exit: "none",
    },
    [
      edit.staleChanged
        ? label("This queued message changed while you were editing.", "meta", {
            key: "queue-edit-stale",
            color: "status-warning",
            wrap: true,
          })
        : null,
      textField({
        id: field,
        markdown: true,
        transient: true,
        quiet: true,
        keepText: true,
        initial: edit.text,
        autoFocus: true,
        maxLines: 8,
        placeholder: "Edit queued message",
        onChange: ({ text }) => {
          edit.text = text;
          edit.dirty = text !== edit.baseText;
        },
        onSubmit: enabled ? save : undefined,
        onEscape: cancel,
      }),
      row({ w: "full", gap: 4, justify: "end", align: "center", shrink: false }, [
        button({
          key: "queue-edit-cancel",
          title: "Cancel",
          compact: true,
          quiet: true,
          onPress: cancel,
        }),
        fieldAction({ key: "queue-edit-action", field }, [saveButton(true), submit(), submit()]),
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
function render({ threadId, state, sent, running, busy, unavailable, actions }) {
  const { paused, settled, departed } = state;
  const entries = departed ? [] : state.entries;
  reconcile(threadId, entries);
  const edit = edits.get(threadId);
  const staleNotice = staleNotices.get(threadId);
  const error = errors.get(threadId);
  const enabled = !unavailable && !settled;
  const next = entries.find(({ send }) => send);
  const pending = !!sent && !entries.some((entry) => isSent(entry, sent));
  const shown = entries.map(({ runId }) => runId);
  if (drags.get(threadId)?.shown.join() !== shown.join()) drags.delete(threadId);
  const drag = drags.get(threadId);
  const startEdit = ({ runId, text }) => {
    staleNotices.delete(threadId);
    edits.set(threadId, {
      runId,
      baseText: text,
      text,
      dirty: false,
      staleChanged: false,
      sent: null,
      saved: false,
    });
  };
  const list = (pictureOf) => {
    const drawn = entries.map((entry, index) => {
      const slide = slideOf(drag, index);
      return slideRow({ row: entry.runId, ...slide }, [
        entry.runId === edit?.runId
          ? editor(threadId, entry, edit, enabled, actions)
          : waitingRow(entry, {
              first: entry === next,
              enabled,
              actions,
              pictureOf,
              shown,
              held: slide.held,
              onMove: (gesture) => reorder(threadId, entry.runId, shown, entries, actions, gesture),
              onEdit: () => startEdit(entry),
            }),
      ]);
    });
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
          maxH: edit ? editingH : listH,
          pad: 6,
          shrink: false,
        },
        drawn,
      ),
    ]);
  };
  const rows = {
    count: entries.length + (pending ? 1 : 0),
    list,
    sendNext:
      next && enabled && edit?.runId !== next.runId ? () => actions[next.send](next.runId) : null,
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
  for (const [key, notice, copyKey, copyTitle] of [
    ["queue-stale-notice", staleNotice, "queue-copy-draft", "Copy edited text"],
    ["queue-error", error, "queue-copy-error", "Copy queued text"],
  ]) {
    if (!notice) continue;
    const forget = () => (key === "queue-error" ? errors : staleNotices).delete(threadId);
    rows.errors.push({
      key,
      tone: "danger",
      symbol: "failed",
      ...dock.sentence(notice.reason),
      dismiss: forget,
      actions: [
        notice.text
          ? dock.action({
              key: copyKey,
              title: copyTitle,
              copy: { text: notice.text, onCopied: forget },
            })
          : null,
      ],
    });
  }
  return rows;
}

module.exports = { derive, recordResult, clearThread, render };
