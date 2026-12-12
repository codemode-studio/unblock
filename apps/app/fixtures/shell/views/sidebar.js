const {
  anchored,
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

const cardStyle = {
  w: "full",
  shrink: false,
  pb: 2,
  radius: radius.panel,
  fill: "bg-base",
  border: "border-base",
  borderWidth: 0.5,
};

function reveal(key, children, gap = 0) {
  return motion(
    { key: "rows-" + key, w: "full", shrink: false, gap, enter: "fade spring:0.14", exit: "none" },
    children,
  );
}

function card(key, threads, selection, renderThread, flat, last) {
  const title = threads[0].group.name;
  const needsYou = threads.some((t) => t.needsYou);
  const working = threads.some((t) => t.working);
  const open = isOpen(key, needsYou || working);
  const selected = !open && threads.some((t) => t.threadId === selection);
  const status = needsYou
    ? icon("attention", "status-warning", 13)
    : working
      ? icon("working", "text-interactive", 11)
      : label(ageOf(threads[0]), "meta");
  const header = item(
    key,
    title,
    selected,
    () => toggle(key, open),
    [
      lead(icon("group", "icon-base", 14)),
      label(title, "body", { grow: 1, color: "text-strong", weight: 500, truncate: true }),
      status,
      disclosureEnd(threads.length, open),
    ],
    flat
      ? { inset: groupInset, top: 0, bottom: !open && last ? 3 : 0 }
      : { inset: groupInset, top: 3, bottom: open ? 0 : 3 },
  );
  const members = open
    ? reveal(
        key,
        threads.map((t, index) => renderThread(t, (!flat || last) && index === threads.length - 1)),
      )
    : null;
  if (flat) return [header, members];
  return [col({ ...cardStyle, pt: 2, key: "card-" + key }, [header, members])];
}

function overlay(snapshot, id) {
  const thread = snapshot.rows.find((t) => t.threadId === id);
  if (!thread) return null;
  const project = snapshot.projects.find((p) => p.id === thread.projectId);
  return anchored({ anchor: id, side: "right", gap: 4 }, [
    motion(
      {
        origin: { x: 0, y: 0.5 },
        enter: "fade scale:0.98 spring:0.16",
        exit: "fade scale:0.99 spring:0.11",
      },
      [slot({ name: "sidebar.thread-preview", id: "preview-" + id, input: { thread, project } })],
    ),
  ]);
}

function render(view, snapshot, layout, selection, select) {
  const body = view.Memo("sidebar-body", [layout, selection, generation], () => {
    const projects = new Map(snapshot.projects.map((project) => [project.id, project]));
    const rows = ordered(snapshot.rows);
    const byProject = layout === "by-project";

    function thread(t, lastInCard = false, inCard = !!t.group) {
      const selected = selection === t.threadId;
      const input = {
        thread: t,
        project: projects.get(t.projectId),
        selected,
        age: ageOf(t),
        byProject,
      };
      return item(
        t.threadId,
        t.title,
        selected,
        () => select(t.threadId),
        [slot({ name: "sidebar.thread-row", id: t.threadId, input })],
        {
          ...(inCard ? { inset: groupInset, top: 0, bottom: lastInCard ? 3 : 0 } : {}),
          preview: true,
        },
      );
    }

    function list(entries, scope, inProject = false) {
      const groups = buckets(entries, (t) =>
        t.group ? "group-" + t.group.id : "row-" + t.threadId,
      );
      const result = [];
      let remaining = groups.size;
      groups.forEach((members, key) => {
        const last = --remaining === 0 && inProject;
        if (members[0].group) {
          result.push(...card(scope + "-" + key, members, selection, thread, inProject, last));
        } else result.push(thread(members[0], last, inProject));
      });
      return result;
    }

    function projectRow(project, entries) {
      const key = project.id;
      const needsYou = entries.some((t) => t.needsYou);
      const working = entries.some((t) => t.working);
      const open = isOpen(key, needsYou || working);
      const selected = !open && entries.some((t) => t.threadId === selection);
      const urgent = needsYou
        ? icon("attention", "status-warning", 13)
        : working
          ? icon("working", "text-interactive", 11)
          : null;
      const trailing = row({ w: 44, h: 22, shrink: false, align: "center", justify: "end" }, [
        hideOnHover([
          row({ align: "center", gap: 6 }, [urgent, label(String(entries.length), "meta")]),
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
      const head = item(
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
        open ? { inset: groupInset, top: 1, bottom: 0 } : {},
      );
      return col({ w: "full", shrink: false, ...(open ? cardStyle : {}), key: "card-" + key }, [
        head,
        open ? reveal(key, list(entries, key, true)) : null,
      ]);
    }

    function section(key, entries, title, leading, extra = 0) {
      if (!entries.length && !extra) return null;
      const open = isOpen(key, key !== "snoozed" && key !== "settled");
      return col({ key: "section-" + key, w: "full", gap: 2, shrink: false }, [
        disclosure(key, title, entries.length + extra, open, () => toggle(key, open), leading),
        open ? reveal(key, list(entries, key), 2) : null,
      ]);
    }

    const bySection = buckets(rows, (t) => t.section);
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
      const visible = rows.filter((t) => t.section === "active" || t.section === "working");
      const projectList = [];
      buckets(visible, (t) => t.projectId).forEach((entries, id) => {
        projectList.push(projectRow(projects.get(id), entries));
      });
      main.push(
        col({ key: "projects", w: "full", gap: 2, shrink: false }, [
          row({ w: "full", h: 26, shrink: false, align: "center", gap: 10, px: 10 }, [
            lead(null),
            label("Projects", "section", { grow: 1 }),
            iconButton({ key: "add-project", title: "Add project", symbol: "plus", size: 22 }),
          ]),
          ...projectList,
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
    { enter: "fade spring:0.18", exit: "none", key: "sidebar", w: 280, h: "full", px: 10, pb: 2 },
    [titlebar, body],
  );
  return sidebar;
}
module.exports = { render, expandAll, overlay };
