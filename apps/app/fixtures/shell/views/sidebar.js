const {
  anchored,
  virtualList,
  fold,
  motion,
  scrollOrigin,
  virtualRows,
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
const navigationHeight = 3 * 30 + 2;
const navigationGap = 12;
const fixtureNow = Date.parse("2026-12-11T15:00:00.000Z");
const sections = ["pinned", "active", "working", "snoozed", "settled"];
const expanded = new Map();
let expandDefault;

let generation = 0;
let opening;
let closing;
let revealTimer;
let revealRevision = 0;

function toggle(key, open) {
  closing = undefined;
  opening = open ? undefined : key;
  expanded.set(key, !open);
  generation++;
}

function expandAll(open) {
  generation++;
  closing = undefined;
  opening = undefined;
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

function buckets(entries, key) {
  const result = new Map();
  for (const entry of entries) {
    const id = key(entry);
    if (!result.has(id)) result.set(id, []);
    result.get(id).push(entry);
  }
  return result;
}

const cardFrame = {
  fill: "bg-base",
  radius: radius.panel,
  border: "border-base",
  borderWidth: 0.5,
};

function cardEnd(edge) {
  if (!edge) return null;
  const r = radius.panel;
  const corner = (side) =>
    box({ pin: { [side]: 0, top: -r - edge }, w: groupInset, h: r, clip: true, fill: "bg-weak" }, [
      box({ ...cardFrame, pin: { [side]: 0, bottom: 0 }, w: r * 2, h: r * 2 }),
    ]);
  return box({ pin: { left: 0, right: 0, top: 0 }, h: 0 }, [
    corner("left"),
    corner("right"),
    box({ pin: { left: 0, right: 0, top: -edge - 2 }, h: edge + 2, clip: true, fill: "bg-weak" }, [
      box({ ...cardFrame, pin: { left: 0, right: 0, bottom: edge }, h: r * 2 }),
    ]),
  ]);
}

function rowList(model, drawRow, switching, expanding) {
  const enter = switching || expanding ? "fade spring:0.1" : "none";
  const { entries, versions } = model;
  return virtualList({
    key: "sidebar-rows",
    scrollY: false,
    shrink: false,
    count: entries.length,
    estimatedRowHeight: 34,
    version: [model.layout, model.revision],
    rowKey: (index) => entries[index].rowKey,
    rowVersions: versions,
    renderRow(index) {
      const entry = entries[index];
      const order = entry.fading ? -1 : switching ? 0 : entry.order;
      const offset = entry.shift ? { y: -entry.shift } : undefined;
      if (entry.spacer)
        return fold(
          { order, fill: switching ? undefined : "bg-weak", h: entry.spacer, w: "full" },
          [],
        );
      const end = cardEnd(entry.cap);
      if (entry.section) {
        const { key, count, open, gap } = entry;
        const leading = key === "snoozed" || key === "settled" ? icon(key, "icon-weak", 13) : null;
        const heading =
          key === "projects"
            ? row({ w: "full", h: 26, shrink: false, align: "center", gap: 10, px: 10 }, [
                lead(null),
                label("Projects", "section", { grow: 1 }),
                iconButton({ key: "add-project", title: "Add project", symbol: "plus", size: 22 }),
              ])
            : disclosure(
                key,
                key[0].toUpperCase() + key.slice(1),
                count,
                open,
                () => toggle(key, open),
                leading,
              );
        return fold(
          {
            focusReturn: "sidebar-rows",
            fill: "bg-weak",
            order,
            offset,
            collapseEnd: entry.end,
            onCollapse:
              open && entry.end > 0
                ? ({ delay, distance }) => {
                    if (!delay) return toggle(key, true);
                    const pending = { key, distance };
                    closing = pending;
                    generation++;
                    setTimeout(() => {
                      if (closing === pending) toggle(key, true);
                    }, delay);
                  }
                : undefined,
            keepOnScreen: key === "projects" ? undefined : key,
            enter,
            exit: "none",
            w: "full",
            pt: gap,
            pb: 1,
          },
          [end, heading],
        );
      }
      const { card, first, last, edge, top, bottom } = entry;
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
                ...cardFrame,
              }),
            ],
          )
        : null;
      return fold(
        {
          focusReturn: "sidebar-rows",
          fill: "bg-weak",
          order,
          contentOffsetY: entry.fading ? -entry.shift : undefined,
          offset: entry.fading ? undefined : offset,
          opacity: entry.fading ? 0 : 1,
          keepOnScreen: entry.members ? entry.key : undefined,
          enter,
          exit: "none",
          w: "full",
          pt: top,
          pb: bottom,
        },
        [end, background, drawRow(entry, { top, bottom, inset: card ? groupInset : 0 })],
      );
    },
  });
}

