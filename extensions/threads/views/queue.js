const {
  box,
  button,
  col,
  copyText,
  feedback,
  icon,
  iconButton,
  label,
  radius,
  row,
  submitField,
  textField,
} = require("./view");

const VISIBLE_ROWS = 3;
const LANES = ["completion", "notification", "message"];
const edits = new Map();
const staleNotices = new Map();
const errors = new Map();
const expanded = new Set();

function firstLine(content) {
  return content.split("\n")[0];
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

function orderedQueuedRuns(runs, messages, items) {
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
  const byRun = new Map();
  for (const run of queued) {
    const message = messages.get(run.userMessageId) ?? findTurnUserMessage(items, run);
    byRun.set(run.id, { run, message, lane: queueLane(message) });
  }
  const lanes = LANES.map((lane) => ({
    entries: queued.filter((run) => byRun.get(run.id).lane === lane),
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
  runs,
  messages,
  items,
  running,
  steering,
  selectedThread,
  departed,
  hasPendingRequest,
}) {
  const ordered = orderedQueuedRuns(runs, messages, items);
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
  const reorderable = ordered.filter(({ lane }) => lane === "message");
  const entries = ordered.map(({ run, message, lane }) => {
    const automatic = lane !== "message";
    const guest = message?.context?.guest !== undefined;
    const text = message?.context?.guest?.text ?? message?.text ?? "Queued message";
    const startsOwnTurn = run.freshContext === true || run.outputSchema !== undefined;
    const reorderIndex = automatic ? -1 : reorderable.findIndex((entry) => entry.run.id === run.id);
    const moveUpBeforeRunId = reorderIndex > 0 ? reorderable[reorderIndex - 1].run.id : undefined;
    const moveDownBeforeRunId =
      reorderIndex >= 0 && reorderIndex < reorderable.length - 1
        ? (reorderable[reorderIndex + 2]?.run.id ?? null)
        : undefined;
    return {
      runId: run.id,
      run,
      text,
      automatic,
      editable: !automatic && !guest,
      canSteer: canSteerAny && !automatic && !startsOwnTurn,
      canStart: canStartAny && !automatic,
      canMove: !automatic && reorderable.length > 1,
      moveUpBeforeRunId,
      moveDownBeforeRunId,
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
    if (edit.dirty && edit.text.trim() && !edit.saving) {
      staleNotices.set(threadId, {
        reason: "This queued message is no longer waiting.",
        text: edit.text,
      });
    }
    return;
  }
  if (current.text !== edit.baseText) {
    if (!edit.dirty) {
      edit.baseText = current.text;
      edit.text = current.text;
    } else {
      edit.staleChanged = true;
    }
  }
}

function recordResult(threadId, id, error, text) {
  const edit = edits.get(threadId);
  if (!error) {
    errors.delete(threadId);
    if (id === "threads.editQueued") edits.delete(threadId);
    return;
  }
  if (edit && id === "threads.editQueued") {
    edit.saving = false;
    edit.attempt = (edit.attempt ?? 0) + 1;
  }
  errors.set(threadId, { reason: error, text });
}

function clearThread(threadId) {
  edits.delete(threadId);
  staleNotices.delete(threadId);
  errors.delete(threadId);
  expanded.delete(threadId);
}

function copyButton(key, title, text, onCopied) {
  return copyText({ text, onCopied }, [
    iconButton({ key, symbol: "copy", title, size: 22, onPress: () => {} }),
  ]);
}

function render({ threadId, state, running, busy, unavailable, column, actions }) {
  const { entries, paused, settled, departed } = state;
  reconcile(threadId, entries);
  const edit = edits.get(threadId);
  const staleNotice = staleNotices.get(threadId);
  const error = errors.get(threadId);
  if (!entries.length && !staleNotice && !error) return null;
  const canMutate = !busy && !unavailable && !settled && !departed;
  const canResume = canMutate && !running && paused;
  const isExpanded = expanded.has(threadId);
  const visible = isExpanded ? entries : entries.slice(0, VISIBLE_ROWS);
  if (edit && !visible.some((entry) => entry.runId === edit.runId)) {
    const editedEntry = entries.find((entry) => entry.runId === edit.runId);
    if (editedEntry) visible.push(editedEntry);
  }
  const hiddenCount = entries.length - VISIBLE_ROWS;
  const rows = [];
  if (entries.length) {
    rows.push(
      row({ key: "queue-header", w: "full", align: "center", gap: 6, px: 4 }, [
        icon(paused ? "attention" : "queue", paused ? "status-warning" : "text-weak", 13),
        label(entries.length + " queued", "meta", { color: "text-weak", weight: 500 }),
        paused
          ? label("Queue paused", "meta", {
              key: "queue-paused",
              color: "status-warning",
              weight: 500,
            })
          : null,
        box({ grow: 1 }),
        hiddenCount > 0
          ? button({
              key: "queue-expand",
              compact: true,
              quiet: true,
              title: isExpanded ? "Show fewer" : "Show " + hiddenCount + " more",
              onPress: () => {
                if (isExpanded) expanded.delete(threadId);
                else expanded.add(threadId);
              },
            })
          : null,
        paused
          ? button({
              key: "queue-resume",
              compact: true,
              primary: true,
              title: "Resume",
              disabled: !canResume,
              onPress: canResume ? () => actions.resume() : undefined,
            })
          : null,
      ]),
    );
    for (const entry of visible) {
      if (edit?.runId === entry.runId) {
        const fieldId = edit.attempt
          ? "queue-edit-input-" + entry.runId + "-" + edit.attempt
          : "queue-edit-input-" + entry.runId;
        const canSave = canMutate && edit.text.trim().length > 0;
        const cancelEdit = () => {
          edits.delete(threadId);
        };
        const commit = (text) => {
          const next = (text ?? edit.text).trim();
          if (!next || !canMutate) return;
          edit.text = text ?? edit.text;
          edit.saving = true;
          actions.edit(entry.runId, next);
        };
        const saveButton = button({
          key: "queue-edit-save",
          compact: true,
          primary: true,
          title: "Save",
          disabled: !canSave,
          onPress: canSave ? () => commit(edit.text) : undefined,
        });
        rows.push(
          col(
            {
              key: "queue-editor-" + entry.runId,
              w: "full",
              gap: 6,
              py: 8,
              px: 10,
              fill: "bg-base",
              radius: radius.lg,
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
                id: fieldId,
                markdown: true,
                transient: true,
                initial: edit.text,
                autoFocus: true,
                maxLines: 4,
                placeholder: "Edit queued message",
                onChange: ({ text }) => {
                  edit.text = text;
                  edit.dirty = text !== edit.baseText;
                },
                onSubmit: canSave ? ({ text }) => commit(text) : undefined,
                onEscape: cancelEdit,
              }),
              row({ w: "full", justify: "end", gap: 4 }, [
                button({
                  key: "queue-edit-cancel",
                  compact: true,
                  quiet: true,
                  title: "Cancel",
                  onPress: cancelEdit,
                }),
                canSave ? submitField({ field: fieldId }, [saveButton]) : saveButton,
              ]),
            ],
          ),
        );
      } else {
        rows.push(
          row(
            {
              key: "queue-item-" + entry.runId,
              w: "full",
              minH: 28,
              px: 6,
              py: 4,
              gap: 6,
              align: "center",
              radius: radius.lg,
              hover: "surface-hover",
            },
            [
              label(firstLine(entry.text), "control", {
                grow: 1,
                minW: 0,
                truncate: true,
                color: entry.automatic ? "text-weaker" : "text-strong",
              }),
              entry.automatic
                ? label("Auto", "meta", { color: "text-weaker", shrink: false })
                : null,
              entry.canSteer
                ? iconButton({
                    key: "queue-steer-" + entry.runId,
                    title: "Steer now",
                    symbol: "steer",
                    size: 22,
                    onPress: canMutate ? () => actions.steer(entry.runId) : undefined,
                  })
                : null,
              entry.canStart
                ? iconButton({
                    key: "queue-start-" + entry.runId,
                    title: "Send now",
                    symbol: "play",
                    size: 22,
                    onPress: canMutate ? () => actions.start(entry.runId) : undefined,
                  })
                : null,
              entry.editable
                ? iconButton({
                    key: "queue-edit-" + entry.runId,
                    title: "Edit queued message",
                    symbol: "rename",
                    size: 22,
                    onPress: canMutate
                      ? () => {
                          staleNotices.delete(threadId);
                          edits.set(threadId, {
                            runId: entry.runId,
                            baseText: entry.text,
                            text: entry.text,
                            dirty: false,
                            staleChanged: false,
                            saving: false,
                          });
                        }
                      : undefined,
                  })
                : null,
              entry.canMove
                ? iconButton({
                    key: "queue-move-up-" + entry.runId,
                    title: "Move up",
                    symbol: "down",
                    rotate: 180,
                    size: 22,
                    onPress:
                      canMutate && entry.moveUpBeforeRunId !== undefined
                        ? () => actions.move(entry.runId, entry.moveUpBeforeRunId)
                        : undefined,
                  })
                : null,
              entry.canMove
                ? iconButton({
                    key: "queue-move-down-" + entry.runId,
                    title: "Move down",
                    symbol: "down",
                    size: 22,
                    onPress:
                      canMutate && entry.moveDownBeforeRunId !== undefined
                        ? () => actions.move(entry.runId, entry.moveDownBeforeRunId)
                        : undefined,
                  })
                : null,
              iconButton({
                key: "queue-cancel-" + entry.runId,
                title: "Remove from queue",
                symbol: "close",
                size: 22,
                onPress: canMutate ? () => actions.cancel(entry.runId) : undefined,
              }),
            ],
          ),
        );
      }
    }
  }
  if (staleNotice) {
    rows.push(
      feedback("queue-stale-notice", staleNotice.reason, {
        dismiss: () => staleNotices.delete(threadId),
        action: staleNotice.text
          ? copyButton("queue-copy-draft", "Copy edited text", staleNotice.text, () => {
              staleNotices.delete(threadId);
            })
          : null,
      }),
    );
  }
  if (error) {
    rows.push(
      feedback("queue-error", error.reason, {
        dismiss: () => errors.delete(threadId),
        action: error.text
          ? copyButton("queue-copy-error", "Copy queued text", error.text, () => {
              errors.delete(threadId);
            })
          : null,
      }),
    );
  }
  return col(
    {
      key: "queue-tray",
      w: "full",
      maxW: column,
      fill: "surface-1",
      radius: radius.panel,
      border: "border-base",
      borderWidth: 0.5,
      py: 8,
      px: 10,
      gap: 4,
      mb: 8,
      enter: "none",
      exit: "none",
    },
    rows,
  );
}

module.exports = { derive, reconcile, recordResult, clearThread, render };
