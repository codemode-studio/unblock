const { modal } = require("@rune/ui");
const rpc = require("./rpc");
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
  textField,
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

module.exports = function createMemoryModal({ invoke, onRefreshBot }) {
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
  let consolidateStatus = null;
  let consolidateError = null;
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
    consolidateStatus = null;
    consolidateError = null;
    copiedPath = null;
    error = null;
  }

  function loadNote(path) {
    if (!bot || !path) return;
    creating = false;
    selectedPath = path;
    confirmingDelete = false;
    copiedPath = null;
    error = null;
    readKey = invoke("bots.memoryRead", { bot: bot.id, path });
  }

  function startNewNote() {
    creating = true;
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
    consolidateStatus = null;
    consolidateError = null;
    copiedPath = null;
    error = null;
    const first = notes[0] ?? "index.md";
    selectedPath = first;
    if (first === "index.md" && typeof initialIndex === "string") {
      loadedContent = initialIndex;
      editorDraft = initialIndex;
      editorVersion++;
      readKey = null;
    } else {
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

  function hide() {
    if (saveKey || deleteKey) return;
    resetState();
  }

  function handle(key, frame) {
    if (key === readKey) {
      readKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not read note.");
      } else {
        if (Array.isArray(frame.result?.notes)) notes = sortNotes(frame.result.notes);
        if (frame.result?.path === selectedPath) {
          loadedContent = frame.result?.content ?? "";
          editorDraft = loadedContent;
          editorVersion++;
        }
      }
      return true;
    }
    if (key === saveKey) {
      saveKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not save note.");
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
      confirmingDelete = false;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not delete note.");
      } else {
        if (Array.isArray(frame.result?.notes)) notes = sortNotes(frame.result.notes);
        const fallback = notes[0] ?? "index.md";
        loadNote(fallback);
        onRefreshBot?.(bot?.id);
      }
      return true;
    }
    if (key === consolidateKey) {
      consolidateKey = null;
      if (frame.error) {
        consolidateError = rpc.message(frame.error, "Could not consolidate memory.");
        consolidateStatus = null;
      } else {
        const r = frame.result;
        consolidateError = null;
        consolidateStatus = r?.consolidated
          ? "Consolidating " +
            (r.messageCount ?? 0) +
            " message" +
            ((r.messageCount ?? 0) === 1 ? "" : "s") +
            "."
          : r?.reason || "Nothing new to consolidate.";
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
    saveKey = invoke("bots.memoryWrite", {
      bot: bot.id,
      path: targetPath,
      content: editorDraft,
    });
  }

  function deleteCurrent() {
    if (!bot || !selectedPath || selectedPath === "index.md" || saveKey || deleteKey) return;
    error = null;
    deleteKey = invoke("bots.memoryWrite", {
      bot: bot.id,
      path: selectedPath,
      delete: true,
    });
  }

  function render(connected) {
    if (!open || !bot) return null;
    const busy = !connected || !!saveKey || !!deleteKey;
    const isIndex = !creating && selectedPath === "index.md";
    const canDelete = !creating && !!selectedPath && !isIndex;
    const dirty = creating
      ? !!newPathDraft.trim() || !!editorDraft.trim()
      : editorDraft !== loadedContent;
    const canSave = !busy && (creating ? !!normalizePath(newPathDraft) : dirty);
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
        w: 232,
        h: "full",
        shrink: false,
        fill: "bg-base",
      },
      [
        row({ h: 56, px: 14, align: "center", shrink: false }, [
          label("Memory", "control", { grow: 1, color: "text-strong", weight: 500 }),
          iconButton({
            key: "bot-memory-new",
            title: "New note",
            symbol: "plus",
            size: 26,
            disabled: busy,
            onPress: startNewNote,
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
                focusable: true,
                w: "full",
                h: 32,
                px: 10,
                gap: 8,
                align: "center",
                radius: radius.md,
                fill: active ? "surface-2" : undefined,
                hover: active ? undefined : "surface-hover",
                onPress: () => loadNote(path),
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
        box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
        col(
          {
            pad: 12,
            gap: 8,
            shrink: false,
          },
          [
            consolidateError
              ? label(consolidateError, "meta", { color: "status-danger", wrap: true })
              : consolidateStatus
                ? label(consolidateStatus, "meta", { color: "text-weak", wrap: true })
                : null,
            row(
              {
                key: "bot-memory-consolidate",
                role: "button",
                label: "Consolidate memory",
                focusable: !busy && !consolidateKey,
                disabled: busy || !!consolidateKey,
                w: "full",
                h: 30,
                px: 10,
                gap: 6,
                center: true,
                radius: radius.md,
                fill: "surface-2",
                hover: "surface-3",
                shadow: "button",
                onPress: () => {
                  if (!connected || consolidateKey) return;
                  consolidateError = null;
                  consolidateStatus = null;
                  consolidateKey = invoke("bots.consolidate", { bot: bot.id, force: true });
                },
              },
              [
                icon("regenerate", "text-interactive", 13),
                label("Consolidate memory", "meta", { color: "text-strong", weight: 500 }),
              ],
            ),
          ],
        ),
      ],
    );

    const editorHeader = row(
      {
        h: 56,
        px: 24,
        gap: 12,
        align: "center",
        shrink: false,
      },
      [
        creating
          ? col({ grow: 1, minW: 0, gap: 2 }, [
              textField({
                id: "bot-memory-new-path-" + editorVersion,
                initial: newPathDraft,
                transient: true,
                autoFocus: true,
                placeholder: "notes.md",
                maxLines: 1,
                mono: true,
                onChange: ({ text }) => {
                  newPathDraft = text;
                  error = null;
                },
                onEscape: hide,
              }),
              pathLine,
            ])
          : col({ grow: 1, minW: 0, gap: 2 }, [
              label(selectedPath ?? "index.md", "control", {
                mono: true,
                color: "text-strong",
                weight: 500,
                truncate: true,
              }),
              pathLine,
            ]),
        iconButton({
          key: "bot-memory-close",
          title: "Close",
          symbol: "close",
          size: 28,
          onPress: hide,
        }),
      ],
    );

    const editorBody = col({ grow: 1, minH: 0, px: 24, py: 20, gap: 10 }, [
      feedback("bot-memory-error", error, {
        dismiss: () => {
          error = null;
        },
      }),
      box(
        {
          grow: 1,
          minH: 0,
          w: "full",
        },
        [
          textField({
            id: "bot-memory-editor-" + editorVersion,
            initial: editorDraft,
            transient: true,
            autoFocus: !creating,
            placeholder: "Write durable notes, decisions, or preferences for this bot...",
            maxLines: 22,
            onChange: ({ text }) => {
              editorDraft = text;
              error = null;
            },
            onEscape: hide,
          }),
        ],
      ),
    ]);

    const deleteControl = !canDelete
      ? null
      : confirmingDelete
        ? row({ gap: 8, align: "center" }, [
            label("Delete " + selectedPath + "?", "meta", { color: "status-danger" }),
            button({
              key: "bot-memory-delete-cancel",
              title: "Cancel",
              compact: true,
              disabled: busy,
              onPress: () => {
                confirmingDelete = false;
              },
            }),
            button({
              key: "bot-memory-delete-confirm",
              title: "Delete",
              symbol: "delete",
              danger: true,
              compact: true,
              disabled: busy,
              onPress: deleteCurrent,
            }),
          ])
        : row(
            {
              key: "bot-memory-delete",
              role: "button",
              label: "Delete note",
              focusable: !busy,
              disabled: busy,
              h: 28,
              px: 10,
              gap: 6,
              align: "center",
              radius: radius.md,
              fill: "surface-hover",
              hover: "surface-press",
              onPress: () => {
                confirmingDelete = true;
              },
            },
            [
              icon("delete", "status-danger", 13),
              label("Delete", "meta", { color: "status-danger", weight: 500 }),
            ],
          );

    const editorFooter = row(
      {
        h: 56,
        px: 24,
        gap: 10,
        align: "center",
        shrink: false,
      },
      [
        row({ grow: 1, minW: 0, align: "center" }, [deleteControl]),
        !creating
          ? button({
              key: "bot-memory-revert",
              title: "Revert",
              compact: true,
              disabled: busy || !dirty,
              onPress: () => {
                editorDraft = loadedContent;
                editorVersion++;
                error = null;
              },
            })
          : button({
              key: "bot-memory-cancel",
              title: "Cancel",
              compact: true,
              disabled: busy,
              onPress: () => {
                creating = false;
                loadNote(notes[0] ?? "index.md");
              },
            }),
        button({
          key: "bot-memory-save",
          title: "Save",
          primary: true,
          compact: true,
          disabled: !canSave,
          onPress: saveCurrent,
        }),
      ],
    );

    return modal(
      {
        focusReturn: "bot-memory",
        onDismiss: hide,
      },
      [
        row(
          {
            key: "modal-bot-memory",
            role: "dialog",
            label: "Bot memory",
            w: 820,
            h: 580,
            maxW: 820,
            maxH: 580,
            fill: "surface-floating",
            radius: radius.panel,
            shadow: "overlay",
            clip: true,
          },
          [
            rail,
            box({ w: 1, h: "full", fill: "border-weak", shrink: false }),
            col({ grow: 1, minW: 0, h: "full" }, [
              editorHeader,
              box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
              editorBody,
              box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
              editorFooter,
            ]),
          ],
        ),
      ],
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
    hide,
    isOpen: () => open,
    receive: (frame) => handle(frame?.id, frame),
    disconnect,
    render,
  };
};
