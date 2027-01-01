const {
  anchored,
  fold,
  motion,
  scrollOrigin,
  virtualRows,
  box,
  copyText,
  iconButton,
  keycap,
  keymap,
  row,
  windowDrag,
  col,
  label,
  icon,
  tile,
  noProject,
  spaceTile,
  botPortrait,
  item,
  menu,
  menuDivider,
  menuItem,
  menuItems,
  badge,
  disclosure,
  disclosureTitle,
  discardDraft,
  dragHandle,
  hideOnHover,
  hoverActions,
  afterFrame,
  lead,
  shortcuts,
  sidebarHeading,
  slideOf,
  slideRow,
  slot,
  textField,
  threadStatus,
  threadStatusIcon,
  radius,
  sidebarLayout,
  toolbarLayout,
  tooltip,
  trail,
  titlebar: titlebarRow,
} = require("./view");
const developer = require("./developer");
const { threadAge } = require("./time");
const { ask: askSnooze, snoozeItems } = require("./snooze");

const { rowPad } = sidebarLayout;
const cardPad = sidebarLayout.card.pad;
const rowGap = sidebarLayout.gap.status;
const navigationRowHeight = 30;
const navigationRowGap = 4;
const navigationGap = 12;
const footerGap = 12;
const footerPad = 10;
const sections = ["pinned", "active", "working", "snoozed", "settled"];
const sortableSections = new Set(["pinned", "active", "working"]);
const expanded = new Map();
let expandDefault;
let lastLayout;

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

function listsUnderProject(section, layout) {
  return layout === "by-project" && (section === "active" || section === "working");
}

/** The project `thread` is listed under, which the machines that have its repository share. */
function projectOf({ listedAs }, { projectId, noProject: loose }) {
  return loose ? "no-project" : (listedAs?.get(projectId) ?? projectId);
}

function groupKey(snapshot, thread, layout) {
  const scope = listsUnderProject(thread.section, layout)
    ? projectOf(snapshot, thread)
    : thread.section;
  return scope + "-group-" + thread.group.id;
}

function revealThread(snapshot, thread, layout) {
  if (listsUnderProject(thread.section, layout)) expanded.set(projectOf(snapshot, thread), true);
  if (thread.group) expanded.set(groupKey(snapshot, thread, layout), true);
  generation++;
}

function isOpen(key, initial) {
  return expanded.get(key) ?? expandDefault ?? initial;
}

function shelfOpen(key) {
  return isOpen(key, key !== "snoozed" && key !== "settled");
}

function threadInClosedShelf(snapshot, layout, selection) {
  const thread = snapshot.threads.get(selection);
  if (!thread || listsUnderProject(thread.section, layout) || shelfOpen(thread.section))
    return null;
  return selection;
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
  get radius() {
    return sidebarLayout.card.radius;
  },
  border: "border-base",
  borderWidth: 0.5,
};

function cardLip() {
  return box({ pin: { left: 0, right: 0, bottom: 0 }, h: cardPad, clip: true }, [
    box({ ...cardFrame, pin: { left: 0, right: 0, bottom: 0 }, h: sidebarLayout.card.radius * 2 }),
  ]);
}

function quietStatus(glyph, text, mono) {
  return row({ align: "center", gap: 5, shrink: false }, [
    glyph,
    label(text, mono ? "reference" : "meta"),
  ]);
}

function botStatus(state) {
  switch (state.kind) {
    case "working":
      return trail(
        tooltip({ text: "Working", side: "right" }, [icon("working", "text-interactive", 14)]),
      );
    case "needsYou":
      return trail(
        tooltip({ text: "Needs attention", side: "right" }, [
          icon("attention", "status-warning", 14),
        ]),
      );
    case "moving":
      return trail(tooltip({ text: "Moving", side: "right" }, [icon("handoff", "icon-weak", 14)]));
    case "watching":
      if (!state.subject) return trail(icon("eye", "icon-weak", 14));
      return quietStatus(icon("eye", "icon-weak", 14, "grid", "text-strong"), state.subject, true);
    case "scheduled":
      if (!state.nextRun) return trail(icon("clock", "icon-weak", 14));
      return quietStatus(icon("clock", "icon-weak", 14, "grid", "text-strong"), state.nextRun);
    default:
      return null;
  }
}

const botSize = sidebarLayout.lead;
const botStep = 22;

function botAvatar(bot, index, selected, onPress) {
  const stacked = index !== undefined;
  const node = motion(
    {
      matched: "bot-avatar-" + bot.id,
      foldPace: true,
      pad: 2,
      m: stacked ? 0 : -2,
      opacity: bot.isAway ? 0.5 : 1,
    },
    [
      botPortrait(bot.name, bot.avatar, botSize, {
        state: bot.state.kind,
        halo: stacked ? 2 : 0,
        working: bot.state.kind === "working",
        needsYou: stacked && bot.state.kind === "needsYou",
      }),
      stacked && selected && !bot.avatar.face
        ? box({
            pin: { left: 1, top: 1, right: 1, bottom: 1 },
            radius: botSize / 2 + 1,
            border: "text-strong",
            borderWidth: 1,
          })
        : null,
    ],
  );
  if (!stacked) return node;
  const name = bot.title ?? bot.name;
  return tooltip({ text: name }, [
    row(
      {
        key: bot.id,
        role: "button",
        label: name,
        focusable: true,
        selected,
        onPress,
        pin: { left: index * botStep - 2, top: -2 },
        radius: botSize / 2 + 2,
        raise: selected,
      },
      [node],
    ),
  ]);
}

function botRow(bot, selected, onPress, options) {
  const title = bot.title ?? bot.name;
  return item(
    bot.id,
    title,
    selected,
    onPress,
    [
      lead(botAvatar(bot)),
      label(title, "body", {
        grow: 1,
        truncate: true,
        color: selected ? "text-strong" : "text-weak",
        hoverGroupColor: "text-strong",
      }),
      botStatus(bot.state),
      bot.isAway ? label("Away", "meta", { shrink: false }) : null,
      bot.machineIcon ? icon(bot.machineIcon, "icon-weak", 14, "grid", "text-strong") : null,
    ],
    options,
  );
}

function botStack(bots, drawBot) {
  const width = (bots.length - 1) * botStep + botSize;
  return row({ h: 32, shrink: false, align: "center", ml: sidebarLayout.inner }, [
    box({ w: width, h: botSize, shrink: false }, bots.map(drawBot).toReversed()),
  ]);
}

function botsHeading({ open, working }, action = null) {
  return sidebarHeading({
    title: "Bots",
    open,
    trailing: !open && working ? label(working + " working", "meta", { tabular: true }) : null,
    end: action,
  });
}

let botDrag = null;
/** The thread being dragged, as `slideOf` reads it. */
let threadDrag = null;
let footerMenu;
let projectMenu = null;
let groupMenu = null;
let groupSub = null;
let settlingHeader = null;
let renamingGroup = null;
let renamingThread = null;
/** A group a thread just started, which is named once its row says it is there. */
let startedGroup = null;
let rowSnoozeMenu = null;
let hoveredThread = null;
let threadMenu = null;
let threadMenuToken = 0;
const pinnedProjects = new Set();
const snoozedFrom = new Map();

function closeMenu() {
  const closed = groupMenu?.key ?? projectMenu;
  if (closed) settlingHeader = closed;
  projectMenu = null;
  groupMenu = null;
  groupSub = null;
  rowSnoozeMenu = null;
  threadMenu = null;
}

function closeThreadMenu(token) {
  if (!threadMenu) return;
  if (token === undefined || threadMenu.token === token) threadMenu = null;
}

function startRenameThread(threadId) {
  closeMenu();
  renamingGroup = null;
  renamingThread = threadId;
}

function startRenameGroup(threadId, groupId) {
  closeGroup();
  startedGroup = { threadId, groupId };
}

function nameStartedGroup(snapshot, layout) {
  if (!startedGroup) return;
  const thread = snapshot.threads.get(startedGroup.threadId);
  if (thread?.group?.id !== startedGroup.groupId) return;
  startedGroup = null;
  if (!listsUnderProject(thread.section, layout)) expanded.set(thread.section, true);
  revealThread(snapshot, thread, layout);
  renamingGroup = { key: groupKey(snapshot, thread, layout), members: [thread] };
}

/** The groups a thread can move to: those with threads on its own machine. */
function groupsFor(snapshot, thread) {
  const groups = new Map();
  for (const { group, machine } of snapshot.threads.values())
    if (group && machine === thread.machine) groups.set(group.id, group);
  return [...groups.values()];
}

function waitsOnYou(thread) {
  return ["approval", "input", "request"].includes(thread.needsYou);
}

