const { windowOverlay } = require("@rune/ui");
const rpc = require("./rpc");
const {
  button,
  col,
  confirmDialog,
  copyText,
  dialog,
  divider,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  radius,
  recoveryToasts,
  row,
  input,
  textarea,
} = require("./view");

function tailPath(fullPath, maxChars = 52) {
  if (!fullPath || fullPath.length <= maxChars) return fullPath || "";
  const tail = fullPath.slice(-(maxChars - 1));
  const slash = tail.indexOf("/");
  return "…" + (slash > 0 && slash < 12 ? tail.slice(slash) : tail);
}

function sortNotes(notes) {
  const list = Array.from(new Set(notes ?? []));
  const rest = list.filter((p) => p !== "index.md").toSorted((a, b) => a.localeCompare(b));
  return list.includes("index.md") ? ["index.md", ...rest] : rest;
}

function normalizePath(raw) {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  return trimmed.endsWith(".md") ? trimmed : trimmed + ".md";
}

module.exports = function createMemoryModal({ callBot, onRefreshBot }) {
  let open = false;
  let bot = null;
  let notes = [];
  let selectedPath = null;
  let creating = false;
  let newPathDraft = "";
  let loadedContent = "";
  let editorDraft = "";
  let editorVersion = 0;
  let readKey = null;
  let saveKey = null;
  let deleteKey = null;
  let confirmingDelete = false;
  let consolidateKey = null;
  let notice = null;
  let copiedPath = null;
  let error = null;

  function resetState() {
    open = false;
    bot = null;
    notes = [];
    selectedPath = null;
    creating = false;
    newPathDraft = "";
    loadedContent = "";
    editorDraft = "";
    editorVersion++;
    readKey = null;
    saveKey = null;
    deleteKey = null;
    confirmingDelete = false;
    consolidateKey = null;
    notice = null;
    copiedPath = null;
    error = null;
  }

  function loadNote(path) {
    if (!bot || !path) return;
    confirmingDelete = false;
    copiedPath = null;
    error = null;
    readKey = callBot(bot, "bots.memoryRead", { path });
  }

  function startNewNote() {
    creating = true;
    readKey = null;
    selectedPath = null;
    newPathDraft = "";
    loadedContent = "";
    editorDraft = "";
    editorVersion++;
    confirmingDelete = false;
    error = null;
  }

  function show(targetBot, initialNotes, initialIndex) {
    bot = targetBot;
    notes = sortNotes(initialNotes?.length ? initialNotes : ["index.md"]);
    open = true;
    creating = false;
    newPathDraft = "";
    confirmingDelete = false;
    notice = null;
    copiedPath = null;
    error = null;
    const first = notes[0] ?? "index.md";
    if (first === "index.md" && typeof initialIndex === "string") {
      selectedPath = first;
      loadedContent = initialIndex;
      editorDraft = initialIndex;
      editorVersion++;
      readKey = null;
    } else {
      selectedPath = null;
      loadedContent = "";
      editorDraft = "";
      editorVersion++;
      loadNote(first);
    }
  }

  function syncBot(nextBot, nextNotes) {
    if (!open || !bot || !nextBot || nextBot.id !== bot.id) return;
    bot = nextBot;
    if (Array.isArray(nextNotes)) {
      notes = sortNotes(nextNotes);
    }
  }

  /** Keeps the open note of the bot `from`, which is now `next`. */
  function moved(from, next) {
    if (bot?.id === from) bot = next;
  }

  function hide() {
    if (saveKey || deleteKey) return;
    resetState();
  }

  function handle(key, frame) {
    if (key === readKey) {
      readKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not read note.");
      } else {
        if (Array.isArray(frame.result?.notes)) notes = sortNotes(frame.result.notes);
        creating = false;
        selectedPath = frame.result.path;
        loadedContent = frame.result.content ?? "";
        editorDraft = loadedContent;
        editorVersion++;
      }
      return true;
    }
    if (key === saveKey) {
      saveKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not save note.");
      } else {
        const savedPath =
          frame.result?.path ?? (creating ? normalizePath(newPathDraft) : selectedPath);
        if (Array.isArray(frame.result?.notes)) notes = sortNotes(frame.result.notes);
        creating = false;
        selectedPath = savedPath;
        loadedContent = editorDraft;
        error = null;
        onRefreshBot?.(bot?.id);
      }
      return true;
    }
    if (key === deleteKey) {
      deleteKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not delete note.");
      } else {
        if (Array.isArray(frame.result?.notes)) notes = sortNotes(frame.result.notes);
        selectedPath = null;
        editorDraft = loadedContent = "";
        editorVersion++;
        loadNote(notes[0] ?? "index.md");
        onRefreshBot?.(bot?.id);
      }
      return true;
    }
    if (key === consolidateKey) {
      consolidateKey = null;
      if (frame.error) {
        notice = rpc.reason(frame.error, "Could not consolidate memory.");
      } else {
        const { consolidated, messageCount = 0, reason } = frame.result ?? {};
        notice = consolidated
          ? `Review started for ${messageCount} message${messageCount === 1 ? "" : "s"}.`
          : reason || "Nothing new to consolidate.";
        onRefreshBot?.(bot?.id);
      }
      return true;
    }
    return false;
  }

  function saveCurrent() {
    if (!bot || saveKey || deleteKey) return;
    const targetPath = creating ? normalizePath(newPathDraft) : selectedPath;
    if (!targetPath) {
      error = "Enter a file name like notes.md.";
      return;
    }
    error = null;
    saveKey = callBot(bot, "bots.memoryWrite", {
      path: targetPath,
      content: editorDraft,
    });
  }

  function deleteCurrent() {
    if (!bot || !selectedPath || selectedPath === "index.md" || saveKey || deleteKey) return;
    error = null;
    deleteKey = callBot(bot, "bots.memoryWrite", {
      path: selectedPath,
      delete: true,
    });
  }

  function render(connected, chrome) {
    if (!open || !bot) return null;
    const pending = !!saveKey || !!deleteKey;
    const busy = !connected || pending;
    const width = Math.min(820, chrome.width - 40);
    const isIndex = !creating && selectedPath === "index.md";
    const canDelete = !creating && !!selectedPath && !isIndex;
    const dirty = creating
      ? !!newPathDraft.trim() || !!editorDraft.trim()
      : editorDraft !== loadedContent;
    const canSave =
      !busy && !readKey && (creating ? !!normalizePath(newPathDraft) : !!selectedPath && dirty);
    const displayPath = creating
      ? normalizePath(newPathDraft) || "notes.md"
      : selectedPath || "index.md";
    const fullPath = bot.memoryPath ? bot.memoryPath + "/" + displayPath : displayPath;
    const shownPath = tailPath(fullPath, 52);
    const copied = copiedPath === fullPath;

    const pathLine = row({ w: "full", align: "center", gap: 4, minW: 0 }, [
      label(shownPath, "meta", { mono: true, color: "text-weaker", truncate: true, minW: 0 }),
      copyText(
        {
          text: fullPath,
          onCopied: () => {
            copiedPath = fullPath;
          },
        },
        [
          iconButton({
            key: "bot-memory-copy-path",
            title: copied ? "Copied path" : "Copy path",
            symbol: copied ? "check" : "copy",
            size: 20,
            iconSize: 11,
            color: copied ? "status-success" : "icon-weak",
          }),
        ],
      ),
    ]);

    const rail = col(
      {
        w: Math.min(232, Math.floor(width / 3)),
        h: "full",
        shrink: false,
        fill: "bg-base",
      },
      [
        row({ h: 52, pl: 20, pr: 14, align: "center", shrink: false }, [
          label("Memory", "card", { grow: 1, minW: 0, truncate: true }),
          iconButton({
            key: "bot-memory-new",
            title: "New note",
            symbol: "plus",
            size: 28,
            onPress: busy ? undefined : startNewNote,
          }),
        ]),
        col(
          { grow: 1, minH: 0, scrollY: true, px: 8, pb: 8, gap: 2 },
          notes.map((path, index) => {
            const active = !creating && selectedPath === path;
            const indexFile = path === "index.md";
            return row(
              {
                key: "bot-memory-note-" + index,
                role: "button",
                label: path,
                focusable: !busy,
                w: "full",
                h: 32,
                px: 10,
                gap: 8,
                align: "center",
                radius: radius.lg,
                fill: active ? "surface-2" : undefined,
                hover: active ? undefined : "surface-hover",
                onPress: busy ? undefined : () => loadNote(path),
              },
              [
                icon(indexFile ? "preset" : "file", active ? "text-strong" : "text-weaker", 13),
                label(path, "control", {
                  grow: 1,
                  minW: 0,
                  truncate: true,
                  color: active ? "text-strong" : "text-weak",
                  weight: active ? 500 : 400,
                }),
                indexFile ? label("Index", "meta", { color: "text-weaker", shrink: false }) : null,
              ],
            );
          }),
        ),
        divider(),
        col({ h: 52, px: 12, justify: "center", shrink: false }, [
          button({
            key: "bot-memory-consolidate",
            title: width < 620 ? "Consolidate" : "Consolidate memory",
            compact: true,
            disabled: busy || !!consolidateKey,
            onPress: () => {
              if (!connected || consolidateKey) return;
              notice = null;
              consolidateKey = callBot(bot, "bots.consolidate", { force: true });
            },
          }),
        ]),
      ],
    );

    const editorBody = col({ grow: 1, minH: 0, px: 20, pt: 16, pb: 18, gap: 10 }, [
      creating
        ? input({
            id: "bot-memory-new-path-" + editorVersion,
            name: "File name",
            initial: newPathDraft,
            transient: true,
            autoFocus: true,
            placeholder: "notes.md",
            mono: true,
            onChange: ({ text }) => {
              newPathDraft = text;
              error = null;
            },
            onEscape: hide,
          })
        : null,
      pathLine,
      feedback("bot-memory-error", confirmingDelete ? null : error, {
        dismiss: () => {
          error = null;
        },
      }),
      textarea({
        id: "bot-memory-editor-" + editorVersion,
        initial: editorDraft,
        transient: true,
        autoFocus: !creating,
        placeholder: "Write durable notes, decisions, or preferences for this bot...",
        maxLines: 22,
        grow: 1,
        minH: 0,
        shrink: true,
        plain: true,
        onChange: ({ text }) => {
          editorDraft = text;
          error = null;
        },
        onEscape: hide,
      }),
    ]);

    const deleteControl = !canDelete
      ? null
      : iconTextButton({
          key: "bot-memory-delete",
          title: "Delete",
          symbol: "delete",
          danger: true,
          compact: true,
          disabled: busy || !!readKey,
          onPress: () => {
            error = null;
            confirmingDelete = true;
          },
        });

    const deleteConfirmModal =
      canDelete && confirmingDelete
        ? confirmDialog({
            key: "bot-memory-delete-dialog",
            title: "Delete “" + selectedPath + "”?",
            message: error ?? "This permanently deletes this note from the bot’s memory.",
            cancelKey: "bot-memory-delete-cancel",
            confirmKey: "bot-memory-delete-confirm",
            confirmTitle: "Delete",
            confirmSymbol: "delete",
            disabled: pending,
            confirmDisabled: !connected,
            focusReturn: "bot-memory-delete",
            onCancel: () => {
              confirmingDelete = false;
              error = null;
            },
            onConfirm: deleteCurrent,
          })
        : null;

    function cancelEdit() {
      if (creating) loadNote(notes[0] ?? "index.md");
      else {
        editorDraft = loadedContent;
        editorVersion++;
        error = null;
      }
    }

    const toast = recoveryToasts(
      [
        {
          key: "bot-memory-toast",
          message: notice,
          dismiss: () => {
            notice = null;
          },
        },
      ],
      { key: "bot-memory-toasts" },
    );
    return dialog(
      {
        key: "modal-bot-memory",
        title: creating ? "New note" : displayPath,
        width,
        height: Math.min(580, chrome.height - 40),
        focusReturn: "bot-memory",
        onDismiss: hide,
        pending,
        rail,
        headerDivider: true,
        closeKey: "bot-memory-close",
        flush: true,
        footerLeft: deleteControl,
        cancelKey: creating ? "bot-memory-cancel" : "bot-memory-revert",
        cancelTitle: creating ? "Cancel" : "Revert changes",
        cancelDisabled: !!readKey || (!creating && !dirty),
        onCancel: cancelEdit,
        submit: {
          key: "bot-memory-save",
          title: creating ? "Create note" : "Save",
          disabled: !canSave,
          onPress: saveCurrent,
        },
        overlay: [deleteConfirmModal, toast ? windowOverlay({}, [toast]) : null],
      },
      [editorBody],
    );
  }

  function disconnect() {
    readKey = null;
    saveKey = null;
    deleteKey = null;
    consolidateKey = null;
  }

  return {
    show,
    syncBot,
    moved,
    hide,
    isOpen: () => open,
    receive: (frame) => handle(frame?.id, frame),
    disconnect,
    render,
  };
};
