const ui = require("./view");
const { label, icon, button, radius, tile } = ui;
const sidebarView = require("./sidebar");
let selection;
let showSidebar = true;
let layout = "by-status";

function sample(title, children) {
  return ui.col({ w: "full", gap: 12, shrink: false }, [label(title, "section"), ...children]);
}
function strip(children) {
  return ui.row({ w: "full", align: "center", gap: 18 }, children);
}

module.exports = {
  render(view, snapshot, providers, chrome) {
    const { rows } = snapshot;
    selection ??= rows[0]?.threadId ?? "Inbox";
    const current = rows.find((row) => row.threadId === selection);
    function toggleSidebar() {
      sidebarView.dismissPreview();
      showSidebar = !showSidebar;
    }
    const { sidebar, overlay } = showSidebar
      ? sidebarView.render(
          snapshot,
          layout,
          selection,
          (id) => {
            selection = id;
          },
          { ...chrome, onToggle: toggleSidebar, reducedMotion: view.reducedMotion },
        )
      : {};
    const project = current && snapshot.projects.find((p) => p.id === current.projectId);
    const header = ui.row(
      {
        key: "page-header",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        gap: 8,
        pl: showSidebar ? 20 : chrome.titlebarInset || 12,
        pr: 12,
      },
      [
        showSidebar
          ? null
          : ui.iconButton({
              key: "toggle",
              title: "Show sidebar",
              symbol: "sidebar",
              onPress: toggleSidebar,
            }),
        current
          ? ui.slot({
              name: "thread.header",
              id: "header-" + current.threadId,
              input: { thread: current, project },
            })
          : ui.row({ grow: 1, align: "center", gap: 8 }, [
              icon(selection.toLowerCase(), "icon-base"),
              label(selection, "card"),
            ]),
      ],
    );
    const gallery = ui.col(
      { key: "gallery", w: "full", grow: 1, minH: 0, pad: 32, gap: 26, scrollY: true },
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
              sidebarView.dismissPreview();
              layout = value;
            },
          ),
        ]),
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
            icon("attention", "status-warning", 13),
            label("Needs you"),
            icon("working", "text-interactive", 13),
            label("Working"),
            icon("snoozed"),
            label("Snoozed"),
            icon("settled"),
            label("Settled"),
          ]),
        ]),
        sample("Buttons", [
          strip([
            button({
              key: "expand",
              title: "Expand all sections",
              primary: true,
              onPress() {
                sidebarView.expandAll(true);
              },
              reduced: view.reducedMotion,
            }),
            button({
              key: "collapse",
              title: "Collapse all sections",
              onPress() {
                sidebarView.expandAll(false);
              },
              reduced: view.reducedMotion,
            }),
          ]),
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
              current ? ui.providerIcon(current, providers) : icon(selection.toLowerCase()),
              label(current ? current.title : selection, "body", {
                key: "selected-" + selection,
                color: "text-strong",
                grow: 1,
                truncate: true,
              }),
            ],
          ),
        ]),
      ],
    );
    return ui.row(
      { w: "full", h: "full", fill: "bg-weak", py: 8, pr: 8, pl: showSidebar ? 0 : 8 },
      [
        sidebar,
        ui.col(
          {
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
        overlay,
      ],
    );
  },
};