function each(members, fields) {
  return Object.fromEntries(members.map((thread) => [thread.threadId, fields(thread)]));
}

function closeGroup() {
  closeMenu();
  renamingGroup = null;
  renamingThread = null;
}

function groupSnoozeOption(members, live, edit, option, act) {
  const editing = members.some(({ threadId }) => live?.threadEdits.get(threadId)?.key);
  if (!members.every((thread) => thread.section === "snoozed"))
    return option({
      key: "group-snooze",
      symbol: "snoozed",
      title: "Snooze group",
      submenu: "snooze",
      disabled: editing || members.some(waitsOnYou),
    });
  return option({
    key: "group-wake",
    symbol: "snoozed",
    title: "Wake group",
    disabled: editing,
    onPress: act(() => {
      if (live) {
        for (const { threadId } of members) live.invokeThread(threadId, "threads.unsnooze");
        return;
      }
      edit(
        each(members, (thread) => ({
          section: snoozedFrom.get(thread.threadId) ?? "active",
          wakesAt: null,
        })),
      );
    }),
  });
}

function demoGroupActions(members, edit, option, act) {
  const pinned = members.every((thread) => thread.section === "pinned");
  const busy = members.some((thread) => thread.working || thread.needsYou);
  return {
    pin: option({
      key: "group-pin",
      symbol: "pin",
      title: pinned ? "Unpin group" : "Pin group",
      onPress: act(() => edit(each(members, () => ({ section: pinned ? "active" : "pinned" })))),
    }),
    settle: option({
      key: "group-settle",
      symbol: "settled",
      title: "Settle group",
      onPress: busy ? undefined : act(() => edit(each(members, () => ({ section: "settled" })))),
    }),
  };
}

function changeGroup(members, name, live, edit) {
  const group = members[0].group;
  if (live) live.editGroup(group, name);
  else edit(each(members, () => ({ group: name === null ? null : { ...group, name } })));
}

function groupOptions({ key, members }, select, edit, live) {
  const first = members[0];
  const disabled = !!live?.groupEdits.get(first.group.id)?.key;
  const act = (run) => () => {
    closeMenu();
    run();
  };
  const option = menuItems(groupSub, (next) => (groupSub = next));
  const demo = live ? null : demoGroupActions(members, edit, option, act);
  return anchored(
    { anchor: "options-" + key, side: "bottom", align: "end", gap: 4, onDismiss: closeMenu },
    [
      menu({ key: "group-options-menu", width: 220, label: "Group options" }, [
        !first.machine &&
          option({
            key: "group-new-thread",
            symbol: "compose",
            title: "New thread in group",
            disabled,
            onPress: act(() => {
              if (live) select("new", null, first);
              else select("new:" + first.projectId + "/" + first.group.id);
            }),
          }),
        menuDivider(),
        demo?.pin,
        groupSnoozeOption(members, live, edit, option, act),
        demo?.settle,
        menuDivider(),
        option({
          key: "group-rename",
          disabled,
          symbol: "rename",
          title: "Rename group",
          onPress: act(() => {
            renamingGroup = { key, members };
          }),
        }),
        option({
          key: "group-ungroup",
          disabled,
          symbol: "group",
          title: "Ungroup threads",
          onPress: act(() => changeGroup(members, null, live, edit)),
        }),
      ]),
    ],
  );
}

function snoozeThreads(members, until, live, edit) {
  if (live) {
    for (const { threadId } of members) live.invokeThread(threadId, "threads.snooze", { until });
    return;
  }
  for (const thread of members) snoozedFrom.set(thread.threadId, thread.section);
  edit(each(members, () => ({ section: "snoozed", wakesAt: until })));
}

function snoozeChoices(key, focusReturn, members, snapshot, live, edit) {
  const now = live ? Date.now : () => snapshot.now;
  const snooze = (until) => snoozeThreads(members, until, live, edit);
  return snoozeItems(key, {
    now,
    options: snapshot.snoozePresets,
    snooze(until) {
      closeMenu();
      snooze(until);
    },
    custom() {
      closeMenu();
      askSnooze({ now, focusReturn, snooze });
    },
  });
}

function groupSnooze({ key, members }, snapshot, live, edit) {
  return anchored(
    {
      anchor: "group-snooze",
      side: "right",
      align: "start",
      gap: 4,
      onClose: () => (groupSub = null),
    },
    [
      menu(
        { key: "group-snooze-menu", width: 220, label: "Snooze group" },
        snoozeChoices("group-snooze-", "options-" + key, members, snapshot, live, edit),
      ),
    ],
  );
}

function threadQuickActions(thread, live, edit, held) {
  const threadId = thread.threadId;
  const snoozed = thread.section === "snoozed";
  const settled = thread.section === "settled";
  const busy = live ? !live.connected || !!live.threadEdits?.get(threadId)?.key : false;
  const canSnooze = !busy && (snoozed || !waitsOnYou(thread));
  const canSettle = !busy && (settled || (!thread.working && !waitsOnYou(thread)));
  return row(
    {
      key: "thread-actions-" + threadId,
      align: "center",
      gap: toolbarLayout.gap,
      shrink: false,
    },
    [
      iconButton({
        key: "thread-snooze-" + threadId,
        title: snoozed ? "Wake thread" : "Snooze",
        symbol: "clock",
        size: 22,
        iconSize: 14,
        pressed: held,
        focusable: false,
        hover: canSnooze ? "surface-hover" : undefined,
        color: canSnooze ? (held ? "icon-strong" : "icon-weak") : "icon-weaker",
        onPress: !canSnooze
          ? undefined
          : () => {
              if (snoozed) {
                closeMenu();
                if (live) live.invokeThread(threadId, "threads.unsnooze");
                else
                  edit({
                    [threadId]: {
                      section: snoozedFrom.get(threadId) ?? "active",
                      wakesAt: null,
                    },
                  });
                return;
              }
              projectMenu = null;
              groupMenu = null;
              groupSub = null;
              threadMenu = null;
              rowSnoozeMenu = rowSnoozeMenu === threadId ? null : threadId;
            },
      }),
      tooltip({ text: settled ? "Unsettle thread" : "Settle thread" }, [
        row(
          {
            key: "thread-settle-" + threadId,
            role: "button",
            label: settled ? "Unsettle" : "Settle",
            ...(canSettle
              ? {
                  hoverGroup: true,
                  hoverTransition: 0.075,
                  onPress: () => {
                    closeMenu();
                    if (live)
                      live.invokeThread(threadId, settled ? "threads.unsettle" : "threads.settle");
                    else edit({ [threadId]: { section: settled ? "active" : "settled" } });
                  },
                }
              : { disabled: true }),
            h: 22,
            gap: 4,
            align: "center",
            shrink: false,
          },
          [
            canSettle
              ? box({
                  pin: { left: -4, right: -4, top: 0, bottom: 0 },
                  radius: radius.lg,
                  fill: "surface-hover",
                  revealOnHover: true,
                  hoverTransition: 0.075,
                })
              : null,
            icon("done", canSettle ? "icon-weak" : "icon-weaker", 12),
            label(settled ? "Unsettle" : "Settle", "meta", {
              shrink: false,
              color: canSettle ? "text-weak" : "text-weaker",
            }),
          ],
        ),
      ]),
    ],
  );
}

function rowSnoozePopover(thread, snapshot, live, edit) {
  const { threadId } = thread;
  return anchored(
    {
      anchor: "thread-snooze-" + threadId,
      focusReturn: threadId,
      side: "bottom",
      align: "end",
      gap: 4,
      onDismiss: closeMenu,
    },
    [
      menu(
        { key: "thread-snooze-menu", width: 220, label: "Snooze" },
        snoozeChoices("thread-snooze-time-", threadId, [thread], snapshot, live, edit),
      ),
    ],
  );
}

function projectOptions(project, select, live) {
  const pinned = live ? !!project.pinnedAt : pinnedProjects.has(project.id);
  return anchored(
    {
      anchor: "options-" + projectMenu,
      side: "bottom",
      align: "end",
      gap: 4,
      onDismiss: closeMenu,
    },
    [
      menu({ key: "project-options-menu", width: 220, label: "Project options" }, [
        menuItem({
          key: "project-new-thread",
          symbol: "compose",
          title: "New thread",
          onPress: () => {
            closeMenu();
            if (live) select("new", project);
            else select("new:" + project.id);
          },
        }),
        live?.listed(project)
          ? menuItem({
              key: "project-settings",
              title: "Project settings",
              symbol: "settings",
              onPress: () => {
                closeMenu();
                live.pages.open("settings", project.id);
              },
            })
          : null,
        project.workspaceRoot
          ? copyText({ text: project.workspaceRoot }, [
              menuItem({
                key: "project-copy-path",
                symbol: "copy",
                title: "Copy path",
                onPress: closeMenu,
              }),
            ])
          : null,
        !live || live.listed(project)
          ? menuItem({
              key: "project-pin",
              disabled: live && !live.canPin(project),
              symbol: "pin",
              title: pinned ? "Unpin project" : "Pin project",
              onPress: () => {
                closeMenu();
                if (live) return live.pinProject(project, !pinned);
                if (pinned) pinnedProjects.delete(project.id);
                else pinnedProjects.add(project.id);
                generation++;
              },
            })
          : null,
      ]),
    ],
  );
}