function header(key, members, project) {
  const needsYou = members.some((t) => t.needsYou);
  const working = members.some((t) => t.working);
  return { key, members, project, needsYou, working, open: isOpen(key, needsYou || working) };
}

function appendThreads(result, entries, scope, order, projectCard) {
  const groups = buckets(
    entries.filter((t) => t.group),
    (t) => t.group.id,
  );
  for (const thread of entries) {
    if (!thread.group) {
      result.push({ order: order++, key: thread.threadId, thread, card: projectCard });
      continue;
    }
    const members = groups.get(thread.group.id);
    if (members[0] !== thread) continue;
    const group = header(scope + "-group-" + thread.group.id, members);
    const card = projectCard ?? group.key;
    result.push({ ...group, card, order });
    if (group.open) {
      for (const member of members)
        result.push({ order, key: member.threadId, thread: member, card });
    }
    order++;
  }
}

function buildList(snapshot, layout, height) {
  const entries = [];
  let order = 1;

  function shelf(key, gap) {
    const rows = snapshot.bySection.get(key) ?? [];
    const extra = key === "settled" ? snapshot.olderSettled.reduce((n, p) => n + p.count, 0) : 0;
    if (!rows.length && !extra) return;
    const open = isOpen(key, key !== "snoozed" && key !== "settled");
    entries.push({ order: order++, key, section: true, open, count: rows.length + extra, gap });
    if (open) appendThreads(entries, rows, key, order);
    order += rows.length;
  }
  shelf("pinned", 0);
  if (layout === "by-project") {
    entries.push({ order: order++, key: "projects", section: true, gap: entries.length ? 12 : 0 });
    snapshot.projectRows.forEach((rows, id) => {
      const project = header(id, rows, snapshot.projectById.get(id));
      entries.push({ ...project, order: order++, card: project.open ? id : null });
      if (project.open) appendThreads(entries, rows, id, order, id);
      order += rows.length;
    });
  } else shelf("active", entries.length ? 12 : 0);
  const bottom = entries.length;
  entries.push({ order: order++, key: "spacer", spacer: 24 });
  if (layout !== "by-project") shelf("working", 0);
  shelf("snoozed", 0);
  shelf("settled", 0);
  const positions = new Map();
  const versions = [];
  let total = 0;
  let inProject = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const previous = entries[i - 1];
    entry.cap =
      previous?.last && previous.card === opening && snapshot.list?.layout === layout
        ? previous.edge
        : 0;
    if (entry.spacer) {
      entry.rowKey = "spacer";
      versions.push(0);
      total += entry.spacer;
      continue;
    }
    if (entry.section) inProject = entry.key === "projects";

    entry.rowKey = (inProject ? "project-row-" : "entry-") + entry.key;
    const first = entry.card && entry.card !== previous?.card;
    const last = entry.card && entry.card !== entries[i + 1]?.card;
    entry.first = first;
    entry.last = last;
    entry.edge = inProject ? 3 : 1;
    entry.top = entry.project || first ? entry.edge + 2 : entry.card ? 0 : 1;
    entry.bottom = last ? entry.edge + 2 : entry.card ? 0 : 1;
    total += entry.section ? 27 + entry.gap : 32 + entry.top + entry.bottom;
    versions.push(
      entry.cap * 256 +
        (entry.open ? 2 : 0) +
        (first ? 4 : 0) +
        (last ? 8 : 0) +
        (entry.gap ?? 0) * 16,
    );
    if (entry.thread) positions.set(entry.key, i);
    else if (entry.members && !entry.open)
      for (const t of entry.members) positions.set(t.threadId, i);
  }
  if (height > total) {
    entries[bottom].spacer += height - total;
    versions[bottom] = entries[bottom].spacer;
  }
  let tail = 0;
  let following = 0;
  for (let i = entries.length - 1; i > bottom; i--) {
    const entry = entries[i];
    if (entry.section) {
      entry.end = height + navigationHeight + navigationGap - following - 28;
      versions[i] += Math.max(0, entry.end) * 1024;
      following = tail + 27;
    }
    tail += entry.section ? 27 : 32 + entry.top + entry.bottom;
  }
  if (closing) {
    const start = entries.findIndex((entry) => entry.key === closing.key);
    let fading = true;
    if (start >= 0) {
      for (let i = start + 1; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.section) fading = false;
        entry.fading = fading;
        entry.shift = closing.distance;
        versions[i] = -(versions[i] + 2);
      }
    }
  }
  return { layout, revision: snapshot.revision, height, generation, entries, positions, versions };
}

