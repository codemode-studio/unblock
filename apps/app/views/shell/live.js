const rpc = require("./rpc");
const {
  row,
  col,
  label,
  button,
  iconButton,
  openFolder,
  motion,
  radius,
  slot,
  windowDrag,
} = require("./view");
const sidebar = require("./sidebar");
const panels = require("./panel");
let data = { rows: [], projects: [], olderSettled: [] };
let snapshot = sidebar.indexSidebar(data, []);
let selection;
let last;
let connected = false;
let connection = 0;
let revealProject;
let error;
let layout = "by-status";
let projects;
let listing;
let listError;
let draftTarget;
let draftMember;
let draftVersion = 0;
const deleteErrors = new Map();
const projectEdits = new Map();
const groupEdits = new Map();
const outgoing = [];
let serial = 0;
let stream = "1";
let settledLimit = 0;
let paging;
let settledError;
const lostGroupEdit = "Connection lost. Check the group before trying again.";
const lostProjectEdit = "Connection lost. Check the project before trying again.";

function invoke(id, input) {
  const key = "shell:" + ++serial;
  outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
  return key;
}

function subscribe(id = "1", limit = settledLimit) {
  const input = {};
  if (limit) {
    input.olderSettledLimit = limit;
    for (const { settledAt } of snapshot.bySection.get("settled") ?? []) {
      if (settledAt && (!input.settledSince || settledAt < input.settledSince))
        input.settledSince = settledAt;
    }
  }
  return { id, method: "stream.subscribe", params: { id: "threads.sidebar", input } };
}

function moreSettled() {
  if (!connected || paging || !data.olderSettled.some((entry) => entry.count > 0)) return;
  settledError = null;
  paging = subscribe("sidebar:" + ++serial, settledLimit + 25);
  outgoing.push(paging);
}

function reindex() {
  snapshot = sidebar.indexSidebar(data, [], null, null, new Date().toISOString());
  if (layout !== "by-project" || !projects) return;
  const rows = new Map();
  for (const project of projects.values()) {
    snapshot.projectById.set(project.id, project);
    rows.set(project.id, []);
  }
  for (const [id, members] of snapshot.projectRows) rows.set(id, members);
  snapshot.projectRows = rows;
}

function refreshProjects(invalidate = false) {
  if (!connected || (listing && !invalidate)) return;
  listError = null;
  listing = invoke("projects.list", {});
}

function setLayout(next) {
  if (layout === next) return;
  sidebar.closeGroup();
  layout = next;
  if (layout === "by-project") refreshProjects();
  reindex();
  const current = snapshot.threads.get(selection);
  if (current) sidebar.revealThread(current, layout);
}

function listed(project) {
  return projects?.get(project.id) === project;
}

function canPin(project) {
  return (
    connected && listed(project) && !listing && !listError && !projectEdits.get(project.id)?.key
  );
}

function canAddProject() {
  return connected && layout === "by-project" && !projectEdits.get(null)?.key && !revealProject;
}

function addProject({ folder, error: pickerError }, source) {
  if (source !== connection || !canAddProject()) return;
  const title = "Add project";
  if (pickerError || folder !== folder.trim()) {
    projectEdits.set(null, {
      title,
      error: pickerError ?? "Choose a folder whose name doesn’t end in whitespace.",
    });
    return;
  }
  projectEdits.delete(null);
  for (const project of projects?.values() ?? []) {
    if (project.workspaceRoot === folder) {
      revealProject = project.id;
      return;
    }
  }
  projectEdits.set(null, { title, key: invoke("projects.add", { folder }) });
}

function pinProject(project, pinned) {
  if (!canPin(project)) return;
  const key = invoke("projects.update", { projectId: project.id, pinned });
  projectEdits.set(project.id, {
    key,
    title: (pinned ? "Pin" : "Unpin") + " “" + project.title + "”",
  });
}

function editGroup(group, name) {
  if (!connected || groupEdits.get(group.id)?.key || group.name === name) return;
  const key = invoke("threads.editGroup", { groupId: group.id, name });
  const title = (name === null ? "Ungroup" : "Rename") + " “" + group.name + "”";
  groupEdits.set(group.id, { key, title });
}

