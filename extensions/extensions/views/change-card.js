const {
  button,
  col,
  confirmDialog,
  divider,
  feedback,
  icon,
  iconButton,
  label,
  radius,
  row,
} = require("./view");
const rpc = require("./rpc");

const errors = {
  keep: "Couldn’t keep the change.",
  undo: "Couldn’t undo the change.",
};

function badge(status) {
  if (!status) return ["Removed", "text-weaker"];
  if (status.state === "disabled") return ["Off", "text-weaker"];
  if (status.state === "failed" || status.error) return ["Failed", "status-danger"];
  return ["Live", "status-success"];
}

/**
 * The changes to extensions that threads' agents recorded, each drawn as a card
 * the user can keep or undo. `changed` gets the list when it or a card changes,
 * and `open` shows a change's code.
 */
module.exports = function createChangeCards({ subscribe, watch, invoke, changed, open }) {
  let stream = null;
  let extensions = null;
  const changes = new Map();
  const statuses = new Map();
  const pending = new Map();
  const failures = new Map();
  let confirming = null;

  function follow() {
    stream ??= subscribe("extensions.changes", { byThreads: true });
  }

  function disconnect() {
    stream = extensions = null;
    changes.clear();
    statuses.clear();
    pending.clear();
    failures.clear();
    confirming = null;
  }

  function list() {
    return [...changes.values()].toSorted((a, b) => a.at.localeCompare(b.at));
  }

  function receive(frame) {
    if (frame.id === stream) {
      if (!frame.chunk) {
        stream = null;
        return true;
      }
      const before = changes.size;
      let touched = false;
      for (const { item } of frame.result) {
        if (item._tag === "Snapshot") {
          changes.clear();
          for (const change of item.documents) changes.set(change.id, change);
          touched = before > 0 || changes.size > 0;
        } else if (item._tag === "Put") {
          changes.set(item.document.id, item.document);
          touched = true;
        } else if (item._tag === "Deleted" && changes.delete(item.key)) touched = true;
      }
      if (changes.size && !extensions) extensions = watch();
      if (confirming && (!changes.has(confirming) || changes.get(confirming).reviewed))
        confirming = null;
      if (touched) changed(list());
      return true;
    }
    if (extensions && frame.id === extensions) {
      if (!frame.chunk) {
        extensions = null;
        return true;
      }
      for (const event of frame.result) {
        if (event._tag === "Snapshot") {
          statuses.clear();
          for (const status of event.extensions) statuses.set(status.id, status);
        } else if (event._tag === "Updated") statuses.set(event.status.id, event.status);
        else if (event._tag === "Removed") statuses.delete(event.id);
      }
      if (changes.size) changed(list());
      return true;
    }
    for (const [id, { key, action }] of pending) {
      if (key !== frame.id) continue;
      pending.delete(id);
      if (frame.error) failures.set(id, rpc.reason(frame.error, errors[action]));
      else if (action === "undo") {
        changes.delete(id);
        confirming = null;
      } else changes.set(id, frame.result);
      changed(list());
      return true;
    }
    return false;
  }

  function act(change, action) {
    if (pending.has(change.id)) return;
    failures.delete(change.id);
    pending.set(change.id, {
      key: invoke("extensions." + action, { change: change.id }),
      action,
    });
    changed(list());
  }

  function draw(change) {
    const { id } = change;
    const key = "change-" + id;
    const status = statuses.get(change.extension);
    const [state, tone] = badge(extensions && statuses.size ? status : { state: "active" });
    const busy = pending.has(id);
    const failure = failures.get(id);
    return col(
      {
        key,
        role: "group",
        label: change.title,
        w: "full",
        shrink: false,
        radius: radius.panel,
        shadow: "track",
      },
      [
        row({ w: "full", h: 42, px: 14, gap: 8, align: "center", shrink: false }, [
          icon("extensions", "accent", 14),
          label(status?.name ?? change.extension, "control", {
            key: key + "-name",
            weight: 500,
            color: "text-strong",
            truncate: true,
            minW: 0,
          }),
          label("+" + change.added, "reference", { color: "status-success", shrink: false }),
          label("−" + change.removed, "reference", { color: "status-danger", shrink: false }),
          row({ grow: 1 }),
          label(state, "meta", { key: key + "-state", color: tone, shrink: false }),
          iconButton({
            key: key + "-code",
            title: "View code",
            symbol: "code",
            size: 24,
            onPress: () => open(change),
          }),
        ]),
        failure && confirming !== id
          ? row({ w: "full", px: 14, pb: 10 }, [feedback(key + "-error", failure)])
          : null,
        change.reviewed || !status
          ? null
          : col({ w: "full", shrink: false }, [
              divider(),
              row({ w: "full", px: 12, py: 10, gap: 4, justify: "end", shrink: false }, [
                button({
                  key: key + "-undo",
                  title: "Undo",
                  symbol: "revert",
                  showTitle: true,
                  disabled: busy,
                  compact: true,
                  onPress: () => {
                    failures.delete(id);
                    confirming = id;
                    changed(list());
                  },
                }),
                button({
                  key: key + "-keep",
                  title: "Keep",
                  compact: true,
                  symbol: "check",
                  showTitle: true,
                  primary: true,
                  disabled: busy,
                  onPress: () => act(change, "keep"),
                }),
              ]),
              confirming === id
                ? confirmUndo({
                    change,
                    error: failure,
                    focusReturn: key + "-undo",
                    disabled: busy,
                    onCancel: () => {
                      confirming = null;
                      failures.delete(id);
                      changed(list());
                    },
                    onConfirm: () => act(change, "undo"),
                  })
                : null,
            ]),
      ],
    );
  }

  return { follow, disconnect, receive, draw };
};

function confirmUndo({ change, error, ...options }) {
  return confirmDialog({
    key: "extension-undo-dialog",
    title: "Undo “" + change.title + "”?",
    message: error ?? "This reverses the recorded edits and may remove the extension.",
    confirmTitle: "Undo change",
    confirmSymbol: "revert",
    confirmKey: "extension-undo-confirm",
    cancelKey: "extension-undo-cancel",
    ...options,
  });
}

module.exports.confirmUndo = confirmUndo;
