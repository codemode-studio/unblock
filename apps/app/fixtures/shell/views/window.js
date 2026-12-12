const ui = require("./view");
const { label, icon, button, radius, tile } = ui;
const sidebarView = require("./sidebar");
let snapshot = sidebarView.indexSidebar({ rows: [], projects: [], olderSettled: [] }, []);
let selection;
let showSidebar = true;
let closing;
let layout = "by-status";

function sample(title, children) {
  return ui.col({ w: "full", gap: 12, shrink: false }, [label(title, "section"), ...children]);
}
function strip(children, gap = 16) {
  return ui.row({ w: "full", align: "center", gap }, children);
}

module.exports = {
  initialize(data, agents) {
    snapshot = sidebarView.indexSidebar(data, agents);
  },
  adjacentRow(id, direction) {
    const entries = snapshot.list.entries;
    let index = entries.findIndex((entry) => entry.key === id);
    if (index < 0) return null;
    do {
      index += direction;
    } while (entries[index]?.spacer || entries[index]?.key === "projects");
    return entries[index]?.rowKey ?? null;
  },
  overlay(view, id) {
    return sidebarView.overlay(snapshot, id);
  },
  render(view, chrome) {
    selection ??= snapshot.rows[0]?.threadId ?? "Inbox";
    const current = snapshot.threads.get(selection);
    function toggleSidebar() {
      showSidebar = !showSidebar;
      clearTimeout(closing);
      closing =
        !showSidebar && view.reducedMotion
          ? setTimeout(() => {
              closing = undefined;
            }, 150)
          : undefined;
    }
    const sidebar = showSidebar
      ? sidebarView.render(
          view,
          snapshot,
          layout,
          selection,
          (id) => {
            selection = id;
          },
          chrome.height - 16,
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
        pl: showSidebar || closing ? 20 : toggleLeft + 28,
        pr: 12,
      },
      [
        current
          ? ui.slot({
              name: "thread.header",
              id: "header-" + current.threadId,
              input: { thread: current, project },
            })
          : ui.row({ enter: "none", exit: "none", grow: 1, align: "center", gap: 8 }, [
              icon(selection.toLowerCase(), "icon-base"),
              label(selection, "card"),
            ]),
      ],
    );
    const gallery = ui.col(
      { key: "gallery", w: "full", grow: 1, minH: 0, pad: 32, gap: 24, scrollY: true },
      [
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
                  : icon(selection.toLowerCase()),
                label(current ? current.title : selection, "body", {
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
      ],
    );
    return ui.row({ w: "full", h: "full", fill: "bg-weak", py: 8, pr: 8 }, [
      ui.motion(
        {
          key: "sidebar-clip",
          w: showSidebar || closing ? 280 : 8,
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
        [header, ui.box({ w: "full", h: 1, shrink: false, fill: "border-weak" }), gallery],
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
