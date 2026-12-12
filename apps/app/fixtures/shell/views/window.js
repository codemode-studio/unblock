const ui = require("./view");
const { label, icon, item, disclosure, button, radius } = ui;
const colors = ["accent", "warning", "info", "success", "danger", "textMuted"];
const sections = ["pinned", "active", "working", "snoozed", "settled"];
const expanded = { pinned: true, active: true, working: true };
let selection;
let showSidebar = true;

function ageOf(row) {
  const minutes =
    (Date.parse("2026-12-11T15:00:00.000Z") -
      Date.parse(row.workingSince || row.settledAt || row.updatedAt)) /
    60000;
  if (minutes >= 1440) return Math.floor(minutes / 1440) + "d";
  if (minutes >= 60)
    return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  return minutes + "m";
}

function thread(row, projects) {
  const index = projects.findIndex((p) => p.id === row.projectId);
  const selected = selection === row.threadId;
  return item(
    row.threadId,
    row.title,
    selected,
    () => {
      selection = row.threadId;
    },
    [
      ui.slot({
        name: "sidebar.thread-row",
        id: row.threadId,
        input: {
          thread: row,
          project: projects[index],
          color: colors[index % colors.length],
          selected,
          age: ageOf(row),
        },
      }),
    ],
  );
}

function group(section, { rows, projects, olderSettled }) {
  const entries = rows.filter((row) => row.section === section);
  const extra =
    section === "settled" ? olderSettled.reduce((total, entry) => total + entry.count, 0) : 0;
  if (!entries.length && !extra) return null;
  const leading =
    section === "snoozed" || section === "settled" ? icon(section, "textFaint", 13) : null;
  return ui.col({ w: "full", shrink: false }, [
    disclosure(
      section,
      section[0].toUpperCase() + section.slice(1),
      entries.length + extra,
      expanded[section],
      () => {
        expanded[section] = !expanded[section];
      },
      leading,
    ),
    ...(expanded[section] ? entries.map((row) => thread(row, projects)) : []),
  ]);
}

function sample(title, children) {
  return ui.col({ w: "full", gap: 12, shrink: false }, [label(title, "section"), ...children]);
}
function strip(children) {
  return ui.row({ w: "full", align: "center", gap: 18 }, children);
}

module.exports = {
  render(view, sidebar) {
    const { rows } = sidebar;
    selection ??= rows[0].threadId;
    const current = rows.find((row) => row.threadId === selection);
    return ui.row({ w: "full", h: "full", fill: "bgDeep", py: 8, pr: 8 }, [
      showSidebar &&
        ui.col({ w: 280, h: "full", px: 10, pt: 16, gap: 12, scrollY: true }, [
          ui.col(
            { w: "full", shrink: false },
            ["Inbox", "Automations", "Machines"].map((name) =>
              item(
                name,
                name,
                selection === name,
                () => {
                  selection = name;
                },
                [
                  icon(name.toLowerCase()),
                  label(name, "body", {
                    grow: 1,
                    color: selection === name ? "text" : "textMuted",
                  }),
                  name === "Inbox" ? ui.badge(3) : null,
                ],
              ),
            ),
          ),
          ...sections.map((section) => group(section, sidebar)),
        ]),
      ui.col(
        {
          grow: 1,
          h: "full",
          fill: "bgBase",
          radius: radius.panel,
          pad: 32,
          shadow: "raised",
          gap: 26,
          scrollY: true,
        },
        [
          strip([
            button({
              key: "toggle",
              title: "Toggle sidebar",
              symbol: "sidebar",
              selected: showSidebar,
              primary: showSidebar,
              onPress() {
                showSidebar = !showSidebar;
              },
              reduced: view.reducedMotion,
            }),
            label("Sidebar components", "title"),
          ]),
          sample("Type", [
            strip([label("Thread title"), label("Section", "section"), label("12m", "meta")]),
          ]),
          sample("Surfaces", [
            strip(
              ["bgDeep", "bgBase", "layer1", "layer2", "layer3"].map((name) =>
                ui.col({ grow: 1, gap: 8 }, [
                  ui.box({
                    w: "full",
                    h: 48,
                    fill: name,
                    radius: radius.lg,
                    border: "borderMuted",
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
                "inbox",
                "automations",
                "machines",
                "snoozed",
                "settled",
                "claude",
              ].map((name) => icon(name)),
            ),
          ]),
          sample("Thread states", [
            strip([
              icon("attention", "warning", 13),
              label("Needs you"),
              icon("working", "accent", 13),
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
                  for (const key of sections) expanded[key] = true;
                },
                reduced: view.reducedMotion,
              }),
              button({
                key: "collapse",
                title: "Collapse all sections",
                onPress() {
                  for (const key of sections) expanded[key] = false;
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
                fill: "layer1",
                radius: radius.lg,
                shadow: "raised",
                px: 14,
                h: 44,
              },
              [
                icon(current ? "claude" : selection.toLowerCase()),
                label(current ? current.title : selection, "body", {
                  key: "selected-" + selection,
                  color: "text",
                  grow: 1,
                  truncate: true,
                }),
              ],
            ),
          ]),
        ],
      ),
    ]);
  },
};
