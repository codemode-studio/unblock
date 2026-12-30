const { col, iconButton, label, submitField, textField } = require("./view");
const citations = require("./citations");
const references = require("./references");
const dock = require("./dock");

const VISIBLE_ROWS = 2;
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
    const text = message?.context?.guest?.text ?? message?.text ?? "";
    const files = message?.attachments?.map(({ name }) => name).join(", ");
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
      title: firstLine(references.plain(citations.preview(text))) || files || "Queued message",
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

function render({ threadId, state, running, busy, unavailable, actions }) {
  const { entries, paused, settled, departed } = state;
  reconcile(threadId, entries);
  const edit = edits.get(threadId);
  const staleNotice = staleNotices.get(threadId);
  const error = errors.get(threadId);
  const rows = { count: entries.length, queue: null, editing: null, paused: null, errors: [] };
  const canMutate = !busy && !unavailable && !settled && !departed;
  const editedIndex = edit ? entries.findIndex((entry) => entry.runId === edit.runId) : -1;
  const listed = entries.filter((_, index) => index !== editedIndex);
  if (entries.length) {
    const isExpanded = expanded.has(threadId);
    const visible = isExpanded ? listed : listed.slice(0, VISIBLE_ROWS);
    const hiddenCount = listed.length - VISIBLE_ROWS;
    rows.queue = {
      key: "queue-tray",
      symbol: "queue",
      message: entries.length + " queued",
      children: [
        ...visible.map((entry) =>
          dock.queued({
            key: "queue-item-" + entry.runId,
            text: entry.title,
            muted: entry.automatic,
            tag: entry.automatic ? "Auto" : null,
            actions: [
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
                    symbol: "up",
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
          }),
        ),
        hiddenCount > 0
          ? dock.more({
              key: "queue-expand",
              title: isExpanded ? "Show fewer" : "Show " + hiddenCount + " more",
              onPress: () => {
                if (isExpanded) expanded.delete(threadId);
                else expanded.add(threadId);
              },
            })
          : null,
      ],
    };
  }
  if (edit && editedIndex >= 0) {
    const entry = entries[editedIndex];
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
    const saveButton = dock.action({
      key: "queue-edit-save",
      title: "Save",
      raised: true,
      disabled: !canSave,
      onPress: canSave ? () => commit(edit.text) : undefined,
    });
    rows.editing = {
      key: "queue-editor-" + entry.runId,
      open: true,
      symbol: "rename",
      message: "Editing queued message " + (editedIndex + 1) + " of " + entries.length,
      actions: [
        dock.action({ key: "queue-edit-cancel", title: "Cancel", onPress: cancelEdit }),
        canSave ? submitField({ field: fieldId }, [saveButton]) : saveButton,
      ],
      children: [
        col({ w: "full", gap: 6, px: 8, pb: 4 }, [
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
        ]),
      ],
    };
  }
  if (paused) {
    const canResume = canMutate && !running;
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

module.exports = { derive, reconcile, recordResult, clearThread, render };
