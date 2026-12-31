const ui = require("./view");
const { label, icon } = ui;
const panels = require("./panel");
const developer = require("./developer");
const sidebarView = require("./sidebar");
const snooze = require("./snooze");
let snapshot = sidebarView.indexSidebar({ rows: [], projects: [], olderSettled: [] }, []);
let source;
const applied = new Map();
let selection;
let lastThread = null;
let layout = "by-status";

function select(id, sidebarVisible) {
  selection = id;
  if (sidebarVisible !== undefined) panels.setSidebar(sidebarVisible);
}

module.exports = {
  select,
  shortcuts: ui.keymap.receive,
  expandAll: sidebarView.expandAll,
  openPanel: panels.open,
  get selection() {
    return selection;
  },
  initialize(data, agents, bots, spaces, now, previews, reviews) {
    source = { data, agents, bots, spaces, now, previews, reviews };
    snapshot = sidebarView.indexSidebar(data, agents, bots, spaces, now);
  },
  patch(patches) {
    if (patches[selection]?.deleted) {
      const order = snapshot.list.focusOrder
        .map((entry) => entry.id)
        .filter((id) => snapshot.threads.has(id));
      const index = order.indexOf(selection);
      selection = order[index + 1] ?? order[index - 1] ?? "Inbox";
    }
    let changed = false;
    for (const [
      threadId,
      {
        openPanel,
        panelTitle,
        selectThread,
        closeThreadMenu,
        renameThread,
        renameGroup,
        customSnooze,
        ...fields
      },
    ] of Object.entries(patches)) {
      if (selectThread) select(threadId);
      if (closeThreadMenu !== undefined) sidebarView.closeThreadMenu(closeThreadMenu);
      if (renameThread) sidebarView.startRenameThread(threadId);
      if (customSnooze)
        snooze.ask({
          ...customSnooze,
          now: () => source.now,
          snooze: (wakesAt) =>
            module.exports.patch({ [threadId]: { section: "snoozed", wakesAt } }),
        });
      if (renameGroup) {
        panels.setSidebar(true);
        sidebarView.startRenameGroup(threadId, renameGroup);
      }
      if (openPanel) panels.open(threadId, openPanel);
      if (panelTitle) panels.title(threadId, panelTitle);
      if (!Object.keys(fields).length) continue;
      changed = true;
      if (fields.deleted) panels.remove(threadId);
      if (fields.created && !applied.has(threadId)) selection = threadId;
      applied.set(threadId, { ...applied.get(threadId), ...fields });
    }
    if (!changed) return;
    const known = new Set(source.data.rows.map((thread) => thread.threadId));
    const created = [...applied.values()].filter(
      (thread) => thread.created && !known.has(thread.threadId),
    );
    const rows = [];
    for (const thread of [...created, ...source.data.rows]) {
      const fields = applied.get(thread.threadId);
      const merged = fields ? Object.assign({}, thread, fields) : thread;
      if (!merged.deleted) rows.push(merged);
    }
    snapshot = sidebarView.indexSidebar(
      { ...source.data, rows },
      source.agents,
      source.bots,
      source.spaces,
      source.now,
    );
  },
  adjacentRow(id, direction) {
    return sidebarView.adjacentRow(snapshot, id, direction);
  },
  popupMenu: (view, entries) => require("./view").popupMenu(entries),
  overlay(view, id) {
    return sidebarView.overlay(snapshot, id);
  },
  render(view, chrome) {
    selection ??= snapshot.rows[0]?.threadId ?? "Inbox";
    const current = snapshot.threads.get(selection);
    if (current) lastThread = current;
    const drafting = selection.startsWith("new");
    const template = lastThread ?? snapshot.rows[0];
    const [askedProject, askedGroup] = drafting ? selection.slice(4).split("/") : [];
    const draftGroup = askedGroup
      ? (snapshot.rows.find((row) => row.group?.id === askedGroup)?.group ?? null)
      : null;
    const draftProject = drafting
      ? (snapshot.projectById.get(askedProject) ??
        snapshot.projectById.get(template?.projectId) ??
        snapshot.projects[0])
      : null;
    const bot = snapshot.bots.find((candidate) => candidate.id === selection);
    const glyph = (size) =>
      bot
        ? ui.botPortrait(bot.name, bot.avatar, size, { state: bot.state.kind })
        : icon(selection.toLowerCase());
    const title = bot ? bot.name : selection;
    const project = current && snapshot.projectById.get(current.projectId);
    const review = current ? source?.reviews?.[current.threadId] : null;
    const hasPullRequest = current?.hasPullRequest ?? Boolean(review?.hasPullRequest);
    const hasLinkedItems =
      current?.hasLinkedItems ?? Boolean(hasPullRequest || review?.hasLinkedItems);
    const panel = panels.layout(current, project, chrome, {
      preview: source?.previews?.[project?.id],
      projects: snapshot.projects,
      hasPullRequest,
      hasLinkedItems,
    });
    if (developer) {
      developer.beginRender?.();
      const allRows = snapshot.rows ?? [];
      const activeProject = draftProject ?? project ?? null;
      const activeModel = drafting
        ? (template?.modelSelection ?? null)
        : (current?.modelSelection ?? null);
      snapshot.devtools = {
        telemetry: chrome.devtools ?? null,
        chrome: { width: chrome.width, height: chrome.height },
        state: {
          selection: selection ?? null,
          threadId: drafting ? null : (current?.threadId ?? null),
          title: drafting ? "New thread" : (current?.title ?? title ?? null),
          draft: drafting,
          activePage: !current && !drafting ? selection : null,
          projectId: activeProject?.id ?? null,
          projectTitle: activeProject?.title ?? null,
          cwd: current?.worktreePath ?? activeProject?.workspaceRoot ?? null,
          provider: activeModel?.instanceId ?? current?.providerInstanceId ?? null,
          model: activeModel?.model ?? null,
          layout,
          panelActive: panel.active ?? null,
          totalThreads: allRows.length,
          workingCount: allRows.filter((item) => item.working).length,
          needsYouCount: allRows.filter((item) => item.needsYou).length,
          unreadCount: allRows.filter((item) => item.unread).length,
          sectionCounts: {
            pinned: snapshot.bySection.get("pinned")?.length ?? 0,
            active: snapshot.bySection.get("active")?.length ?? 0,
            snoozed: snapshot.bySection.get("snoozed")?.length ?? 0,
            settled: snapshot.bySection.get("settled")?.length ?? 0,
          },
          projectCount: snapshot.projects.length,
          space: null,
        },
      };
    }
    snapshot.activePanel = panel.active;
    snapshot.hints = chrome.hints;
    const sidebar = sidebarView.render(
      snapshot,
      panel.sidebar,
      layout,
      selection,
      select,
      chrome.height - 16,
      view.reducedMotion,
      (next) => {
        if (layout === next) return;
        sidebarView.closeGroup();
        layout = next;
      },
      (patches) => module.exports.patch(patches),
      panel.sidebarWidth,
    );
    const header = ui.pageHeader(
      {
        key: "page-header",
        inset: panel.headerInset,
        pr: current && !panel.visible ? panels.toggleInset : 12,
        gap: 8,
      },
      [
        current || drafting
          ? ui.slot({
              name: "thread.header",
              id: "header-" + (current?.threadId ?? "new"),
              input: {
                thread: current ?? null,
                project: draftProject ?? project,
                group: draftGroup,
                projects: snapshot.projects,
                groups: current ? sidebarView.groupsFor(snapshot, current) : null,
                compact: panel.compact,
                panel: panel.active,
              },
            })
          : ui.row({ enter: "none", exit: "none", grow: 1, align: "center", gap: 8 }, [
              glyph(20),
              label(title, "card"),
            ]),
      ],
    );
    return panels.frame(
      panel,
      sidebar,
      [
        header,
        ui.divider(),
        current
          ? ui.slot({
              name: "thread.content",
              id: "thread-" + current.threadId,
              input: { thread: current, project },
            })
          : drafting
            ? ui.slot({
                name: "thread.draft",
                id: "draft",
                input: {
                  project: draftProject,
                  group: draftGroup,
                  projects: snapshot.projects,
                  template: {
                    modelSelection: template?.modelSelection,
                    runtimeMode: template?.runtimeMode,
                  },
                },
              })
            : null,
      ],
      sidebarView.navigation(snapshot, selection, select),
      snooze.dialog({}),
    );
  },
  perfHud(_view, devtools) {
    return developer?.hud?.(devtools) ?? null;
  },
  devtoolsLive() {
    return (developer?.hudVisible?.() ? 1 : 0) | (developer?.menuPerfVisible?.() ? 2 : 0);
  },
};
