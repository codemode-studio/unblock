const rpc = require("./rpc");
const { row, col, label, iconButton, slot, windowDrag } = require("./view");
const sidebar = require("./sidebar");
const panels = require("./panel");
let data = { rows: [], projects: [], olderSettled: [] };
let snapshot = sidebar.indexSidebar(data, []);
let selection;
let last;
let connected = false;
let status = "Connecting…";
let error;
const deleteErrors = new Map();
function select(id) {
  selection = id;
}

function update(entries, key, id, item) {
  const at = entries.findIndex((entry) => entry[key] === id);
  if (at < 0) {
    if (item) entries.push(item);
  } else if (item) entries[at] = item;
  else entries.splice(at, 1);
}

function deletionNotice() {
  for (const [id, failure] of deleteErrors) {
    if (id !== selection && snapshot.threads.has(id)) continue;
    const title = "Delete “" + failure.title + "”";
    return row(
      {
        key: "delete-error",
        role: "alert",
        label: title,
        w: "full",
        px: 24,
        py: 10,
        gap: 8,
        align: "start",
        shrink: false,
      },
      [
        col({ grow: 1, minW: 0, gap: 4 }, [
          label(title, "control", { color: "text-strong", wrap: true }),
          label(failure.error, "body", { color: "status-danger", wrap: true }),
        ]),
        iconButton({
          key: "delete-error-dismiss",
          title: "Dismiss error",
          symbol: "close",
          onPress: () => deleteErrors.delete(id),
        }),
      ],
    );
  }
  return null;
}

module.exports = {
  select,
  patch(patches) {
    for (const [id, patch] of Object.entries(patches)) {
      if (patch.deleteError) deleteErrors.set(id, patch.deleteError);
      else if (patch.deleteError === null) deleteErrors.delete(id);
    }
    const target = patches[selection]?.openPanel;
    if (target && connected && snapshot.threads.has(selection)) panels.open(selection, target);
  },
  rejected(reason) {
    connected = false;
    status = "Disconnected";
    error = reason;
  },
  offline() {
    connected = false;
    error = null;
    status = "Reconnecting…";
  },
  sidebar(frame) {
    if (!frame.chunk) {
      connected = false;
      error = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Thread list unavailable. Reopen the app to reconnect.");
      status = error ? "Disconnected" : "Reconnecting…";
      return;
    }
    for (const { item } of frame.result) {
      switch (item.kind) {
        case "snapshot":
          data = item;
          last = data.rows.find((t) => t.threadId === last?.threadId);
          error = null;
          connected = true;
          status = "Connected";
          if (selection !== "new" && !data.rows.some((t) => t.threadId === selection))
            selection = null;
          break;
        case "row.updated":
          update(data.rows, "threadId", item.row.threadId, item.row);
          break;
        case "row.removed":
          update(data.rows, "threadId", item.threadId);
          panels.remove(item.threadId);
          if (selection === item.threadId) selection = null;
          break;
        case "project.updated":
          update(data.projects, "id", item.project.id, item.project);
          break;
        case "project.removed":
          update(data.projects, "id", item.projectId);
          break;
        case "olderSettled":
          data.olderSettled = item.olderSettled;
          break;
      }
    }
    const previous = snapshot.threads.get(selection);
    snapshot = sidebar.indexSidebar(data, [], null, null, new Date().toISOString());
    selection ??= snapshot.threads.keys().next().value;
    const current = snapshot.threads.get(selection);
    if (
      current &&
      (current.section !== previous?.section || current.group?.id !== previous?.group?.id)
    )
      sidebar.revealThread(current);
  },
  adjacentRow(id, direction) {
    const order = snapshot.list.focusOrder;
    return order[order.findIndex((e) => e.id === id) + direction]?.target ?? null;
  },
  overlay(view, id) {
    return connected ? sidebar.overlay(snapshot, id) : null;
  },
  render(view, chrome) {
    const known = snapshot.threads.get(selection);
    if (known) last = known;
    const draft = selection === "new";
    const thread =
      known ?? (selection && !draft ? { threadId: selection, title: "New thread" } : null);
    const project = snapshot.projectById.get(thread?.projectId);
    snapshot.live = status;
    const panel = panels.layout(known, project, chrome, { connected });
    const left = sidebar.render(
      snapshot,
      panel.sidebar,
      "by-status",
      selection,
      select,
      chrome.height - 16,
      view.reducedMotion,
    );
    return panels.frame(panel, left, [
      windowDrag([
        row(
          {
            key: "page-header",
            h: 48,
            w: "full",
            pl: panel.headerInset,
            pr: known && !panel.visible ? panels.toggleInset : 12,
            align: "center",
            gap: 10,
            shrink: false,
          },
          [
            selection
              ? slot({
                  name: "thread.header",
                  id: "header-" + selection,
                  input: {
                    thread: known ?? null,
                    selected: selection,
                    panel: panel.active,
                    project: draft
                      ? (snapshot.projectById.get(last?.projectId) ?? data.projects[0])
                      : project,
                    compact: panel.compact || chrome.width - (panel.sidebar ? 296 : 24) < 520,
                    connected,
                  },
                })
              : label("Threads", "card", {
                  exit: "none",
                  truncate: true,
                  minW: 0,
                  grow: 1,
                }),
          ],
        ),
      ]),
      row({ w: "full", h: 1, fill: "border-weak" }),
      deletionNotice(),
      error
        ? row({ key: "kernel-error", pad: 20 }, [
            label(error, "body", { wrap: true, color: "status-danger" }),
          ])
        : thread || draft
          ? slot({
              name: "thread.content",
              id: "thread-" + selection,
              input: {
                thread: thread ?? null,
                connected,
                panel: panel.active,
                cwd: thread?.worktreePath ?? project?.workspaceRoot,
                draft,
                source: draft ? last : null,
              },
            })
          : row({ grow: 1, w: "full", center: true }, [
              label(connected ? "No threads" : status, "body"),
            ]),
    ]);
  },
};
