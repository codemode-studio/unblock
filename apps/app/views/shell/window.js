const ui = require("./view");
const { label, icon, button, radius } = ui;
const panels = require("./panel");
const sidebarView = require("./sidebar");
let snapshot = sidebarView.indexSidebar({ rows: [], projects: [], olderSettled: [] }, []);
let source;
const applied = new Map();
let selection;
let lastThread = null;
let showSidebar = true;
let layout = "by-status";

function select(id, sidebarVisible = showSidebar) {
  selection = id;
  showSidebar = sidebarVisible;
}

function grouping() {
  return ui.segments(
    [
      { key: "by-status", title: "By status" },
      { key: "by-project", title: "By project" },
    ],
    layout,
    (value) => {
      layout = value;
    },
  );
}

module.exports = {
  select,
  openPanel: panels.open,
  get selection() {
    return selection;
  },
  initialize(data, agents, bots, spaces, now, previews) {
    source = { data, agents, bots, spaces, now, previews };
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
    for (const [threadId, { openPanel, panelTitle, ...fields }] of Object.entries(patches)) {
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
    const order = snapshot.list.focusOrder;
    const index = order.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    return order[index + direction]?.target ?? null;
  },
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
        ? ui.avatar(bot.name, bot.avatar.color, size)
        : icon(drafting ? "compose" : selection.toLowerCase());
    const title = bot ? bot.name : drafting ? "New thread" : selection;
    function toggleSidebar() {
      if (panel.visible && chrome.width < 1080) {
        panels.hide(selection);
        showSidebar = true;
      } else showSidebar = !showSidebar;
    }
    const project = current && snapshot.projectById.get(current.projectId);
    const panel = panels.layout(
      current,
      project,
      chrome,
      showSidebar,
      source?.previews?.[project?.id],
      snapshot.projects,
    );
    const sidebar = panel.sidebar
      ? sidebarView.render(
          snapshot,
          layout,
          selection,
          select,
          chrome.height - 16,
          view.reducedMotion,
          (patches) => module.exports.patch(patches),
        )
      : null;
    const toggleLeft = chrome.titlebarInset ? chrome.titlebarInset + 8 : 14;
    const header = ui.row(
      {
        key: "page-header",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        gap: 8,
        pl: panel.sidebar ? 20 : toggleLeft + 28,
        pr: current && !panel.visible ? panels.toggleInset : 12,
      },
      [
        current
          ? ui.slot({
              name: "thread.header",
              id: "header-" + current.threadId,
              input: {
                thread: current,
                project,
                projects: snapshot.projects,
                compact: panel.compact,
              },
            })
          : ui.row({ enter: "none", exit: "none", grow: 1, align: "center", gap: 8 }, [
              glyph(20),
              label(title, "card"),
            ]),
      ],
    );
    return ui.row({ w: "full", h: "full", fill: "bg-weak", py: 8, pr: 8 }, [
      ui.motion(
        {
          key: "sidebar-clip",
          w: panel.sidebar ? 280 : 8,
          h: "full",
          shrink: false,
          moveFrame: true,
          clip: true,
        },
        [sidebar],
      ),
      panel.full
        ? null
        : ui.motion(
            {
              ...panel.motion,
              instantEntrances: true,
              key: "page",
              grow: 1,
              minW: 0,
              h: "full",
              fill: "bg-base",
              radius: radius.panel,
              shadow: "raised",
            },
            [
              header,
              ui.box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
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
                          modelSelection: template.modelSelection,
                          runtimeMode: template.runtimeMode,
                        },
                      },
                    })
                  : selection === "Inbox"
                    ? ui.row(
                        { key: "sidebar-controls", w: "full", pad: 16, gap: 8, align: "center" },
                        [
                          grouping(),
                          ui.box({ grow: 1 }),
                          button({
                            key: "expand",
                            title: "Expand all",
                            onPress: () => sidebarView.expandAll(true),
                          }),
                          button({
                            key: "collapse",
                            title: "Collapse all",
                            onPress: () => sidebarView.expandAll(false),
                          }),
                        ],
                      )
                    : null,
            ],
          ),
      panel.divider,
      panel.frame,
      panel.toggleButton,
      panel.full
        ? null
        : ui.row({ raise: true, pin: { left: toggleLeft, top: 18 } }, [
            ui.iconButton({
              key: "toggle",
              title: panel.sidebar ? "Hide sidebar" : "Show sidebar",
              symbol: "sidebar",
              onPress: toggleSidebar,
            }),
          ]),
    ]);
  },
};