function closeFooter() {
  footerMenu = null;
}

function toggleFooter(key) {
  footerMenu = footerMenu === key ? null : key;
}

function spacesMenu({ spaces, selected }, layout, setLayout, live) {
  const groupBy = (key, title, symbol) =>
    menuItem({
      key,
      title,
      symbol,
      lead: 18,
      marked: layout === key,
      onPress: () => {
        closeFooter();
        setLayout(key);
      },
    });
  const pages = live?.pages;
  const entry = (page, title, symbol, waiting) =>
    menuItem({
      key: "open-" + page,
      title,
      symbol,
      lead: 18,
      trailing: waiting ? [row({ key: page + "-count" }, [badge(waiting)])] : [],
      disabled: !live.connected,
      onPress: () => {
        closeFooter();
        pages.open(page);
      },
    });
  return menu({ key: "spaces-menu", width: pages ? 260 : 240, label: "Workspace" }, [
    ...spaces.map((space, index) =>
      menuItem({
        key: "space-" + (pages ? index : space.id),
        title: space.name,
        lead: 18,
        leading: spaceTile(space, 18),
        detail: pages
          ? space === selected
            ? "Current space"
            : space.running || pages.spaceManager.canStart()
              ? "Switch space"
              : "Stopped"
          : undefined,
        active: pages && space === selected,
        marked: space === selected,
        trailing: space.needsYou ? [icon("attention", "status-warning", 14)] : [],
        onPress:
          pages && space !== selected
            ? () => {
                closeFooter();
                if (space.running || pages.spaceManager.canStart())
                  pages.spaceManager.switchTo(space.id);
                else pages.open("spaces");
              }
            : space === selected
              ? closeFooter
              : undefined,
      }),
    ),
    spaces.length ? menuDivider() : null,
    ...(pages
      ? [
          entry("new-space", "New space", "plus"),
          entry("spaces", "Manage spaces", "grid"),
          menuDivider(),
          entry("extensions", "Extensions", "extensions"),
          pages.enabled("machines") &&
            entry("machines", "Machines", "machines", pages.syncChoices?.()),
          menuDivider(),
        ]
      : []),
    groupBy("by-status", "Group by status", "clock"),
    groupBy("by-project", "Group by project", "folder"),
    pages ? menuDivider() : null,
    pages ? entry("setup", "Setup", "book") : null,
    pages
      ? menuItem({
          key: "open-settings",
          title: "Settings",
          symbol: "settings",
          lead: 18,
          disabled: !live.connected,
          onPress: () => {
            closeFooter();
            pages.open("settings");
          },
        })
      : null,
  ]);
}

function footerPopup(workspace, layout, setLayout, live, devtools) {
  if (footerMenu === "developer" && !devtools) closeFooter();
  if (!footerMenu) return null;
  const content =
    footerMenu === "spaces"
      ? spacesMenu(workspace, layout, setLayout, live)
      : developer.menu(live, devtools);
  return anchored(
    {
      anchor: footerMenu,
      focusReturn: footerMenu,
      side: "top",
      align: "start",
      gap: 6,
      onDismiss: closeFooter,
    },
    [content],
  );
}

function footer(workspace, layout, setLayout, live, devtools) {
  const { spaces, current } = workspace;
  const selected = spaces.find((space) => (current == null ? space.current : space.id === current));
  const switcher = row(
    {
      key: "spaces",
      role: "button",
      label: selected ? "Switch space (" + selected.name + ")" : "Workspace",
      focusable: true,
      onPress: () => toggleFooter("spaces"),
      fill: footerMenu === "spaces" ? "surface-press" : undefined,
      h: toolbarLayout.size,
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      press: "surface-press",
      align: "center",
      gap: sidebarLayout.inner,
      pl: sidebarLayout.inner,
      pr: 6,
    },
    [
      selected
        ? spaceTile(selected, sidebarLayout.lead, {
            needsYou: selected.needsYou || live?.pages?.syncChoices?.() > 0,
          })
        : lead(icon("grid", "icon-base", 18)),
      row({ w: 12, h: 12, center: true }, [icon("up", "icon-weak", 12)]),
    ],
  );
  const tools = devtools
    ? developer.trigger(
        footerMenu === "developer",
        () => toggleFooter("developer"),
        live?.testKernel,
      )
    : null;
  const updates = live?.pages?.updates;
  const capsule = updates?.capsule();
  return row(
    {
      key: "footer",
      w: "full",
      h: toolbarLayout.size,
      shrink: false,
      align: "center",
      gap: toolbarLayout.gap,
      mt: footerGap,
    },
    [
      tooltip({ text: selected ? selected.name : "Workspace" }, [switcher]),
      !live?.pages || live.pages.enabled("usage")
        ? iconButton({
            key: "usage",
            title: "Usage",
            symbol: "usage",
            pressed: live?.pages?.active() === "usage",
            onPress: live?.pages ? () => live.pages.toggle("usage") : undefined,
          })
        : null,
      box({ grow: 1 }),
      tools,
      ...(capsule ? [capsule] : (updates?.button() ?? [])),
      footerPopup({ spaces, selected }, layout, setLayout, live, devtools),
    ],
  );
}

function addProjectButton(live) {
  return iconButton({
    key: "add-project",
    onPress: live?.addProject,
    title: "Add project",
    symbol: "plus",
    size: 22,
    color: live && !live.addProject ? "icon-weak" : "icon-base",
  });
}

