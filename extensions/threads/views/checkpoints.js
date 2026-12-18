const { modal } = require("@rune/ui");
const { button, col, dialogActions, icon, iconButton, label, radius, row } = require("./view");

const gone = new Set(["rolled_back", "cancelled", "queued"]);

function createStore() {
  const scopes = new Map();
  const checkpoints = new Map();
  return {
    scopes,
    checkpoints,
    version: 0,
    clear() {
      scopes.clear();
      checkpoints.clear();
      this.version++;
    },
    loadSnapshot(projection) {
      scopes.clear();
      checkpoints.clear();
      for (const scope of projection?.checkpointScopes ?? []) scopes.set(scope.id, scope);
      for (const checkpoint of projection?.checkpoints ?? [])
        checkpoints.set(checkpoint.id, checkpoint);
      this.version++;
    },
    applyEvent(type, payload) {
      if (type === "checkpoint-scope.created") scopes.set(payload.id, payload);
      else if (type === "checkpoint.captured") checkpoints.set(payload.id, payload);
      else return false;
      this.version++;
      return true;
    },
  };
}

function totals(checkpoint) {
  if (checkpoint.filesTotal) return checkpoint.filesTotal;
  let additions = 0;
  let deletions = 0;
  for (const file of checkpoint.files ?? []) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { count: checkpoint.files?.length ?? 0, additions, deletions };
}

function derive({ thread, runs, store }) {
  const hasWorktree = !!thread?.worktreePath;
  const byRunId = new Map();
  const byTurn = new Map();
  const roots = new Set();
  for (const scope of store.scopes.values()) {
    if (scope.kind === "root_run" && scope.repositoryPath == null) roots.add(scope.id);
  }
  for (const checkpoint of store.checkpoints.values()) {
    if (!roots.has(checkpoint.scopeId) || checkpoint.status === "stale") continue;
    if (checkpoint.runId && gone.has(runs?.get(checkpoint.runId)?.status)) continue;
    const turn = checkpoint.appRunOrdinal ?? (checkpoint.ordinalWithinScope === 0 ? 0 : null);
    if (turn === null) continue;
    byTurn.set(turn, checkpoint);
    if (checkpoint.runId && turn > 0) {
      const { count, additions, deletions } = totals(checkpoint);
      byRunId.set(checkpoint.runId, { turn, fileCount: count, additions, deletions });
    }
  }

  const rewindTo = (item) => {
    if (thread?.move?.state === "departed") return null;
    const run = runs?.get(item.runId);
    if (!run || gone.has(run.status) || typeof run.ordinal !== "number") return null;
    let turn = -1;
    for (const candidate of byTurn.keys()) {
      if (candidate < run.ordinal && candidate > turn) turn = candidate;
    }
    if (turn < 0) return null;
    let removedTurns = 0;
    for (const other of runs.values()) {
      if (!gone.has(other.status) && other.ordinal > turn) removedTurns++;
    }
    return {
      turn,
      removedTurns,
      canRestoreFiles: hasWorktree && byTurn.get(turn).status === "ready",
      hasWorktree,
      prompt: item.text ?? "",
      messageItemId: item.id,
    };
  };

  return { byRunId, rewindTo };
}

function turnChanges({ runId, checkpoint, onOpenDiff }) {
  const files =
    checkpoint.fileCount === 1 ? "1 file changed" : checkpoint.fileCount + " files changed";
  return row(
    {
      key: "checkpoint-diff-" + runId,
      role: "button",
      label: "View Turn " + checkpoint.turn + " diff",
      focusable: !!onOpenDiff,
      disabled: !onOpenDiff,
      h: 24,
      px: 6,
      ml: -6,
      gap: 6,
      align: "center",
      radius: radius.md,
      hover: onOpenDiff ? "surface-hover" : undefined,
      onPress: onOpenDiff ? () => onOpenDiff(checkpoint.turn) : undefined,
    },
    [
      icon("diff", "icon-base", 13),
      label(files, "meta", { color: "text-weak", weight: 500 }),
      checkpoint.additions > 0
        ? label("+" + checkpoint.additions, "reference", { color: "status-success", tabular: true })
        : null,
      checkpoint.deletions > 0
        ? label("−" + checkpoint.deletions, "reference", { color: "status-danger", tabular: true })
        : null,
    ],
  );
}

