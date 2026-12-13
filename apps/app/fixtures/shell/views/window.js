const ui = require("./view");
const { label, icon, button, radius, tile } = ui;
const sidebarView = require("./sidebar");
let snapshot = sidebarView.indexSidebar({ rows: [], projects: [], olderSettled: [] }, []);
let source;
const applied = new Map();
let selection;
let lastThread = null;
let showSidebar = true;
let layout = "by-status";

function sample(title, children) {
  return ui.col({ w: "full", gap: 12, shrink: false }, [label(title, "section"), ...children]);
}
function strip(children, gap = 16) {
  return ui.row({ w: "full", align: "center", gap }, children);
}

module.exports = {
  initialize(data, agents, bots, spaces) {
    source = { data, agents, bots, spaces };
    snapshot = sidebarView.indexSidebar(data, agents, bots, spaces);
  },
  patch(patches) {
    if (patches[selection]?.deleted) {
      const order = snapshot.list.focusOrder
        .map((entry) => entry.id)
        .filter((id) => snapshot.threads.has(id));
      const index = order.indexOf(selection);
      selection = order[index + 1] ?? order[index - 1] ?? "Inbox";
    }
    for (const [threadId, fields] of Object.entries(patches)) {
      if (fields.created && !applied.has(threadId) && selection.startsWith("new"))
        selection = threadId;
      applied.set(threadId, { ...applied.get(threadId), ...fields });
    }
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
      showSidebar = !showSidebar;
    }
    const sidebar = showSidebar
      ? sidebarView.render(
          snapshot,
          layout,
          selection,
          (id) => {
            selection = id;
          },
          chrome.height - 16,
          view.reducedMotion,
          (patches) => module.exports.patch(patches),
        )
      : null;
    const project = current && snapshot.projectById.get(current.projectId);
    const toggleLeft = chrome.titlebarInset ? chrome.titlebarInset + 8 : 14;
    const header = ui.row(
      {
        key: "page-header",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        gap: 8,
        pl: showSidebar ? 20 : toggleLeft + 28,
        pr: 12,
      },
      [
        current
          ? ui.slot({
              name: "thread.header",
              id: "header-" + current.threadId,
              input: { thread: current, project, projects: snapshot.projects },
            })
          : ui.row({ enter: "none", exit: "none", grow: 1, align: "center", gap: 8 }, [
              glyph(20),
              label(title, "card"),
            ]),
      ],
    );
    const gallery = () =>
      ui.col({ key: "gallery", w: "full", grow: 1, minH: 0, pad: 32, gap: 24, scrollY: true }, [
        strip([
          label("Sidebar components", "title", { grow: 1 }),
          ui.segments(
            [
              { key: "by-status", title: "By status" },
              { key: "by-project", title: "By project" },
            ],
            layout,
            (value) => {
              layout = value;
            },
          ),
        ]),
        ui.col({ key: "samples", shrink: false, w: "full", gap: 24 }, [
          sample("Type", [
            strip([label("Thread title"), label("Section", "section"), label("12m", "meta")]),
          ]),
          sample("Surfaces", [
            strip(
              [
                "bg-weak",
                "bg-base",
                "surface-1",
                "surface-2",
                "surface-3",
                "surface-4",
                "surface-floating",
              ].map((name) =>
                ui.col({ grow: 1, gap: 8 }, [
                  ui.box({
                    w: "full",
                    h: 48,
                    fill: name,
                    radius: radius.lg,
                    border: "border-weak",
                    borderWidth: 1,
                  }),
                  label(name, "meta"),
                ]),
              ),
              8,
            ),
          ]),
          sample("Icons", [
            strip(
              [
                "sidebar",
                "search",
                "compose",
                "group",
                "inbox",
                "automations",
                "machines",
                "snoozed",
                "settled",
                "claude",
              ].map((name) => icon(name)),
            ),
          ]),
          sample("Project tiles", [
            strip(snapshot.projects.map((entry) => tile(entry, 22))),
            strip(snapshot.projects.map((entry) => tile(entry, 16))),
          ]),
          sample("Thread states", [
            strip([
              ui.row({ align: "center", gap: 8 }, [
                icon("attention", "status-warning", 13),
                label("Needs you"),
              ]),
              ui.row({ align: "center", gap: 8 }, [
                icon("working", "text-interactive", 13, false),
                label("Working"),
              ]),
              ui.row({ align: "center", gap: 8 }, [icon("snoozed"), label("Snoozed")]),
              ui.row({ align: "center", gap: 8 }, [icon("settled"), label("Settled")]),
            ]),
          ]),
          sample("Buttons", [
            strip(
              [
                button({
                  key: "expand",
                  title: "Expand all sections",
                  primary: true,
                  onPress() {
                    sidebarView.expandAll(true);
                  },
                }),
                button({
                  key: "collapse",
                  title: "Collapse all sections",
                  onPress() {
                    sidebarView.expandAll(false);
                  },
                }),
              ],
              8,
            ),
          ]),
          sample("Selection", [
            ui.row(
              {
                w: "full",
                align: "center",
                gap: 10,
                fill: "surface-1",
                radius: radius.lg,
                shadow: "raised",
                px: 14,
                h: 44,
              },
              [
                current
                  ? ui.providerIcon(current, snapshot.drivers.get(current.providerInstanceId))
                  : glyph(16),
                label(current ? current.title : title, "body", {
                  key: "selected-" + selection,
                  enter: "none",
                  exit: "none",
                  color: "text-strong",
                  grow: 1,
                  truncate: true,
                }),
              ],
            ),
          ]),
        ]),
      ]);
    return ui.row({ w: "full", h: "full", fill: "bg-weak", py: 8, pr: 8 }, [
      ui.motion(
        {
          key: "sidebar-clip",
          w: showSidebar ? 280 : 8,
          h: "full",
          shrink: false,
          moveFrame: true,
          clip: true,
        },
        [sidebar],
      ),
      ui.motion(
        {
          moveFrame: true,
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
              : gallery(),
        ],
      ),
      ui.row({ raise: true, pin: { left: toggleLeft, top: 18 } }, [
        ui.iconButton({
          key: "toggle",
          title: showSidebar ? "Hide sidebar" : "Show sidebar",
          symbol: "sidebar",
          onPress: toggleSidebar,
        }),
      ]),
    ]);
  },
};