function rowList(model, drawRow, drawBot, switching, expanding, live) {
  const connected = live?.connected;
  const move = connected && !live.placing ? live.placeThread : undefined;
  const exit = "fade spring:0.15";
  const enter = switching || expanding ? "fade spring:0.1" : "none";
  const { entries, versions } = model;
  const reveal = live?.revealProject
    ? entries.findIndex((entry) => entry.project?.id === live.revealProject)
    : -1;
  const rowFill = switching ? undefined : "bg-weak";
  function cardRow(entry, order) {
    const { key, open, children, above, below } = entry;
    const painted = !entry.project || open;
    const inset = cardPad;
    const end = cardPad + below;
    const isCard = (i) => Boolean(children[i]?.children);
    const contents = children.flatMap((child, i) => {
      const bottom = i === children.length - 1 ? end : 0;
      if (!child.children) {
        const after = isCard(i + 1) ? rowGap : 0;
        return sliding(child, move, (held) =>
          box({ key: "thread-row-" + child.key, w: "full" }, [
            drawRow(child, { top: 0, bottom, before: rowGap, after, inset, held }),
          ]),
        );
      }
      const members = child.children;
      const nested = {
        inset: cardPad,
        pad: sidebarLayout.groupCard.pad,
        corner: sidebarLayout.groupCard.radius - cardPad,
      };
      const top = isCard(i - 1) ? rowGap : 0;
      const card = fold(
        {
          key: "group-card-" + child.key,
          keepOnScreen: child.key,
          mx: cardPad,
          py: cardPad,
          radius: sidebarLayout.groupCard.radius,
          borderWidth: cardFrame.borderWidth,
          fill: child.open ? "surface-1" : cardFrame.fill,
          border: child.open ? "border-weak" : cardFrame.fill,
        },
        [
          drawRow(child, {
            ...nested,
            top: top + cardPad,
            bottom: members.length ? 0 : bottom + cardPad,
          }),
          ...members.map((member, j) =>
            drawRow(member, {
              ...nested,
              top: 0,
              before: rowGap,
              bottom: j === members.length - 1 ? bottom + cardPad : 0,
              selectedFill: "surface-2",
            }),
          ),
        ],
      );
      return top ? [box({ w: "full", h: top, shrink: false }), card] : card;
    });
    return fold(
      {
        focusReturn: "sidebar-rows",
        order,
        keepOnScreen: key,
        slides: true,
        enter,
        exit,
        w: "full",
        pt: cardPad,
        pb: cardPad,
        ...(painted ? cardFrame : { ...cardFrame, fill: rowFill, border: "bg-weak" }),
        edge: painted,
      },
      [
        drawRow(entry, {
          top: cardPad + above,
          bottom: children.length ? 0 : end,
          after: isCard(0) ? rowGap : 0,
          inset,
        }),
        ...contents,
        ...(painted ? [cardLip()] : []),
      ],
    );
  }
  return {
    key: "sidebar-rows",
    ...(reveal >= 0 ? { scrollToIndex: reveal } : {}),
    scrollY: false,
    shrink: false,
    count: entries.length,
    estimatedRowHeight: 34,
    version: [model.layout, model.revision, Boolean(switching), Boolean(connected)],
    rowKey: (index) => entries[index].rowKey,
    rowVersions: versions,
    renderRow(index) {
      const entry = entries[index];
      const order = switching ? 0 : entry.order;
      if (entry.spacer)
        return fold(
          { order, fill: rowFill, h: entry.spacer, w: "full", glide: entry.key.startsWith("gap-") },
          [],
        );
      if (entry.section) {
        const { key, count, open, gap } = entry;
        const leading =
          key === "snoozed" || key === "settled"
            ? icon(key, "icon-weak", 14, "grid", "text-strong")
            : null;
        const heading = entry.bots
          ? botsHeading(entry)
          : key === "projects"
            ? sidebarHeading({ title: "Projects", end: addProjectButton(live) })
            : disclosure(key, key[0].toUpperCase() + key.slice(1), count, open, leading);
        return fold(
          {
            focusReturn: "sidebar-rows",
            fill: "bg-weak",
            order,
            onPress:
              key === "projects"
                ? undefined
                : () => {
                    toggle(key, open);
                    if (!open && entry.firstPage) live.moreSettled();
                  },
            keepOnScreen: key === "projects" ? undefined : key,
            enter,
            exit: "none",
            w: "full",
            pt: gap,
            pb: entry.pb,
          },
          [heading],
        );
      }
      if (entry.children) return sliding(entry, move, () => cardRow(entry, order));
      if (entry.botsBlock) {
        const { bots, open, liveBots } = entry;
        const rows = bots.map(({ id }) => id);
        const below = (key, child) =>
          box({ key: "bot-row-" + key, w: "full", pt: sidebarLayout.gap.status }, [
            motion({ w: "full" }, [child]),
          ]);
        const addBot = liveBots
          ? iconButton({
              key: "bot-new",
              symbol: "plus",
              size: 22,
              title: "New bot",
              onPress: live.connected ? live.pages.newBot : undefined,
            })
          : null;
        return fold(
          {
            focusReturn: "sidebar-rows",
            fill: "bg-weak",
            order,
            onPress: () => toggle("bots", open),
            keepOnScreen: liveBots ? "Bots" : "bots",
            fadeContents: true,
            slides: true,
            enter,
            exit,
            w: "full",
            pb: entry.pb,
          },
          [
            motion(
              {
                key: liveBots ? "Bots" : "bots",
                focusable: true,
                hoverGroup: true,
                hoverTransition: 0.075,
                role: "button",
                label: "Bots",
                w: "full",
                moveFrame: true,
              },
              [botsHeading(entry, addBot)],
            ),
            ...(open
              ? bots.map((bot, at) => {
                  const slide = slideOf(botDrag, at);
                  return slideRow({ row: bot.id, ...slide }, [
                    dragHandle(
                      {
                        rows,
                        row: bot.id,
                        pressable: true,
                        onMove:
                          liveBots && live.connected && rows.length > 1
                            ? (gesture) => dragBot(bot.id, rows, live.pages.reorderBots, gesture)
                            : undefined,
                      },
                      [below(bot.id, drawBot(bot, undefined, slide.held))],
                    ),
                  ]);
                })
              : bots.length
                ? [below(bots[0].id, botStack(bots, drawBot))]
                : []),
          ],
        );
      }
      return sliding(entry, move, (held) =>
        fold(
          {
            focusReturn: "sidebar-rows",
            fill: "bg-weak",
            order,
            enter,
            exit,
            w: "full",
            pt: entry.pt,
            pb: entry.pb,
          },
          [drawRow(entry, { top: entry.pt, bottom: entry.pb, held })],
        ),
      );
    },
  };
}

function header(key, members, project) {
  const needsYou = members.some((t) => t.needsYou);
  const working = members.some((t) => t.working);
  const waiting = members.some((t) => t.waitingSince);
  const open = isOpen(key, needsYou || working || waiting);
  return { key, members, project, needsYou, working, waiting, open };
}

function threadsOf(entries, scope) {
  const groups = buckets(
    entries.filter((t) => t.group),
    (t) => t.group.id,
  );
  const result = [];
  for (const thread of entries) {
    if (!thread.group) {
      result.push({ key: thread.threadId, thread });
      continue;
    }
    const members = groups.get(thread.group.id);
    if (members[0] !== thread) continue;
    const group = header(scope + "-group-" + thread.group.id, members);
    const children = group.open ? members.map((t) => ({ key: t.threadId, thread: t })) : [];
    result.push({ ...group, children });
  }
  return result;
}

/** Gives each thread of `section` in `entries` that can be dragged its `run`: the rows it moves among. */
function sortable(entries, section) {
  const passes = ({ thread }) => (thread ? thread.section === section : section === "pinned");
  const passed = entries.filter(passes);
  if (passed.length < 2) return;
  const run = {
    section,
    rows: passed.map(({ key }) => key),
    orderKeys: passed.map(({ thread, members }) => (thread ?? members[0]).orderKey),
  };
  for (const entry of passed) entry.run = run;
}

/** The run `key` moves among now, in a list built since its drag began. */
function runOf({ entries, keyIndex }, key) {
  const entry = entries[keyIndex.get(key)];
  return entry?.key === key ? entry.run : entry?.children?.find((child) => child.key === key)?.run;
}

function heightOf(entry) {
  if (entry.spacer) return entry.spacer;
  if (entry.section) return (entry.h ?? 26) + entry.gap + entry.pb;
  if (entry.botsBlock)
    return (
      26 +
      (32 + sidebarLayout.gap.status) *
        (entry.open ? entry.bots.length : Math.min(1, entry.bots.length)) +
      entry.pb
    );
  if (!entry.children) return 32 + entry.pt + entry.pb;
  const rows = entry.children.reduce((n, child) => n + 1 + (child.children?.length ?? 0), 1);
  const cards = 1 + entry.children.filter((child) => child.children).length;
  return rows * 32 + (rows - 1) * rowGap + cards * 2 * cardPad;
}

function botVersion(bot) {
  return JSON.stringify([
    bot.id,
    bot.title ?? bot.name,
    bot.avatar,
    bot.state,
    bot.isAway,
    bot.machineIcon,
  ]);
}

function versionOf(entry, unsent) {
  if (entry.draft) return JSON.stringify([entry.draft.title, entry.draft.project]);
  if (entry.thread && !entry.children) return unsent?.has(entry.key) ? "u" : "0";
  if (entry.spacer) return String(entry.spacer);
  if (entry.section) return [entry.open ? "1" : "0", entry.gap, entry.count].join(":");
  if (entry.botsBlock) return (entry.open ? "1" : "0") + ":" + entry.bots.map(botVersion).join(",");
  if (!entry.children) return "0";
  return (
    (entry.open ? "1" : "0") +
    ":" +
    entry.children
      .flatMap((child) => [
        child.children ? (child.open ? "1" : "0") : ".",
        ...[child, ...(child.children ?? [])].map(({ key }) => (unsent?.has(key) ? "u" : "")),
      ])
      .join("")
  );
}

