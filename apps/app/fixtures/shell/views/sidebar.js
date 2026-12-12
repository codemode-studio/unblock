const {
  anchored,
  virtualList,
  hoverIntent,
  motion,
  box,
  button,
  iconButton,
  row,
  windowDrag,
  col,
  label,
  icon,
  tile,
  item,
  badge,
  disclosure,
  disclosureEnd,
  hideOnHover,
  lead,
  radius,
  slot,
} = require("./view");

const groupInset = 4;
const fixtureNow = Date.parse("2026-12-11T15:00:00.000Z");
const sections = ["pinned", "active", "working", "snoozed", "settled"];
const expanded = new Map();
let expandDefault;

let generation = 0;

function toggle(key, open) {
  expanded.set(key, !open);
  generation++;
}

function expandAll(open) {
  generation++;
  expanded.clear();
  expandDefault = open;
}

function isOpen(key, initial) {
  return expanded.get(key) ?? expandDefault ?? initial;
}

function ageOf(thread) {
  const since = thread.workingSince || thread.settledAt || thread.updatedAt;
  const minutes = Math.floor((fixtureNow - Date.parse(since)) / 60000);
  if (minutes >= 1440) return Math.floor(minutes / 1440) + "d";
  if (minutes >= 60)
    return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  return minutes + "m";
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ordered(rows) {
  return rows.toSorted(
    (a, b) =>
      compare(sections.indexOf(a.section), sections.indexOf(b.section)) ||
      compare(a.orderKey, b.orderKey) ||
      compare(a.threadId, b.threadId),
  );
}

function buckets(entries, key) {
  const result = new Map();
  for (const entry of entries) {
    const id = key(entry);
    if (!result.has(id)) result.set(id, []);
    result.get(id).push(entry);
  }
  return result;
}

function rowList(key, entries, byProject, selection, renderRow) {
  return virtualList({
    key: "rows-" + key,
    scrollY: false,
    shrink: false,
    count: entries.length,
    estimatedRowHeight: 34,
    version: [byProject, generation],
    rowKey: (index) => "entry-" + entries[index].key,
    rowVersions: entries.map((entry) =>
      entry.members
        ? !entry.open && entry.members.some((t) => t.threadId === selection)
        : entry.key === selection,
    ),
    renderRow(index) {
      const entry = entries[index];
      const { card } = entry;
      const first = card && card !== entries[index - 1]?.card;
      const last = card && card !== entries[index + 1]?.card;
      const edge = key === "projects" ? 3 : 1;
      const top = entry.project || first ? edge + 2 : card ? 0 : 1;
      const bottom = last ? edge + 2 : card ? 0 : 1;
      const background = card
        ? box(
            {
              key: first ? "card-" + card : undefined,
              pin: { left: 0, right: 0, top: first ? edge : 0, bottom: last ? edge : 0 },
              clip: true,
            },
            [
              box({
                pin: {
                  left: 0,
                  right: 0,
                  top: first ? 0 : -radius.panel,
                  bottom: last ? 0 : -radius.panel,
                },
                fill: "bg-base",
                radius: radius.panel,
                border: "border-base",
                borderWidth: 0.5,
              }),
            ],
          )
        : null;
      return col({ w: "full", pt: top, pb: bottom }, [
        background,
        renderRow(entry, { top, bottom, inset: card ? groupInset : 0 }),
      ]);
    },
  });
}

function header(key, members, project) {
  const needsYou = members.some((t) => t.needsYou);
  const working = members.some((t) => t.working);
  return { key, members, project, needsYou, working, open: isOpen(key, needsYou || working) };
}

function appendThreads(result, entries, scope, projectCard) {
  const groups = buckets(entries, (t) => (t.group ? "group-" + t.group.id : "row-" + t.threadId));
  groups.forEach((members, key) => {
    let card = projectCard;
    if (members[0].group) {
      const group = header(scope + "-" + key, members);
      card ??= group.key;
      result.push({ ...group, card });
      if (!group.open) return;
    }
    for (const thread of members) result.push({ key: thread.threadId, thread, card });
  });
}

function indexSidebar(snapshot, providers) {
  const rows = ordered(snapshot.rows);
  return {
    ...snapshot,
    drivers: new Map(providers.map((p) => [p.id, p.driver])),
    threads: new Map(rows.map((t) => [t.threadId, t])),
    projectById: new Map(snapshot.projects.map((p) => [p.id, p])),
    bySection: buckets(rows, (t) => t.section),
    projectRows: buckets(
      rows.filter((t) => t.section === "active" || t.section === "working"),
      (t) => t.projectId,
    ),
  };
}

function overlay(snapshot, id) {
  const thread = snapshot.threads.get(id);
  if (!thread) return null;
  const project = snapshot.projectById.get(thread.projectId);
  const driver = snapshot.drivers.get(thread.providerInstanceId);
  return anchored({ anchor: id, side: "right", gap: 4 }, [
    motion(
      {
        origin: { x: 0, y: 0 },
        enter: "fade scale:0.98 spring:0.16",
        exit: "fade scale:0.99 spring:0.11",
      },
      [
        slot({
          name: "sidebar.thread-preview",
          id: "preview-" + id,
          input: { thread, project, driver },
        }),
      ],
    ),
  ]);
}

function render(view, snapshot, layout, selection, select) {
  const body = view.Memo("sidebar-body", [layout, selection, generation], () => {
    const { projectById: projects, bySection, projectRows } = snapshot;
    const byProject = layout === "by-project";

    function drawRow(entry, options) {
      const { key, thread, project, members, needsYou, working, open } = entry;
      if (thread) {
        const selected = selection === key;
        const input = {
          thread,
          project: projects.get(thread.projectId),
          driver: snapshot.drivers.get(thread.providerInstanceId),
          selected,
          age: ageOf(thread),
          byProject,
        };
        return item(
          key,
          thread.title,
          selected,
          () => select(key),
          [slot({ name: "sidebar.thread-row", id: key, input })],
          { ...options, preview: true },
        );
      }
      const selected = !open && members.some((t) => t.threadId === selection);
      const urgent = needsYou
        ? icon("attention", "status-warning", 13)
        : working
          ? icon("working", "text-interactive", 11)
          : null;
      if (!project) {
        const title = members[0].group.name;
        return item(
          key,
          title,
          selected,
          () => toggle(key, open),
          [
            lead(icon("group", "icon-base", 14)),
            label(title, "body", { grow: 1, color: "text-strong", weight: 500, truncate: true }),
            urgent ?? label(ageOf(members[0]), "meta"),
            disclosureEnd(members.length, open),
          ],
          options,
        );
      }
      const trailing = row({ w: 44, h: 22, shrink: false, align: "center", justify: "end" }, [
        hideOnHover([
          row({ align: "center", gap: 6 }, [urgent, label(String(members.length), "meta")]),
        ]),
        row(
          {
            pin: { left: 0, right: 0, top: 0, bottom: 0 },
            align: "center",
            justify: "end",
            hoverTransition: 0.075,
            revealOnHover: true,
          },
          [
            iconButton({
              key: "new-" + key,
              title: "New thread in " + project.title,
              symbol: "plus",
              size: 22,
            }),
            iconButton({
              key: "options-" + key,
              title: "Project options",
              symbol: "more",
              size: 22,
            }),
          ],
        ),
      ]);
      return item(
        key,
        project.title,
        selected,
        () => toggle(key, open),
        [
          lead(tile(project, 22)),
          label(project.title, "body", {
            grow: 1,
            truncate: true,
            color: open ? "text-strong" : "text-weak",
          }),
          trailing,
        ],
        options,
      );
    }

    function section(key, entries, title, leading, extra = 0) {
      if (!entries.length && !extra) return null;
      const open = isOpen(key, key !== "snoozed" && key !== "settled");
      const items = [];
      if (open) appendThreads(items, entries, key);
      return col(
        { key: "section-" + key, mb: items.length ? -1 : 0, w: "full", gap: 1, shrink: false },
        [
          disclosure(key, title, entries.length + extra, open, () => toggle(key, open), leading),
          items.length ? rowList(key, items, byProject, selection, drawRow) : null,
        ],
      );
    }

    function shelf(key) {
      const extra = key === "settled" ? snapshot.olderSettled.reduce((n, p) => n + p.count, 0) : 0;
      return section(
        key,
        bySection.get(key) || [],
        key[0].toUpperCase() + key.slice(1),
        key === "snoozed" || key === "settled" ? icon(key, "icon-weak", 13) : null,
        extra,
      );
    }
    const main = [];
    if (byProject) {
      const projectList = [];
      projectRows.forEach((entries, id) => {
        const project = header(id, entries, projects.get(id));
        projectList.push({ ...project, card: project.open ? id : null });
        if (project.open) appendThreads(projectList, entries, id, id);
      });
      main.push(
        col({ key: "projects", w: "full", gap: 1, shrink: false }, [
          row({ w: "full", h: 26, shrink: false, align: "center", gap: 10, px: 10 }, [
            lead(null),
            label("Projects", "section", { grow: 1 }),
            iconButton({ key: "add-project", title: "Add project", symbol: "plus", size: 22 }),
          ]),
          rowList("projects", projectList, byProject, selection, drawRow),
        ]),
      );
    } else main.push(shelf("active"));

    return col(
      {
        w: "full",
        grow: 1,
        minH: 0,
        pt: 12,
        gap: 12,
        scrollY: true,
      },
      [
        hoverIntent({ id: "sidebar-origin", scrollOrigin: true }, [
          col(
            { w: "full", shrink: false, gap: 1 },
            ["Inbox", "Automations", "Machines"].map((name) =>
              item(
                name,
                name,
                selection === name,
                () => select(name),
                [
                  lead(icon(name.toLowerCase())),
                  label(name, "body", {
                    grow: 1,
                    color: selection === name ? "text-strong" : "text-weak",
                  }),
                  name === "Inbox" ? badge(3) : null,
                ],
                { height: 30, top: 0 },
              ),
            ),
          ),
        ]),
        shelf("pinned"),
        ...main,
        box({ grow: 1 }),
        col({ w: "full", shrink: false, gap: 2 }, [
          !byProject && shelf("working"),
          shelf("snoozed"),
          shelf("settled"),
        ]),
      ],
    );
  });
  const titlebar = windowDrag([
    row(
      {
        key: "titlebar",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        pr: 6,
      },
      [
        box({ grow: 1 }),
        iconButton({ key: "search", title: "Search", symbol: "search" }),
        button({
          key: "new-thread",
          title: "New thread",
          symbol: "compose",
          primary: true,
        }),
      ],
    ),
  ]);
  const sidebar = motion(
    {
      enter: "fade spring:0.2",
      exit: "fade spring:0.2",
      shrink: false,
      key: "sidebar",
      w: 280,
      h: "full",
      px: 10,
      pb: 2,
    },
    [titlebar, body],
  );
  return sidebar;
}
module.exports = { indexSidebar, render, expandAll, overlay };
