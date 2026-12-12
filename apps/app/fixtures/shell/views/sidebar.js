const {
  anchored,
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
  radius,
  slot,
} = require("./view");

const groupInset = 4;
const fixtureNow = Date.parse("2026-12-11T15:00:00.000Z");
const sections = ["pinned", "active", "working", "snoozed", "settled"];
const expanded = new Map();
let expandDefault;

let hovered;
let preview;
let timer;

function hover(id, entered) {
  if (!entered && id !== hovered) return;
  clearTimeout(timer);
  hovered = entered ? id : undefined;
  if (!entered) {
    timer = setTimeout(() => {
      preview = undefined;
    }, 80);
  } else if (preview) {
    preview = id;
  } else {
    timer = setTimeout(() => {
      preview = id;
    }, 350);
  }
}

function dismissPreview() {
  clearTimeout(timer);
  hovered = undefined;
  preview = undefined;
}

function expandAll(open) {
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

function card(key, threads, selection, renderThread) {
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
  return col(
    {
      w: "full",
      shrink: false,
      key: "card-" + key,
      py: 2,
      radius: radius.xl,
      fill: "bg-base",
      border: "border-base",
      borderWidth: 0.5,
    },
    [
      item(
        key,
        title,
        selected,
        () => expanded.set(key, !open),
        [
          icon("group", "icon-base", 14),
          label(title, "body", { grow: 1, color: "text-strong", weight: 500, truncate: true }),
          status,
          disclosureEnd(threads.length, open),
        ],
        { inset: groupInset, top: 3, bottom: open ? 0 : 3 },
      ),
      ...(open ? threads.map((t, index) => renderThread(t, index === threads.length - 1)) : []),
    ],
  );
}

function render(snapshot, layout, selection, select, chrome) {
  let overlay;
  const projects = new Map(snapshot.projects.map((project) => [project.id, project]));
  const rows = ordered(snapshot.rows);
  const byProject = layout === "by-project";

  function thread(t, lastInGroup = false) {
    const selected = selection === t.threadId;
    const input = {
      thread: t,
      project: projects.get(t.projectId),
      selected,
      age: ageOf(t),
      byProject,
    };
    const inset = t.group ? groupInset : 0;
    if (preview === t.threadId && hovered === preview) {
      overlay = anchored({ anchor: t.threadId, side: "right", gap: 4 }, [
        slot({
          name: "sidebar.thread-preview",
          id: "preview-" + t.threadId,
          input,
        }),
      ]);
    }
    return item(
      t.threadId,
      t.title,
      selected,
      () => {
        dismissPreview();
        select(t.threadId);
      },
      [slot({ name: "sidebar.thread-row", id: t.threadId, input })],
      {
        inset,
        ...(t.group ? { top: 0, bottom: lastInGroup ? 3 : 0 } : {}),
        onHover: (event) => hover(t.threadId, event.entered),
      },
    );
  }

  function list(entries, scope) {
    const groups = buckets(entries, (t) => (t.group ? "group-" + t.group.id : "row-" + t.threadId));
    const result = [];
    groups.forEach((members, key) => {
      result.push(
        members[0].group ? card(scope + "-" + key, members, selection, thread) : thread(members[0]),
      );
    });
    return result;
  }

  function section(key, entries, title, leading, extra = 0) {
    if (!entries.length && !extra) return null;
    const open = isOpen(key, key !== "snoozed" && key !== "settled");
    return col({ key: "section-" + key, w: "full", gap: 2, shrink: false }, [
      disclosure(key, title, entries.length + extra, open, () => expanded.set(key, !open), leading),
      ...(open ? list(entries, key) : []),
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
    buckets(visible, (t) => t.projectId).forEach((entries, id) => {
      const project = projects.get(id);
      main.push(section(id, entries, project.title, tile(project.title)));
    });
  } else main.push(shelf("active"));

  const titlebar = windowDrag([
    row(
      {
        key: "titlebar",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        gap: 8,
        pl: chrome.titlebarInset > 0 ? chrome.titlebarInset - 2 : 4,
        pr: 6,
      },
      [
        iconButton({
          key: "toggle",
          title: "Hide sidebar",
          symbol: "sidebar",
          onPress: chrome.onToggle,
        }),
        box({ grow: 1 }),
        iconButton({ key: "search", title: "Search", symbol: "search" }),
        button({
          key: "new-thread",
          title: "New thread",
          symbol: "compose",
          primary: true,
          reduced: chrome.reducedMotion,
        }),
      ],
    ),
  ]);
  const body = col(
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
              icon(name.toLowerCase()),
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
  const sidebar = col({ key: "sidebar", w: 280, h: "full", px: 10, pb: 2 }, [titlebar, body]);
  return { sidebar, overlay };
}
module.exports = { render, expandAll, dismissPreview };