function buildList(snapshot, layout, height, shelved, liveBots = null, selection = null) {
  const entries = [];
  const onOneMachine = new Set();

  let gap = sidebarLayout.gap.status;
  function push(entry) {
    const previous = entries.at(-1);
    entry.above = entry.below = 0;
    if (entry.section) entry.pb ??= 1;
    else if (!entry.children) {
      entry.pt ??= rowPad;
      entry.pb ??= rowPad;
    }
    if (previous && !previous.spacer && !entry.section) {
      const room = gap - (previous.pb ?? 0) - (entry.pt ?? 0);
      if (room > 0) {
        const shared = previous.children && entry.children ? room / 2 : room;
        if (previous.children) previous.below = shared;
        if (entry.children) entry.above = room - (previous.children ? shared : 0);
        entries.push({ key: "gap-" + entry.key, spacer: room });
      }
    }
    entries.push(entry);
  }
  function shelf(key, sectionGap) {
    const rows = snapshot.bySection.get(key) ?? [];
    const extra = key === "settled" ? snapshot.olderSettled.reduce((n, p) => n + p.count, 0) : 0;
    if (!rows.length && !extra) return;
    const open = shelfOpen(key);
    const more = extra > 0 && snapshot.live?.hasOlder;
    push({
      key,
      section: true,
      open,
      count: rows.length + extra,
      gap: sectionGap,
      firstPage: more && !rows.length,
    });
    if (!open) {
      const thread = rows.find((t) => t.threadId === shelved);
      if (thread) push({ key: thread.threadId, thread });
      return;
    }
    const listed = threadsOf(rows, key);
    if (sortableSections.has(key)) sortable(listed, key);
    listed.forEach(push);
    if (more) push({ key: "settled-more", more: true });
  }
  const bots = liveBots ?? snapshot.bots;
  if (liveBots !== null || bots.length) {
    const open = isOpen("bots", true);
    const working = bots.filter((bot) => bot.state.kind === "working").length;
    push({
      key: "bots",
      botsBlock: true,
      liveBots: liveBots !== null,
      bots,
      open,
      working,
      pt: 0,
      pb: rowPad,
    });
  }
  const { drafts } = snapshot;
  if (drafts?.length) {
    const open = shelfOpen("drafts");
    push({
      key: "drafts",
      section: true,
      open,
      count: drafts.length,
      gap: entries.length ? 12 : 0,
    });
    for (const draft of drafts)
      if (open || draft.key === selection) push({ key: draft.key, draft });
  }
  shelf("pinned", entries.length ? 12 : 0);
  if (layout === "by-project") {
    push({ key: "projects", section: true, gap: entries.length ? 12 : 0 });
    gap = sidebarLayout.gap.projects;
    const projectOrder = snapshot.live
      ? snapshot.projectRows
      : [...snapshot.projectRows].toSorted(
          ([a], [b]) => Number(pinnedProjects.has(b)) - Number(pinnedProjects.has(a)),
        );
    for (const [id, rows] of projectOrder) {
      const entry = snapshot.projectById.get(id);
      const listed = threadsOf(rows, id);
      sortable(listed, "active");
      sortable(listed, "working");
      if (!entry) {
        listed.forEach(push);
        continue;
      }
      if (entry.machine && rows.every(({ machine }) => machine === entry.machine))
        onOneMachine.add(id);
      const project = header(id, rows, entry);
      push({ ...project, children: project.open ? listed : [] });
    }
  } else {
    shelf("active", entries.length ? 12 : 0);
    shelf("working", entries.length ? 12 : 0);
  }
  const bottom = entries.length;
  const spacerSlots = 4;
  for (let s = 0; s < spacerSlots; s++) {
    entries.push({ key: "spacer-" + s, spacer: 6 });
  }
  gap = sidebarLayout.gap.status;
  shelf("snoozed", 0);
  shelf("settled", 0);

  const positions = new Map();
  const keyIndex = new Map();
  const focusOrder = [];
  const base = [];
  let total = 0;
  let inProject = false;
  let firstShelf = true;
  entries.forEach((entry, i) => {
    entry.order = i + 1;
    if (entry.section) inProject = entry.key === "projects";
    entry.rowKey = entry.spacer ? entry.key : (inProject ? "project-row-" : "entry-") + entry.key;
    if (firstShelf && entry.section && (entry.key === "pinned" || entry.key === "active")) {
      entry.rowKey = "entry-top";
      firstShelf = false;
    }
    total += heightOf(entry);
    base.push(versionOf(entry, snapshot.unsent));
    if (entry.spacer) return;
    keyIndex.set(entry.key, i);
    if (entry.key === "projects") {
      positions.set(entry.key, i);
      if (snapshot.live) focusOrder.push({ id: "add-project", target: entry.rowKey });
      return;
    }
    focusOrder.push({ id: entry.liveBots ? "Bots" : entry.key, target: entry.rowKey });
    if (entry.thread || entry.draft) positions.set(entry.key, i);
    for (const bot of entry.bots ?? []) {
      positions.set(bot.id, i);
      focusOrder.push({ id: bot.id, target: bot.id });
    }
    for (const member of entry.members ?? []) {
      positions.set(member.threadId, i);
      keyIndex.set(member.threadId, i);
    }
    for (const child of entry.children ?? []) {
      keyIndex.set(child.key, i);
      focusOrder.push({ id: child.key, target: child.key });
      for (const member of child.children ?? []) {
        keyIndex.set(member.key, i);
        focusOrder.push({ id: member.key, target: member.key });
      }
    }
  });
  if (height > total) {
    const extra = height - total;
    const share = Math.floor(extra / spacerSlots);
    const rem = extra - share * spacerSlots;
    for (let s = 0; s < spacerSlots; s++) {
      entries[bottom + s].spacer += share + (s === spacerSlots - 1 ? rem : 0);
      base[bottom + s] = String(entries[bottom + s].spacer);
    }
  }
  return {
    layout,
    revision: snapshot.revision,
    height,
    generation,
    entries,
    onOneMachine,
    positions,
    keyIndex,
    focusOrder,
    base,
    versions: base.slice(),
  };
}

function indexSidebar(snapshot, providers, bots, spaces, now) {
  const bySection = buckets(snapshot.rows, (thread) => thread.section);
  const threads = new Map();
  const projectRows = new Map();
  const projectById = new Map(snapshot.projects.map((p) => [p.id, p]));
  projectById.set("no-project", noProject);
  for (const section of sections) {
    const rows = bySection.get(section);
    if (!rows) continue;
    rows.sort((a, b) => compare(a.orderKey, b.orderKey) || compare(a.threadId, b.threadId));
    for (const thread of rows) {
      threads.set(thread.threadId, thread);
      if (thread.noProject) projectById.set(thread.projectId, noProject);
      if (section !== "active" && section !== "working") continue;
      const id = projectOf(snapshot, thread);
      let project = projectRows.get(id);
      if (!project) {
        project = [];
        projectRows.set(id, project);
      }
      project.push(thread);
    }
  }
  return {
    ...snapshot,
    now: Date.parse(now),
    revision: ++generation,
    drivers: new Map(providers.map((p) => [p.id, p.driver])),
    bots: bots?.bots ?? [],
    spaces: spaces ?? { spaces: [] },
    threads,
    projectById,
    bySection,
    projectRows,
  };
}

function overlay(snapshot, id) {
  if (!snapshot.sidebarVisible) return null;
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
          input: {
            thread,
            project,
            driver,
            machineIcon: thread.machineIcon ?? snapshot.machineIcon,
          },
        }),
      ],
    ),
  ]);
}

function adjacentRow(snapshot, id, direction) {
  const order = snapshot?.list?.focusOrder;
  if (!order) return null;
  const index = order.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  return order[index + direction]?.target ?? null;
}

const navigationPages = ["Inbox", "Automations"];

const threadJumps = Array.from({ length: 9 }, (_, index) => "thread.jump." + (index + 1));

function listedThreads(snapshot, list = snapshot.list) {
  const drafts = new Set(snapshot.drafts?.map(({ key }) => key));
  return (list?.focusOrder ?? [])
    .map((entry) => entry.id)
    .filter((id) => drafts.has(id) || snapshot.threads.has(id));
}

/** The keycaps on each row a numbered shortcut opens, while its modifiers are held. */
function jumpHints(snapshot, list) {
  const hints = new Map();
  if (!threadJumps.some((command) => snapshot.hints.includes(command))) return hints;
  const threads = listedThreads(snapshot, list);
  threadJumps.forEach((command, index) => {
    if (threads[index] && snapshot.hints.includes(command))
      hints.set(threads[index], keymap.caps(command));
  });
  return hints;
}

function shortcutKeys(key, caps, options) {
  return row(
    { key, gap: 3, align: "center", shrink: false, ...options },
    caps.map((text) => keycap(text, 20)),
  );
}

function navigation(snapshot, selection, select) {
  const threads = listedThreads(snapshot);
  const open = (id) => id && select(id);
  const step = (by) =>
    threads.includes(selection) && open(threads[threads.indexOf(selection) + by]);
  const pages = snapshot.live?.connected ? snapshot.live.pages : null;
  const run = {
    "chat.new": ({ available }) => (pages ? pages.newThread(available) : select("new")),
    ...(snapshot.live ? { "chat.newWithoutProject": () => select("new", noProject) } : {}),
    "thread.previous": () => step(-1),
    "thread.next": () => step(1),
    ...(pages
      ? {
          "projectSearch.toggle": ({ available }) => pages.togglePalette(available),
          "commandPalette.toggle": ({ available }) => pages.togglePalette(available),
          ...(pages.enabled("inbox") ? { "inbox.toggle": () => pages.toggle("inbox") } : {}),
          ...(pages.enabled("automations")
            ? { "automations.toggle": () => pages.toggle("automations") }
            : {}),
          ...(pages.enabled("machines")
            ? { "machines.toggle": () => pages.toggle("machines") }
            : {}),
        }
      : !snapshot.live
        ? {
            "inbox.toggle": () => select("Inbox"),
            "automations.toggle": () => select("Automations"),
            "machines.toggle": () => select("Machines"),
          }
        : {}),
  };
  threadJumps.forEach((command, index) => {
    run[command] = () => open(threads[index]);
  });
  return shortcuts({ commands: Object.keys(run), onPress: (event) => run[event.command](event) }, [
    box({ key: "navigation-shortcuts", w: 0, h: 0 }),
  ]);
}

