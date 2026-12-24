const {
  box,
  button,
  dialog: modalDialog,
  fieldError,
  icon,
  label,
  radius,
  row,
  tooltip,
} = require("./view");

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
  let latest = null;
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
      const summary = { runId: checkpoint.runId, turn, fileCount: count, additions, deletions };
      byRunId.set(checkpoint.runId, summary);
      if (count > 0 && (!latest || turn > latest.turn)) latest = summary;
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
      const shown = !gone.has(other.status) || (other.status === "cancelled" && other.startedAt);
      if (shown && other.ordinal > turn) removedTurns++;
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

  return { byRunId, latest, rewindTo };
}

function turnChanges({ checkpoint, onOpenDiff }) {
  if (!checkpoint || !(checkpoint.fileCount > 0)) return null;
  const files =
    checkpoint.fileCount === 1 ? "1 file changed" : checkpoint.fileCount + " files changed";
  const hasStats = checkpoint.additions > 0 || checkpoint.deletions > 0;
  return tooltip(
    {
      text: files + " · View Turn " + checkpoint.turn + " diff",
      side: "bottom",
    },
    [
      row(
        {
          key: "header-diff",
          role: "button",
          label: "View Turn " + checkpoint.turn + " diff",
          focusable: !!onOpenDiff,
          disabled: !onOpenDiff,
          h: 28,
          px: 6,
          gap: 6,
          align: "center",
          shrink: false,
          radius: radius.lg,
          hover: onOpenDiff ? "surface-hover" : undefined,
          press: onOpenDiff ? "surface-press" : undefined,
          pressScale: onOpenDiff ? 0.98 : undefined,
          enter: "none",
          exit: "none",
          onPress: onOpenDiff ? () => onOpenDiff(checkpoint.turn) : undefined,
        },
        [
          row({ gap: 5, align: "center", shrink: false }, [
            icon("diff", "icon-base", 14),
            label(String(checkpoint.fileCount), "reference", {
              color: "text-weak",
              tabular: true,
            }),
          ]),
          hasStats ? box({ w: 1, h: 12, fill: "border-base", shrink: false }) : null,
          hasStats
            ? row({ gap: 5, align: "center", shrink: false }, [
                checkpoint.additions > 0
                  ? label("+" + checkpoint.additions, "reference", {
                      color: "status-success",
                      tabular: true,
                    })
                  : null,
                checkpoint.deletions > 0
                  ? label("−" + checkpoint.deletions, "reference", {
                      color: "status-danger",
                      tabular: true,
                    })
                  : null,
              ])
            : null,
        ],
      ),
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

function confirmRewind({ dialog: state, onCancel, onConfirm }) {
  if (!state) return null;
  const busy = !!state.pending;
  return modalDialog(
    {
      modalKey: "rollback-confirm-modal",
      key: "rollback-confirm",
      title: "Edit from here?",
      subtitle: dialogMessage(state),
      width: 420,
      hideClose: true,
      focusReturn: state.focusReturn,
      onDismiss: busy ? undefined : onCancel,
      footer: [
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
          disabled: busy || !state.canRestoreFiles,
          onPress: () => onConfirm(true),
        }),
        button({
          key: "rollback-keep-files",
          title: "Revert and keep changes",
          compact: true,
          disabled: busy,
          onPress: () => onConfirm(false),
        }),
      ],
    },
    state.error
      ? [fieldError("rollback-error-row", state.error, { textKey: "rollback-error" })]
      : [],
  );
}

function noticeText(notice) {
  if (notice.restoredBefore) return "Put back the files from before the rewind.";
  const point = notice.turn === 0 ? "the start" : "Turn " + notice.turn;
  return notice.restoreFiles
    ? "Rewound to " + point + ". Files restored."
    : "Rewound to " + point + ". Files kept as they were.";
}

module.exports = { createStore, derive, turnChanges, confirmRewind, noticeText };