function indexSidebar(snapshot, providers) {
  const bySection = buckets(snapshot.rows, (thread) => thread.section);
  const threads = new Map();
  const projectRows = new Map();
  for (const section of sections) {
    const rows = bySection.get(section);
    if (!rows) continue;
    rows.sort((a, b) => compare(a.orderKey, b.orderKey) || compare(a.threadId, b.threadId));
    for (const thread of rows) {
      threads.set(thread.threadId, thread);
      if (section !== "active" && section !== "working") continue;
      let project = projectRows.get(thread.projectId);
      if (!project) {
        project = [];
        projectRows.set(thread.projectId, project);
      }
      project.push(thread);
    }
  }
  return {
    ...snapshot,
    revision: ++generation,
    drivers: new Map(providers.map((p) => [p.id, p.driver])),
    threads,
    projectById: new Map(snapshot.projects.map((p) => [p.id, p])),
    bySection,
    projectRows,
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

function render(view, snapshot, layout, selection, select, sidebarHeight) {
  const height = Math.floor(sidebarHeight - 48 - navigationHeight - 12 - navigationGap - 2);
  const body = view.Memo(
    "sidebar-body",
    [layout, selection, generation, height, revealRevision],
    () => {
      const projects = snapshot.projectById;
      let model = snapshot.list;
      const switching = model && model.layout !== layout;
      const previousCount = model?.entries.length;
      if (
        !model ||
        model.generation !== generation ||
        model.layout !== layout ||
        model.height !== height
      ) {
        model = snapshot.list = buildList(snapshot, layout, height);
      }
      const previous = model.positions.get(model.selection);
      const next = model.positions.get(selection);
      if (previous !== undefined) model.versions[previous] &= ~1;
      if (next !== undefined) model.versions[next] |= 1;
      model.selection = selection;
      const byProject = layout === "by-project";
      const added = model.entries.length - previousCount;
      const screen = Math.ceil((height + navigationHeight) / 32);
      let revealing = false;
      clearTimeout(revealTimer);
      if (!switching && !view.reducedMotion && opening && added > screen) {
        const start = model.entries.findIndex((entry) => entry.key === opening) + 1;
        if (start && start + added < model.entries.length) {
          const visible = (rows) => rows.slice(0, start + screen).concat(rows.slice(start + added));
          model = { ...model, entries: visible(model.entries), versions: visible(model.versions) };
          revealing = true;
          revealTimer = setTimeout(() => {
            revealRevision++;
          }, 140);
        }
      }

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

      return col(
        {
          w: "full",
          grow: 1,
          minH: 0,
          pt: 12,
          gap: navigationGap,
          scrollY: true,
        },
        [
          scrollOrigin([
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
          virtualRows({ revealing, switching, navigate: "adjacentRow" }, [
            rowList(model, drawRow, switching, model.entries.length > previousCount),
          ]),
        ],
      );
    },
  );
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
      fill: "bg-weak",
      directionalFocus: true,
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