/** Follows a drag of the bot `id` through `rows`, those listed, and moves it where it drops. */
function dragBot(id, rows, reorder, { phase, steps, y, height }) {
  botDrag = phase === "move" ? { row: id, rows, steps, y, height } : null;
  if (phase !== "drop" || !steps) return;
  const from = rows.indexOf(id);
  const to = Math.min(rows.length - 1, Math.max(0, from + steps));
  if (to !== from) reorder(rows.toSpliced(from, 1).toSpliced(to, 0, id));
}

/** Follows a drag of `entry` through its run, and moves its thread between the rows it drops at. */
function dragThread({ key, run }, move, { phase, steps, y, height }) {
  const { rows, orderKeys, section } = run;
  threadDrag = phase === "move" ? { row: key, rows, steps, y, height } : null;
  if (phase !== "drop" || !steps) return;
  const from = rows.indexOf(key);
  const to = Math.min(rows.length - 1, Math.max(0, from + steps));
  if (to === from) return;
  const others = orderKeys.toSpliced(from, 1);
  move(key, section, { above: others[to - 1], below: others[to] });
}

/** Draws `entry` where a drag has it, and lets `move` take its thread to another place in its run. */
function sliding(entry, move, draw) {
  const { key, run, thread } = entry;
  if (!run) return draw(false);
  const { rows } = run;
  const slide = slideOf(threadDrag?.rows === rows ? threadDrag : null, rows.indexOf(key));
  const onMove = thread && move && ((gesture) => dragThread(entry, move, gesture));
  return slideRow({ row: key, ...slide }, [
    dragHandle({ rows, row: key, pressable: true, onMove }, [draw(slide.held)]),
  ]);
}

/** Where a drag draws `entry`, or the children it passes, for the version of its row. */
function dragVersion(entry) {
  if (!threadDrag) return "";
  if (entry.run?.rows === threadDrag.rows) {
    const { y, held } = slideOf(threadDrag, entry.run.rows.indexOf(entry.key));
    return y || held ? "d:" + y + held : "";
  }
  return entry.children?.some(({ run }) => run?.rows === threadDrag.rows)
    ? "d:" + [threadDrag.row, threadDrag.steps, threadDrag.y].join()
    : "";
}

function rowVersion(model, index, selection, live) {
  const entry = model.entries[index];
  if (entry.key === "projects") return live?.addProject ? "1" : "0";
  if (entry.botsBlock && entry.liveBots) {
    const botSel = live?.pages?.selectedBot?.()?.id ?? "";
    const drag = botDrag && [botDrag.row, botDrag.steps, botDrag.y].join();
    return [model.base[index], live?.connected ? "1" : "0", botSel, drag].join("|");
  }
  if (entry.more) return live?.paging ? "p" : live?.settledError ? "e:" + live.settledError : "0";
  const sel = model.positions.get(selection) === index ? selection : "";
  const openMenu =
    projectMenu && model.keyIndex.get(projectMenu) === index
      ? "pm"
      : groupMenu && model.keyIndex.get(groupMenu.key) === index
        ? "gm:" + groupMenu.key
        : settlingHeader && model.keyIndex.get(settlingHeader) === index
          ? "sh:" + settlingHeader
          : rowSnoozeMenu && model.keyIndex.get(rowSnoozeMenu) === index
            ? "sm:" + rowSnoozeMenu
            : threadMenu && model.keyIndex.get(threadMenu.threadId) === index
              ? "tm:" + threadMenu.threadId
              : "";
  const rename =
    renamingGroup && model.keyIndex.get(renamingGroup.key) === index
      ? "rn:" + renamingGroup.key
      : renamingThread && model.keyIndex.get(renamingThread) === index
        ? "rt:" + renamingThread
        : "";
  const busy =
    live?.threadEdits?.size && entry.thread && live.threadEdits.get(entry.key)?.key ? "b" : "";
  const hovered = hoveredThread && model.keyIndex.get(hoveredThread) === index ? hoveredThread : "";
  const hints = [...model.hints]
    .filter(([key]) => model.keyIndex.get(key) === index)
    .map(([key, caps]) => key + "=" + caps.join("+"))
    .join();
  const drag = dragVersion(entry);
  if (!sel && !openMenu && !rename && !busy && !hovered && !hints && !drag)
    return model.base[index];
  return [model.base[index], sel, openMenu, rename, busy, hovered, hints, drag].join("|");
}

