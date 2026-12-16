const rpc = require("./rpc");
const {
  box,
  row,
  label,
  button,
  feedback,
  recoveryToasts,
  openFolder,
  motion,
  noProject,
  slot,
  windowDrag,
} = require("./view");
const sidebar = require("./sidebar");
const panels = require("./panel");

const lostGroupEdit = "Connection lost. Check the group before trying again.";
const lostProjectEdit = "Connection lost. Check the project before trying again.";

let data = { rows: [], projects: [], olderSettled: [] };
let snapshot = sidebar.indexSidebar(data, []);
let selection;
let offPage;
let existenceCheck;
let last;
let connected = false;
let revealProject;
let error;
let layout = "by-status";
let projects;
let listError;
let projectValidation = null;
let draftTarget;
let draftMember;
let draftVersion = 0;
const deleteErrors = new Map();
let stream = "1";
let settledLimit = 0;
let paging;
let settledError;

const outgoing = [];
let serial = 0;
let connection = 0;
let projectsList;
const projectEdits = new Map();
const groupEdits = new Map();

function invoke(id, input) {
  const key = "shell:" + ++serial;
  outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
  return key;
}

function listedProjects(frame) {
  if (frame.error) {
    revealProject = null;
    listError = rpc.reason(frame.error, "Unable to load projects. Reopen New thread to try again.");
    return;
  }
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

function receive(frame) {
  if (existenceCheck && frame.id === existenceCheck) {
    existenceCheck = null;
    if (!frame.error && frame.result?.exists === false) return { deletedThread: selection };
    return;
  }
  if (projectsList && frame.id === projectsList) {
    projectsList = null;
    listedProjects(frame);
    return true;
  }
  for (const edits of [projectEdits, groupEdits]) {
    for (const [id, edit] of edits) {
      if (!edit.key || edit.key !== frame.id) continue;
      const project = edits === projectEdits;
      if (frame.error) {
        const message = rpc.interrupted(frame.error)
          ? project
            ? lostProjectEdit
            : lostGroupEdit
          : rpc.reason(
              frame.error,
              project ? "Unable to change the project." : "Unable to change the group.",
            );
        edits.set(id, { title: edit.title, error: message });
      } else if (project && id === null && frame.result.project.archivedAt) {
        edits.set(id, { title: edit.title, error: "This project is archived." });
      } else {
        edits.delete(id);
        if (project) {
          if (id === null) revealProject = frame.result.project.id;
          refreshProjects(true);
        }
      }
      return true;
    }
  }
  return false;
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
  if (!connected || (projectsList && !invalidate)) return;
  listError = null;
  projectsList = invoke("projects.list", {});
}

function setLayout(next) {
  if (layout === next) return;
  sidebar.closeGroup();
  layout = next;
  if (layout === "by-project") refreshProjects();
  else revealProject = null;
  reindex();
  const current = snapshot.threads.get(selection);
  if (current) sidebar.revealThread(current, layout);
}

function listed(project) {
  return projects?.get(project.id) === project;
}

function canPin(project) {
  return (
    connected &&
    listed(project) &&
    !projectsList &&
    !listError &&
    !projectEdits.get(project.id)?.key
  );
}

function canAddProject() {
  return connected && layout === "by-project" && !projectEdits.get(null)?.key && !revealProject;
}

function addProject({ folder, error: pickerError }, source) {
  if (source !== connection || !canAddProject()) return;
  const title = "Add project";
  if (pickerError || !folder || folder !== folder.trim()) {
    projectEdits.delete(null);
    projectValidation = pickerError ?? "Choose a folder whose name doesn’t end in whitespace.";
    return;
  }
  projectValidation = null;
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
  projectEdits.set(project.id, {
    title: (pinned ? "Pin" : "Unpin") + " “" + project.title + "”",
    key: invoke("projects.update", { projectId: project.id, pinned }),
  });
}

function editGroup(group, name) {
  if (!connected || groupEdits.get(group.id)?.key || group.name === name) return;
  const title = (name === null ? "Ungroup" : "Rename") + " “" + group.name + "”";
  groupEdits.set(group.id, {
    title,
    key: invoke("threads.editGroup", { groupId: group.id, name }),
  });
}

function disconnect() {
  connection++;
  existenceCheck = null;
  outgoing.length = 0;
  projectsList = null;
  for (const edits of [projectEdits, groupEdits]) {
    const message = edits === projectEdits ? lostProjectEdit : lostGroupEdit;
    for (const [id, edit] of edits)
      if (edit.key) edits.set(id, { title: edit.title, error: message });
  }
  revealProject = null;
  stream = "1";
  paging = null;
  settledError = null;
  connected = false;
  listError = null;
  projectValidation = null;
  sidebar.closeGroup();
  for (const [id, entry] of deleteErrors) {
    if (!entry.active && !entry.folder) deleteErrors.delete(id);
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
  if (selection !== id) {
    offPage = null;
    existenceCheck = null;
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

function toasts(draft, chrome, panel) {
  const items = [];
  if (error) {
    items.push({
      key: "kernel-error",
      title: "Connection error",
      message: error,
      dismiss: () => {
        error = null;
      },
    });
  }
  let deleteIndex = 0;
  for (const [id, failure] of deleteErrors) {
    if (!failure.active || (!failure.folder && snapshot.threads.has(id))) continue;
    const { branch, folder } = failure;
    const key = deleteIndex === 0 ? "delete-error" : "delete-error-" + id;
    const openKey = deleteIndex === 0 ? "delete-open-folder" : "delete-open-folder-" + id;
    deleteIndex++;
    items.push({
      key,
      title: folder ? "Thread deleted" : "Delete “" + failure.title + "”",
      message: folder ? "Couldn’t remove worktree " + (branch || folder) + "." : failure.error,
      action: folder
        ? openFolder({ folder }, [button({ key: openKey, title: "Open folder", compact: true })])
        : null,
      dismiss: () => deleteErrors.delete(id),
    });
  }
  function appendErrors(edits, prefix, firstAvailable = true) {
    for (const [id, failure] of edits) {
      if (!failure.error) continue;
      items.push({
        key: firstAvailable ? prefix : prefix + "-" + (id ?? "add"),
        title: failure.title,
        message: failure.error,
        dismiss: () => edits.delete(id),
      });
      firstAvailable = false;
    }
  }
  appendErrors(groupEdits, "group-error");
  appendErrors(projectEdits, "project-error", !projectValidation);
  if (!draft && layout === "by-project" && listError) {
    items.push({
      key: "projects-error",
      title: "Projects",
      message: listError,
      action: {
        key: "projects-error-action",
        title: "Retry",
        disabled: !connected || projectsList,
        onPress: () => refreshProjects(true),
      },
      dismiss: () => {
        listError = null;
      },
    });
  }
  const pageWidth = chrome.width - (panel.sidebar ? 280 : 8) - 8;
  return recoveryToasts(items, { height: chrome.height, maxWidth: pageWidth - 24 });
}

module.exports = {
  select,
  deleted(id) {
    panels.remove(id);
    if (snapshot.threads.has(id)) {
      update(data.rows, "threadId", id);
      reindex();
    }
    if (selection !== id) return;
    select("new", noProject);
    return id;
  },
  subscribe,
  drain: () => outgoing.splice(0),
  receive,
  patch(patches) {
    for (const [id, patch] of Object.entries(patches)) {
      if (patch.deleteError) {
        deleteErrors.set(id, { ...patch.deleteError, active: !snapshot.threads.has(id) });
      } else if (patch.deleteError === null && !deleteErrors.get(id)?.active) {
        deleteErrors.delete(id);
      }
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
    let checkSelection = false;
    for (const { item } of frame.result) {
      switch (item.kind) {
        case "snapshot": {
          data = item;
          checkSelection = true;
          error = null;
          const present = new Set(data.rows.map((t) => t.threadId));
          for (const [id, entry] of deleteErrors) {
            if (entry.active) continue;
            if (!present.has(id)) {
              if (entry.folder) entry.active = true;
              else deleteErrors.delete(id);
            }
          }
          if (!connected) {
            connected = true;
            refreshProjects();
          }
          break;
        }
        case "row.updated": {
          update(data.rows, "threadId", item.row.threadId, item.row);
          const failure = deleteErrors.get(item.row.threadId);
          if (failure && !failure.active && !failure.folder) deleteErrors.delete(item.row.threadId);
          break;
        }
        case "row.removed":
          update(data.rows, "threadId", item.threadId);
          if (selection !== item.threadId) panels.remove(item.threadId);
          if (deleteErrors.has(item.threadId)) deleteErrors.get(item.threadId).active = true;
          if (selection === item.threadId) checkSelection = true;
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
    const previousProject = snapshot.projectById.get(previous?.projectId);
    if (changedProjects && (layout === "by-project" || selection === "new")) refreshProjects(true);
    reindex();
    selection ??= snapshot.threads.keys().next().value;
    const current = snapshot.threads.get(selection);
    if (current) {
      offPage = null;
      existenceCheck = null;
    } else if (checkSelection && selection && selection !== "new") {
      if (previous) offPage = { thread: previous, project: previousProject };
      if (!existenceCheck) existenceCheck = invoke("threads.exists", { threadId: selection });
    }
    if (
      current &&
      (current.section !== previous?.section || current.group?.id !== previous?.group?.id)
    )
      sidebar.revealThread(current, layout);
  },
  adjacentRow(id, direction) {
    return sidebar.adjacentRow(snapshot, id, direction);
  },
  overlay(view, id) {
    return connected ? sidebar.overlay(snapshot, id) : null;
  },
  render(view, chrome) {
    const known = snapshot.threads.get(selection) ?? offPage?.thread;
    if (known) last = known;
    const draft = selection === "new";
    const thread =
      known ?? (selection && !draft ? { threadId: selection, title: "New thread" } : null);
    const project = snapshot.projectById.get(thread?.projectId) ?? offPage?.project;
    const draftInput = draft
      ? {
          draftVersion,
          project: draftTarget ?? snapshot.projectById.get(last?.projectId),
          group: draftMember?.group,
          projects: projects ? [...projects.values()] : null,
          projectReady: connected && !projectsList && !listError && !!projects,
          projectError: listError,
        }
      : null;
    const source = connection;
    const panel = panels.layout(known, project, chrome, { connected });
    const target = !projectsList && panel.sidebar && layout === "by-project" ? revealProject : null;
    if (target) revealProject = null;
    snapshot.live = {
      notice: feedback("project-error", projectValidation, {
        title: "Add project",
        dismiss: () => {
          projectValidation = null;
        },
      }),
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
    return panels.frame(
      panel,
      left,
      [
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
        box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
        thread || draft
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
      ],
      toasts(draft, chrome, panel),
    );
  },
};