function dialogMessage(dialog) {
  const turns = dialog.removedTurns === 1 ? "1 turn" : dialog.removedTurns + " turns";
  const files = dialog.canRestoreFiles
    ? " Revert files too also undoes every file change made since."
    : dialog.hasWorktree
      ? " Files stay as they are because this point has no file snapshot."
      : " Files stay as they are because this thread works in its project folder.";
  return (
    "Rewinds the conversation to before this message, removing " +
    turns +
    ". Your prompt returns to the composer." +
    files
  );
}

function confirmRewind({ dialog, onCancel, onConfirm }) {
  if (!dialog) return null;
  const busy = !!dialog.pending;
  return modal(
    {
      key: "rollback-confirm-modal",
      focusReturn: dialog.focusReturn,
      onDismiss: busy ? undefined : onCancel,
    },
    [
      col(
        {
          key: "rollback-confirm",
          role: "dialog",
          label: "Edit from here?",
          w: 420,
          pad: 20,
          gap: 12,
          fill: "surface-floating",
          radius: radius.panel,
          shadow: "overlay",
        },
        [
          label("Edit from here?", "card", { wrap: true }),
          label(dialogMessage(dialog), "control", { wrap: true, color: "text-weak" }),
          dialog.error
            ? label(dialog.error, "meta", {
                key: "rollback-error",
                wrap: true,
                color: "status-danger",
              })
            : null,
          dialogActions([
            button({
              key: "rollback-cancel",
              title: "Cancel",
              compact: true,
              disabled: busy,
              onPress: onCancel,
            }),
            button({
              key: "rollback-files",
              title: "Revert files too",
              compact: true,
              danger: true,
              disabled: busy || !dialog.canRestoreFiles,
              onPress: () => onConfirm(true),
            }),
            button({
              key: "rollback-keep-files",
              title: "Revert and keep changes",
              compact: true,
              disabled: busy,
              onPress: () => onConfirm(false),
            }),
          ]),
        ],
      ),
    ],
  );
}

function noticeText(notice) {
  if (notice.restoredBefore) return "Put back the files from before the rewind.";
  const point = notice.turn === 0 ? "the start" : "Turn " + notice.turn;
  return notice.restoreFiles
    ? "Rewound to " + point + ". Files restored."
    : "Rewound to " + point + ". Files kept as they were.";
}

function rewindNotice({ notice, maxW, pending, onUndoFiles, onDismiss }) {
  if (!notice) return null;
  const canUndo = notice.restoreFiles && !notice.restoredBefore && !!notice.beforeRollback;
  return row(
    {
      key: "rollback-notice",
      role: "status",
      w: "full",
      maxW,
      px: 12,
      py: 6,
      gap: 8,
      align: "center",
      fill: "surface-1",
      border: "border-base",
      borderWidth: 0.5,
      radius: radius.xl,
      shrink: false,
    },
    [
      icon("revert", "icon-base", 13),
      label(noticeText(notice), "meta", {
        key: "rollback-notice-text",
        color: "text-strong",
        grow: 1,
        minW: 0,
        wrap: true,
      }),
      canUndo
        ? button({
            key: "rollback-undo-files",
            title: "Undo file revert",
            compact: true,
            disabled: !!pending,
            onPress: onUndoFiles,
          })
        : null,
      iconButton({
        key: "rollback-notice-dismiss",
        title: "Dismiss",
        symbol: "close",
        size: 22,
        iconSize: 12,
        color: "icon-weak",
        onPress: onDismiss,
      }),
    ],
  );
}

module.exports = { createStore, derive, turnChanges, confirmRewind, rewindNotice };