function render(
  snapshot,
  visible,
  layout,
  selection,
  select,
  sidebarHeight,
  reducedMotion,
  setLayout,
  edit,
  width = 280,
) {
  snapshot.sidebarVisible = visible;
  snapshot.live?.pages?.sync?.(snapshot);
  if (!visible) {
    closeFooter();
    closeGroup();
    hoveredThread = null;
    return null;
  }
  nameStartedGroup(snapshot, layout);
  const live = snapshot.live;
  const liveBotsEnabled = !!live?.pages?.enabled("bots");
  const pageNames = live
    ? navigationPages.filter((name) => live.pages?.enabled(name.toLowerCase()))
    : navigationPages;
  const viewPages = live?.pages?.viewPages?.() ?? [];
  const pageCount = pageNames.length + viewPages.length;
  const navigationHeight = pageCount
    ? pageCount * navigationRowHeight + (pageCount - 1) * navigationRowGap + navigationGap
    : 0;
  const roster = liveBotsEnabled ? (live.pages.botRoster?.() ?? []) : [];
  const botRows = roster.map((bot) =>
    Object.assign({}, bot, {
      avatar: bot.avatar ?? { color: "blue" },
      state: { kind: live.pages.botState(bot) },
      machineIcon: bot.link && live.pages.machineIcons.linked(bot.link),
    }),
  );
  if (!live?.connected || botDrag?.rows.join() !== botRows.map(({ id }) => id).join())
    botDrag = null;
  const liveBotsKey = liveBotsEnabled ? "1:" + botRows.map(botVersion).join(",") : "0";
  const height = Math.floor(
    sidebarHeight - 48 - 12 - footerGap - toolbarLayout.size - footerPad - navigationHeight,
  );
  const projects = snapshot.projectById;
  let model = snapshot.list;
  const switching = lastLayout !== undefined && lastLayout !== layout;
  if (switching) {
    closeGroup();
    hoveredThread = null;
  }
  lastLayout = layout;
  const previousCount = model?.entries.length;
  const shelved = threadInClosedShelf(snapshot, layout, selection);
  const unsentKey = JSON.stringify([
    snapshot.drafts,
    shelfOpen("drafts") || selection,
    [...(snapshot.unsent ?? [])],
  ]);
  if (
    !model ||
    model.generation !== generation ||
    model.layout !== layout ||
    model.height !== height ||
    model.shelved !== shelved ||
    model.liveBotsKey !== liveBotsKey ||
    model.unsentKey !== unsentKey
  ) {
    model = snapshot.list = buildList(
      snapshot,
      layout,
      height,
      shelved,
      liveBotsEnabled ? botRows : null,
      selection,
    );
    model.shelved = shelved;
    model.unsentKey = unsentKey;
    model.liveBotsKey = liveBotsKey;
  }
  const editing = renamingGroup ?? groupMenu;
  if (editing) {
    const matches = (candidate) => candidate.key === editing.key;
    const entry =
      model.entries.find(matches) ??
      model.entries.find((candidate) => candidate.children?.some(matches))?.children.find(matches);
    if (
      (live && !live.connected) ||
      !entry ||
      entry.members?.[0]?.group?.name !== editing.members[0].group.name
    ) {
      closeGroup();
    } else {
      editing.members = entry.members;
    }
  }
  if (projectMenu) {
    const target = projects.get(projectMenu);
    if (
      layout !== "by-project" ||
      !target ||
      (live && (!live.connected || (!target.noProject && !live.listed(target))))
    ) {
      projectMenu = null;
    }
  }
  if (rowSnoozeMenu && (!snapshot.threads.has(rowSnoozeMenu) || (live && !live.connected))) {
    rowSnoozeMenu = null;
  }
  if (threadMenu && (!snapshot.threads.has(threadMenu.threadId) || (live && !live.connected))) {
    threadMenu = null;
  }
  if (renamingThread && (!snapshot.threads.has(renamingThread) || (live && !live.connected))) {
    renamingThread = null;
  }
  if (threadDrag) {
    const rows = live?.connected ? runOf(model, threadDrag.row)?.rows : undefined;
    threadDrag = rows?.join() === threadDrag.rows.join() ? { ...threadDrag, rows } : null;
  }
  model.hints = jumpHints(snapshot, model);
  if (model.selection !== selection) {
    const previous = model.positions.get(model.selection);
    const next = model.positions.get(selection);
    if (previous !== undefined)
      model.versions[previous] = rowVersion(model, previous, selection, live);
    if (next !== undefined) model.versions[next] = rowVersion(model, next, selection, live);
    model.selection = selection;
  }
  const busyThreads = live?.threadEdits?.size
    ? [...live.threadEdits.entries()]
        .filter(([, entry]) => !!entry.key)
        .map(([id]) => id)
        .toSorted()
    : [];
  const touched = [
    projectMenu ?? groupMenu?.key ?? "",
    settlingHeader ?? "",
    renamingGroup?.key ?? "",
    rowSnoozeMenu ?? "",
    hoveredThread ?? "",
    threadMenu?.threadId ?? "",
    renamingThread ?? "",
    ...busyThreads,
    ...model.hints.keys(),
  ].join("|");
  if (model.touched !== touched) {
    for (const key of new Set([...(model.touched ?? "").split("|"), ...touched.split("|")])) {
      const at = key ? model.keyIndex.get(key) : undefined;
      if (at !== undefined) model.versions[at] = rowVersion(model, at, selection, live);
    }
    model.touched = touched;
  }
  for (const key of new Set([...(model.dragged ?? []), ...(threadDrag?.rows ?? [])])) {
    const at = model.keyIndex.get(key);
    if (at !== undefined) model.versions[at] = rowVersion(model, at, selection, live);
  }
  model.dragged = threadDrag?.rows;
  if (liveBotsEnabled) {
    const at = model.keyIndex.get("bots");
    if (at !== undefined) model.versions[at] = rowVersion(model, at, selection, live);
  }
  if (live && layout === "by-project") {
    const at = model.positions.get("projects");
    if (at !== undefined) model.versions[at] = rowVersion(model, at, selection, live);
  }
  if (model.entries.at(-1)?.more) {
    const last = model.entries.length - 1;
    model.versions[last] = rowVersion(model, last, selection, live);
  }
  const byProject = layout === "by-project";
  function drawBot(bot, index, held) {
    const selected = (liveBotsEnabled ? live.pages.selectedBot()?.id : selection) === bot.id;
    const onPress = () => (liveBotsEnabled ? live.pages.chooseBot(bot.id) : select(bot.id));
    return index === undefined
      ? botRow(bot, selected, onPress, { top: 1, bottom: 0, held })
      : botAvatar(bot, index, selected, onPress);
  }
  function drawRow(entry, options) {
    const { key, thread, project, members, needsYou, working, waiting, open } = entry;
    if (entry.more) {
      const title = live.settledError ? "Retry" : "Show older threads";
      return item(
        key,
        title,
        false,
        live.connected && !live.paging ? live.moreSettled : undefined,
        [
          label(title, "body", {
            color: "text-weak",
            hoverGroupColor: "text-strong",
            shrink: false,
          }),
          live.settledError
            ? label(live.settledError, "meta", { color: "status-danger", truncate: true, minW: 0 })
            : null,
        ],
        options,
      );
    }
    if (entry.draft) {
      const { id, title, project: place } = entry.draft;
      const selected = selection === key;
      return item(
        key,
        title,
        selected,
        () => select(key),
        [
          lead(tooltip({ text: place.title, side: "right" }, [tile(place, sidebarLayout.lead)])),
          label(title, "body", {
            grow: 1,
            truncate: true,
            color: selected ? "text-strong" : "text-weak",
            hoverGroupColor: "text-strong",
          }),
          model.hints.has(key)
            ? shortcutKeys("thread-shortcut-" + key, model.hints.get(key))
            : hoverActions(
                [icon("compose", "status-warning", 14)],
                () => [
                  discardDraft({ id }, [
                    iconButton({
                      key: "discard-" + key,
                      title: "Discard draft",
                      symbol: "close",
                      size: 22,
                      onPress: () => live.discardDraft(id),
                    }),
                  ]),
                ],
                false,
              ),
        ],
        { ...options, hoverTransition: 0 },
      );
    }
    if (thread) {
      const selected = selection === key;
      const projectInfo = projects.get(thread.projectId) ?? { title: "Project" };
      if (renamingThread === key) {
        const stop = () => {
          renamingThread = null;
        };
        return row(
          {
            key,
            w: "full",
            h: 32,
            shrink: false,
            align: "center",
            gap: sidebarLayout.inner,
            px: options.pad ?? sidebarLayout.inner,
          },
          [
            lead(tile(projectInfo, sidebarLayout.lead)),
            col({ key: "thread-editor", grow: 1, minW: 0 }, [
              textField({
                id: "rename-" + key,
                maxLines: 1,
                placeholder: thread.title,
                initial: thread.title,
                selectAll: true,
                transient: true,
                autoFocus: true,
                onSubmit: ({ text }) => {
                  const title = text.trim();
                  if (title && title !== thread.title && renamingThread === key) {
                    if (live) live.invokeThread(key, "threads.rename", { title });
                    else edit({ [key]: { title } });
                  }
                  stop();
                },
                onSubmitBlank: stop,
                onEscape: stop,
              }),
            ]),
          ],
        );
      }
      const held = rowSnoozeMenu === key;
      const menuOpen = threadMenu?.threadId === key;
      const caps = held ? undefined : model.hints.get(key);
      const showActions =
        !caps && (held || (hoveredThread === key && !waitsOnYou(thread) && !options.held));
      const input = {
        thread,
        project: projectInfo,
        driver: snapshot.drivers.get(thread.providerInstanceId),
        selected,
        live: !!live,
        age: threadAge(thread, snapshot.now),
        unsent: !!snapshot.unsent?.has(key),
        byProject,
        machineNamed:
          listsUnderProject(thread.section, layout) &&
          model.onOneMachine.has(projectOf(snapshot, thread)),
        actionsOpen: showActions || !!caps,
      };
      return item(
        key,
        thread.title,
        selected,
        () => select(key),
        [
          slot({ name: "sidebar.thread-row", id: key, input }),
          caps ? shortcutKeys("thread-shortcut-" + key, caps) : null,
          showActions ? threadQuickActions(thread, live, edit, held) : null,
        ],
        {
          ...options,
          active: menuOpen || held,
          preview: true,
          onHover:
            waitsOnYou(thread) || held
              ? undefined
              : ({ inside }) => {
                  if (inside) {
                    if (hoveredThread !== key) hoveredThread = key;
                  } else if (hoveredThread === key) {
                    hoveredThread = null;
                  }
                },
          onContextMenu: () => {
            if (live && !live.connected) return;
            closeFooter();
            projectMenu = null;
            groupMenu = null;
            groupSub = null;
            rowSnoozeMenu = null;
            renamingGroup = null;
            renamingThread = null;
            threadMenu = { threadId: key, token: ++threadMenuToken };
          },
        },
      );
    }
    const selected = !open && members.some((t) => t.threadId === selection);
    const urgent = threadStatusIcon(
      threadStatus({ needsYou, working, waitingSince: waiting }),
      "right",
    );
    const actions = (menuOpen, toggleMenu) => (held) =>
      live && (!live.connected || (project && !project.noProject && !live.listed(project)))
        ? [urgent, label(String(members.length), "meta", { tabular: true })]
        : [
            iconButton({
              key: "options-" + key,
              title: project ? "Project options" : "Group options",
              symbol: "more",
              size: 22,
              pressed: held && menuOpen,
              onPress: toggleMenu,
            }),
          ];
    if (!project) {
      const first = members[0];
      const title = first.group.name;
      if (renamingGroup?.key === key) {
        const stop = () => {
          renamingGroup = null;
        };
        return row(
          {
            key,
            w: "full",
            h: 32,
            shrink: false,
            align: "center",
            gap: sidebarLayout.inner,
            px: options.pad ?? sidebarLayout.inner,
          },
          [
            lead(icon("group", "icon-base", 14)),
            col({ key: "group-editor", grow: 1, minW: 0 }, [
              textField({
                id: "rename-" + key,
                maxLines: 1,
                placeholder: title,
                initial: title,
                selectAll: true,
                transient: true,
                autoFocus: true,
                onSubmit: ({ text }) => {
                  const name = text.trim();
                  if (name && renamingGroup?.key === key) changeGroup(members, name, live, edit);
                  stop();
                },
                onSubmitBlank: stop,
                onEscape: stop,
              }),
            ]),
          ],
        );
      }
      const menuOpen = groupMenu?.key === key;
      const held = menuOpen || settlingHeader === key;
      const age = threadAge(first, snapshot.now);
      return item(
        key,
        title,
        selected,
        () => toggle(key, open),
        [
          lead(icon("group", "icon-base", 14, "grid", "text-strong")),
          disclosureTitle(
            label(title, "body", { color: "text-strong", weight: 500, truncate: true }),
            open,
          ),
          hoverActions(
            [urgent ?? (age ? label(age, "meta") : null), label(String(members.length), "meta")],
            actions(menuOpen, () => {
              renamingGroup = null;
              if (groupMenu?.key === key) {
                settlingHeader = key;
                groupMenu = null;
              } else {
                settlingHeader = null;
                groupMenu = { key, members };
              }
              projectMenu = null;
            }),
            held,
          ),
        ],
        { ...options, active: held, hoverTransition: 0 },
      );
    }
    const menuOpen = projectMenu === key;
    const held = menuOpen || settlingHeader === key;
    const count = label(String(members.length), "meta");
    const machineNamed = model.onOneMachine.has(key);
    const trailing = machineNamed
      ? row({ shrink: false, align: "center", gap: 6 }, [
          urgent,
          count,
          icon(project.machineIcon ?? "machines", "icon-weak", 14, "grid", "text-strong"),
        ])
      : hoverActions(
          [urgent, count],
          actions(menuOpen, () => {
            if (projectMenu === key) {
              settlingHeader = key;
              projectMenu = null;
            } else {
              settlingHeader = null;
              projectMenu = key;
            }
            groupMenu = null;
          }),
          held,
        );
    const name = label(project.title, "body", {
      truncate: true,
      color: open ? "text-strong" : "text-weak",
      hoverGroupColor: "text-strong",
    });
    return item(
      key,
      project.title,
      selected,
      () => toggle(key, open),
      [
        lead(tile(project, sidebarLayout.lead)),
        disclosureTitle(
          machineNamed
            ? row({ minW: 0, gap: 6, align: "center" }, [
                name,
                label(project.machineLabel ?? project.machine, "meta", {
                  color: "text-weaker",
                  truncate: true,
                  minW: 0,
                }),
              ])
            : name,
          members.length ? open : undefined,
        ),
        trailing,
      ],
      { ...options, active: held, hoverTransition: 0 },
    );
  }

  const activePage = live?.pages?.active?.() ?? null;
  const choosingProject = !!live?.pages?.choosingProject?.();
  const counts = {
    inbox: live ? live.pages?.inboxUnread?.() : 3,
    automations: live?.pages?.workflowsWaiting?.(),
  };
  const pageRows = pageNames.map((name) => {
    const id = name.toLowerCase();
    const selected = live ? activePage === id : selection === name;
    const open = () => (live ? live.pages.toggle(id) : select(name));
    const command = id + ".toggle";
    const caps = keymap.caps(command);
    const hinted = snapshot.hints.includes(command);
    const unread =
      counts[id] > 0 && !hinted ? row({ key: id + "-count" }, [badge(counts[id])]) : null;
    const shortcutCaps = caps.length
      ? shortcutKeys("nav-shortcut-" + id, caps, {
          ...(unread ? { pin: { right: 0, top: 0, bottom: 0 } } : {}),
          revealOnHover: !hinted,
          hoverTransition: 0.075,
        })
      : null;
    const trailing =
      unread && shortcutCaps
        ? row({ h: 20, shrink: false, align: "center", justify: "end" }, [
            hideOnHover([unread]),
            shortcutCaps,
          ])
        : (unread ?? shortcutCaps);
    return item(
      name,
      name,
      selected,
      live && !live.connected ? undefined : open,
      [
        lead(icon(id, selected ? "text-strong" : "icon-base", 16, "grid", "text-strong", selected)),
        label(name, "body", {
          grow: 1,
          minW: 0,
          truncate: true,
          color: selected ? "text-strong" : "text-weak",
          hoverGroupColor: "text-strong",
        }),
        trailing,
      ],
      { height: navigationRowHeight, top: 0, bottom: 0 },
    );
  });
  for (const { page, title, icon: symbol } of viewPages) {
    const selected = activePage === page;
    pageRows.push(
      item(
        page,
        title,
        selected,
        live.connected ? () => live.pages.toggle(page) : undefined,
        [
          lead(
            icon(
              symbol ?? "extensions",
              selected ? "text-strong" : "icon-base",
              16,
              "extensions",
              "text-strong",
              selected,
            ),
          ),
          label(title, "body", {
            grow: 1,
            minW: 0,
            truncate: true,
            color: selected ? "text-strong" : "text-weak",
            hoverGroupColor: "text-strong",
          }),
        ],
        { height: navigationRowHeight, top: 0, bottom: 0 },
      ),
    );
  }
  const body = virtualRows(
    {
      switching,
      navigate: "adjacentRow",
      w: "full",
      grow: 1,
      minH: 0,
      px: 1,
      pt: 12,
    },
    rowList(model, drawRow, drawBot, switching, model.entries.length > previousCount, live),
    pageRows.length
      ? [
          scrollOrigin([
            col({ w: "full", shrink: false, gap: navigationRowGap, mb: navigationGap }, pageRows),
          ]),
        ]
      : [],
  );
  const searchButton = live
    ? live.pages
      ? iconButton({
          key: "search",
          title: "Search",
          symbol: "search",
          pressed: activePage === "palette" && !choosingProject,
          onPress: live.connected ? () => keymap.run("commandPalette.toggle") : undefined,
        })
      : null
    : iconButton({ key: "search", title: "Search", symbol: "search" });
  const titlebar = windowDrag([
    titlebarRow([
      box({ grow: 1 }),
      searchButton,
      iconButton({
        key: "new-thread",
        title: "New thread",
        symbol: "compose",
        pressed: choosingProject,
        onPress: live ? () => keymap.run("chat.new") : () => select("new"),
      }),
    ]),
  ]);
  const sidebar = motion(
    {
      enter: "fade spring:0.2",
      exit: reducedMotion ? "none" : "fade spring:0.2",
      shrink: false,
      key: "sidebar",
      fill: "bg-weak",
      directionalFocus: true,
      w: width,
      h: "full",
      px: sidebarLayout.edge,
      pb: footerPad,
    },
    [
      titlebar,
      col({ grow: 1, minH: 0, mx: -1 }, [body]),
      live?.notice,
      live?.pages?.agentUpdates.draw(),
      footer(snapshot.spaces, layout, setLayout, live, snapshot.devtools),
      settlingHeader
        ? afterFrame({
            key: "settle-header-" + settlingHeader,
            onFrame: () => {
              settlingHeader = null;
            },
          })
        : null,
      projectMenu && layout === "by-project" && snapshot.projectById.has(projectMenu)
        ? projectOptions(snapshot.projectById.get(projectMenu), select, live)
        : null,
      groupMenu ? groupOptions(groupMenu, select, edit, live) : null,
      groupMenu && groupSub === "snooze" ? groupSnooze(groupMenu, snapshot, live, edit) : null,
      rowSnoozeMenu && snapshot.threads.has(rowSnoozeMenu)
        ? rowSnoozePopover(snapshot.threads.get(rowSnoozeMenu), snapshot, live, edit)
        : null,
      threadMenu && snapshot.threads.has(threadMenu.threadId)
        ? slot({
            name: "sidebar.thread-menu",
            id: "thread-menu-" + threadMenu.threadId,
            input: {
              thread: snapshot.threads.get(threadMenu.threadId),
              project: projects.get(snapshot.threads.get(threadMenu.threadId).projectId) ?? null,
              projects: snapshot.projects,
              groups: groupsFor(snapshot, snapshot.threads.get(threadMenu.threadId)),
              selected: selection === threadMenu.threadId,
              connected: live ? live.connected : true,
              token: threadMenu.token,
              panel: snapshot.activePanel ?? null,
              snoozePresets: snapshot.snoozePresets,
            },
          })
        : null,
    ],
  );
  return sidebar;
}
module.exports = {
  indexSidebar,
  render,
  projectOf,
  revealThread,
  overlay,
  closeGroup,
  closeThreadMenu,
  startRenameThread,
  startRenameGroup,
  groupsFor,
  adjacentRow,
  navigation,
  expandAll,
};