function disconnect() {
  connection++;
  revealProject = null;
  stream = "1";
  paging = null;
  settledError = null;
  connected = false;
  listing = null;
  listError = null;
  outgoing.length = 0;
  sidebar.closeGroup();
  for (const [id, edit] of projectEdits) {
    if (edit.key) projectEdits.set(id, { title: edit.title, error: lostProjectEdit });
  }
  for (const [id, edit] of groupEdits) {
    if (edit.key) groupEdits.set(id, { title: edit.title, error: lostGroupEdit });
  }
}

function select(id, project, member) {
  if (id === "new") {
    if (selection !== id || project || member || draftMember) {
      draftMember = member;
      draftTarget = member ? snapshot.projectById.get(member.projectId) : project;
      draftVersion++;
    }
    refreshProjects();
  }
  selection = id;
}

function update(entries, key, id, item) {
  const at = entries.findIndex((entry) => entry[key] === id);
  if (at < 0) {
    if (item) entries.push(item);
  } else if (item) entries[at] = item;
  else entries.splice(at, 1);
}

function deleteToast() {
  for (const [id, failure] of deleteErrors) {
    if (snapshot.threads.has(id)) continue;
    const { branch, folder } = failure;
    const title = folder ? "Thread deleted" : "Delete “" + failure.title + "”";
    const message = folder ? "Couldn’t remove worktree " + (branch || folder) + "." : failure.error;
    return col(
      {
        key: "delete-error",
        role: "alert",
        label: title,
        raise: true,
        pin: { right: 12, top: 61 },
        align: "start",
        w: 356,
        pad: 12,
        gap: 8,
        radius: radius.panel,
        shadow: "overlay",
        fill: "surface-floating",
      },
      [
        row({ w: "full", align: "start", gap: 8 }, [
          col({ grow: 1, minW: 0, gap: 4 }, [
            label(title, "control", { color: "text-strong", weight: 500, wrap: true }),
            label(message, "control", { wrap: true }),
          ]),
          iconButton({
            key: "delete-error-dismiss",
            title: "Dismiss",
            symbol: "close",
            size: 24,
            onPress: () => deleteErrors.delete(id),
          }),
        ]),
        folder
          ? openFolder({ folder }, [
              button({ key: "delete-open-folder", title: "Open folder", compact: true }),
            ])
          : null,
      ],
    );
  }
  return null;
}

function editNotice(key, edits) {
  for (const [id, failure] of edits) {
    if (!failure.error) continue;
    const title = failure.title;
    return row(
      {
        key,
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
          key: key + "-dismiss",
          title: "Dismiss error",
          symbol: "close",
          onPress: () => edits.delete(id),
        }),
      ],
    );
  }
  return null;
}

module.exports = {
  select,
  subscribe,
  drain() {
    return outgoing.splice(0);
  },
  receive(frame) {
    if (listing && frame.id === listing) {
      listing = null;
      if (frame.error) {
        revealProject = null;
        listError = rpc.reason(
          frame.error,
          "Unable to load projects. Reopen New thread to try again.",
        );
      } else {
        projects = new Map();
        for (const project of frame.result.projects) {
          projects.set(project.id, {
            id: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            faviconPath: project.faviconPath,
            projectIcon: project.projectIcon,
            pinnedAt: project.pinnedAt,
            defaultThreadEnvMode: project.defaultThreadEnvMode,
            defaultModelSelection: project.defaultModelSelection,
          });
        }
        reindex();
      }
      return;
    }
    for (const [id, edit] of projectEdits) {
      if (edit.key !== frame.id) continue;
      if (frame.error) {
        projectEdits.set(id, {
          title: edit.title,
          error: rpc.interrupted(frame.error)
            ? lostProjectEdit
            : rpc.reason(frame.error, "Unable to change the project."),
        });
      } else {
        projectEdits.delete(id);
        if (id === null) {
          const { project } = frame.result;
          if (project.archivedAt) {
            projectEdits.set(null, { title: edit.title, error: "This project is archived." });
            return;
          }
          revealProject = project.id;
        }
        refreshProjects(true);
      }
      return;
    }
    for (const [id, edit] of groupEdits) {
      if (edit.key !== frame.id) continue;
      if (frame.error) {
        groupEdits.set(id, {
          title: edit.title,
          error: rpc.interrupted(frame.error)
            ? lostGroupEdit
            : rpc.reason(frame.error, "Unable to change the group."),
        });
      } else groupEdits.delete(id);
      return;
    }
  },
  patch(patches) {
    for (const [id, patch] of Object.entries(patches)) {
      if (patch.deleteError) deleteErrors.set(id, patch.deleteError);
      else if (patch.deleteError === null) deleteErrors.delete(id);
    }
    const target = patches[selection]?.openPanel;
    if (target && connected && snapshot.threads.has(selection)) panels.open(selection, target);
  },
  rejected(reason) {
    disconnect();
    error = reason;
  },
  offline() {
    disconnect();
    error = null;
  },
  sidebar(frame) {
    if (paging && frame.id === paging.id) {
      if (!frame.chunk) {
        paging = null;
        settledError = rpc.reason(frame.error, "Couldn’t load older threads.");
        return;
      }
      if (frame.result[0]?.item.kind !== "snapshot") return;
      outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: stream } });
      stream = paging.id;
      settledLimit = paging.params.input.olderSettledLimit;
      paging = null;
    } else if (frame.id != null && frame.id !== stream) return;
    if (!frame.chunk) {
      disconnect();
      error = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Thread list unavailable. Reopen the app to reconnect.");
      return;
    }
    let changedProjects = false;
    for (const { item } of frame.result) {
      switch (item.kind) {
        case "snapshot":
          data = item;
          last = data.rows.find((t) => t.threadId === last?.threadId);
          error = null;
          if (!connected) {
            connected = true;
            refreshProjects();
          }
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
          changedProjects = true;
          update(data.projects, "id", item.project.id, item.project);
          break;
        case "project.removed":
          changedProjects = true;
          update(data.projects, "id", item.projectId);
          break;
        case "olderSettled":
          data.olderSettled = item.olderSettled;
          break;
      }
    }
    if (selection === "new" && draftMember) {
      const member = data.rows.find((item) => item.group?.id === draftMember.group.id);
      if (member && member.group.name !== draftMember.group.name)
        draftMember = { ...draftMember, group: member.group };
    }
    const previous = snapshot.threads.get(selection);
    if (changedProjects && (layout === "by-project" || selection === "new")) refreshProjects(true);
    reindex();
    selection ??= snapshot.threads.keys().next().value;
    const current = snapshot.threads.get(selection);
    if (
      current &&
      (current.section !== previous?.section || current.group?.id !== previous?.group?.id)
    )
      sidebar.revealThread(current, layout);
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
    const draftInput = draft
      ? {
          draftVersion,
          project: draftTarget ?? snapshot.projectById.get(last?.projectId),
          group: draftMember?.group,
          projects: projects ? [...projects.values()] : null,
          projectReady: connected && !listing && !listError && !!projects,
          projectError: !projects && listError,
        }
      : null;
    const source = connection;
    const target = listing ? null : revealProject;
    if (target) revealProject = null;
    snapshot.live = {
      addProject: canAddProject() ? (answer) => addProject(answer, source) : undefined,
      revealProject: target,
      connection,
      error,
      connected,
      editGroup,
      groupEdits,
      moreSettled,
      paging: !!paging,
      settledError,
      listed,
      canPin,
      pinProject,
    };
    const panel = panels.layout(known, project, chrome, { connected });
    const left = sidebar.render(
      snapshot,
      panel.sidebar,
      layout,
      selection,
      select,
      chrome.height - 16,
      view.reducedMotion,
      setLayout,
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
                    project,
                    ...draftInput,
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
      editNotice("group-error", groupEdits),
      editNotice("project-error", projectEdits),
      listError && (draft || layout === "by-project")
        ? row({ key: "projects-error", px: 24, py: 10 }, [
            label(listError, "body", { wrap: true, color: "status-danger" }),
          ])
        : null,
      error
        ? row({ key: "kernel-error", pad: 20 }, [
            label(error, "body", { wrap: true, color: "status-danger" }),
          ])
        : thread || draft
          ? motion({ key: "thread-body", w: "full", grow: 1, minH: 0 }, [
              slot({
                name: "thread.content",
                id: "thread-" + selection,
                input: {
                  thread: thread ?? null,
                  connected,
                  panel: panel.active,
                  cwd: thread?.worktreePath ?? project?.workspaceRoot,
                  draft,
                  source: draft ? (draftMember ?? last) : null,
                  ...draftInput,
                },
              }),
            ])
          : row({ grow: 1, w: "full", center: true }, [
              connected ? label("No threads", "body") : null,
            ]),
      deleteToast(),
    ]);
  },
};
