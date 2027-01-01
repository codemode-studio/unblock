const ui = require("./view");
const { box, col, row, label, icon, iconButton, radius, tooltip } = ui;
const { edge, inner, lead } = ui.sidebarLayout;
const toggleRest = edge + inner + (lead - ui.toolbarLayout.size) / 2;
const toggleInset = 12 + ui.toolbarLayout.size + ui.toolbarLayout.gap;
const actionsWidth = toggleInset + ui.toolbarLayout.size + ui.toolbarLayout.groupGap;
const panels = new Map();
const threadWidth = { min: 340, max: Infinity, preferred: 520 };
const botPanel = { visible: true, full: false, tabs: [], active: { kind: "bot" } };
const botWidth = { min: 280, max: 560, preferred: 320 };
const savedWidth = ({ dragStart, preferred }) => Math.round(dragStart ?? preferred);
const sidebarRange = { min: 220, max: 400 };
let sidebarWidth = 280;
let sidebarDrag;
let showSidebar;
let terminalRequest = null;
/** Whether a page floats over its thread once the panel that showed it closes. */
let floatsOnClose = true;
/** Where the page that floats was left, which the thread says. */
let floatPlace = null;

const surfaces = [
  { kind: "browser", title: "Browser", symbol: "globe", key: "B" },
  { kind: "terminal", title: "Terminal", symbol: "terminal", key: "T" },
  { kind: "files", title: "Files", symbol: "folder", key: "F" },
  { kind: "diff", title: "Review", symbol: "diff", key: "R" },
  { kind: "pull-request", title: "Pull request", symbol: "pull-request", key: "P" },
  { kind: "linked", title: "Linked items", symbol: "link", key: "L" },
  { kind: "gallery", title: "Gallery", symbol: "image", key: "G" },
  { kind: "device", title: "Device", symbol: "phone", key: "M" },
  { kind: "side-chat", title: "Side chat", symbol: "comment", key: "S" },
  { kind: "subagents", title: "Subagents", symbol: "agent", key: "A" },
  { kind: "context", title: "Context", symbol: "context", key: "C" },
];
const liveSurfaces = surfaces.filter(
  ({ kind }) =>
    kind === "browser" ||
    kind === "terminal" ||
    kind === "files" ||
    kind === "gallery" ||
    kind === "device" ||
    kind === "side-chat" ||
    kind === "subagents" ||
    kind === "context" ||
    kind === "diff" ||
    kind === "linked" ||
    kind === "pull-request",
);
const choices = surfaces.filter((entry) => entry.kind);
const kinds = new Map(choices.map((entry) => [entry.kind, entry]));
const isView = (kind) => typeof kind === "string" && kind.startsWith("view:");
kinds.set("picker", { title: "New tab", symbol: "grid" });
kinds.set("issue", { title: "Issue", symbol: "issue" });
kinds.set("code", { title: "Code", symbol: "file" });

let contributed = [];

/** The tabs extensions add. A tab whose extension is gone closes in every thread. */
function contribute(views) {
  if (!views) return;
  for (const { kind } of contributed) kinds.delete(kind);
  contributed = views.map(({ id, title, icon: symbol }) => ({
    kind: "view:" + id,
    title,
    symbol: symbol ?? "extensions",
  }));
  for (const entry of contributed) kinds.set(entry.kind, entry);
  closeTabs((tab) => isView(tab.kind) && !kinds.has(tab.kind));
  for (const panel of panels.values()) {
    for (const tab of panel.tabs) {
      if (!isView(tab.kind)) continue;
      const { title, symbol } = kinds.get(tab.kind);
      Object.assign(tab, { title, symbol });
    }
  }
}

function closeTabs(gone) {
  for (const panel of panels.values()) {
    panel.tabs = panel.tabs.filter((tab) => !gone(tab));
    if (panel.active && !panel.tabs.includes(panel.active)) {
      panel.active = panel.tabs.at(-1) ?? null;
      if (!panel.active) panel.visible = panel.full = false;
    }
  }
}

function state(id) {
  const existing = panels.get(id);
  if (existing) {
    panels.delete(id);
    panels.set(id, existing);
    return existing;
  }
  const created = {
    visible: false,
    full: false,
    tabs: [],
    active: null,
    serial: 0,
    terminals: 0,
  };
  panels.set(id, created);
  return created;
}

function select(panel, tab) {
  if (tab.kind === "terminal") tab.serial++;
  panel.active = tab;
  panel.visible = true;
  if (panel.floating === tab) panel.floating = null;
}

function hide(panel) {
  if (floatsOnClose && panel.active?.browserTabId != null) panel.floating = panel.active;
  panel.visible = false;
}

/** A side chat's tab keeps the id of the request that starts it, so repeating it never starts two. */
function sideChatTab(target) {
  const side = target.side?.chat ? target.side : { requestId: crypto.randomUUID(), ...target.side };
  return { ...target, side, id: "side-chat-" + (side.chat ?? side.requestId) };
}

/** Surfaces a subagent opens on its own checkout when that isn't its thread's. */
const IN_CHECKOUT = new Set(["code", "files", "diff"]);

const holdsThread = ({ kind }) => kind === "side-chat" || kind === "subagents";

const showing = (panel, chat) =>
  panel.tabs.find((tab) => holdsThread(tab) && tab.side?.chat === chat);

function activate(panel, target) {
  const asked = typeof target === "string" ? { kind: target } : target;
  const { checkout = null, ...request } = asked.kind === "side-chat" ? sideChatTab(asked) : asked;
  const { kind, path } = request;
  const info = kinds.get(kind);
  if (!info) return;
  if (kind !== "picker") panel.tabs = panel.tabs.filter((item) => item.kind !== "picker");
  const serial = ++panel.serial;
  const session = kind === "terminal" && !request.id ? ++panel.terminals : 0;
  const id =
    request.id ??
    (path
      ? "code-" + (checkout ? checkout.cwd + "/" : "") + path
      : session
        ? "terminal-" + session
        : kind === "browser"
          ? "browser-" + serial
          : kind);
  let tab = panel.tabs.find((item) => item.id === id);
  if (!tab) {
    const name = path ? path.split("/").pop() : info.title;
    const title = request.url ? request.url.split("/")[2] : name;
    tab = { id, kind, title, symbol: info.symbol };
    panel.tabs.push(tab);
  }
  if (IN_CHECKOUT.has(kind)) tab.checkout = checkout;
  if (kind === "code") Object.assign(tab, { line: null, side: null });
  if (kind === "subagents") Object.assign(tab, { side: null, title: info.title });
  if (kind === "files") tab.reveal = null;
  if (kind === "diff") tab.branchRange = false;
  if (kind === "pull-request" && tab.link && !tab.link.viaIssue && request.link?.viaIssue)
    Object.assign(tab, request, { serial, link: tab.link });
  else Object.assign(tab, request, { serial });
  if (kind === "terminal" && request.terminalId != null && request.scriptId == null) {
    delete tab.scriptId;
    delete tab.previewUrl;
  }
  select(panel, tab);
}

const cwdOf = (thread, project) => thread.worktreePath ?? project?.workspaceRoot;

function toggle(panel) {
  if (panel.visible) {
    hide(panel);
    panel.full = false;
    panel.adding = false;
  } else if (panel.active) select(panel, panel.active);
  else activate(panel, "picker");
}

function openSurface(panel, threadId, kind, preview) {
  if (kind === "terminal") terminalRequest = threadId;
  activate(panel, kind === "browser" && preview ? { kind, url: preview } : kind);
}

function toggleSurface(panel, threadId, kind, live, preview) {
  if (panel.visible && panel.active?.kind === kind) return toggle(panel);
  const shell = live && kind === "terminal" && panel.tabs.find((tab) => tab.kind === kind);
  if (!shell) return openSurface(panel, threadId, kind, preview);
  terminalRequest = threadId;
  select(panel, shell);
}

function close(panel, tab, onClose) {
  const index = panel.tabs.indexOf(tab);
  if (index < 0) return;
  panel.tabs.splice(index, 1);
  onClose?.(tab);
  if (panel.active !== tab) return;
  const next = panel.tabs[index] ?? panel.tabs[index - 1];
  if (next) select(panel, next);
  else {
    panel.active = null;
    toggle(panel);
  }
}

/** The surfaces a new tab can show, each with the letter that opens it. */
function surfaceChoices(
  panel,
  thread,
  { preview, live, terminal, browser, device, hasPullRequest, hasLinkedItems },
) {
  const { threadId, noProject } = thread;
  const departed = thread.move?.state === "departed";
  const available = live
    ? liveSurfaces
        .filter(
          ({ kind }) =>
            (!noProject || (kind !== "diff" && kind !== "pull-request")) &&
            (terminal || kind !== "terminal") &&
            (device || kind !== "device") &&
            (browser || kind !== "browser"),
        )
        .concat(contributed)
    : surfaces;
  return available.map(({ kind, title, symbol, key }) => ({
    kind,
    title,
    symbol,
    letter: key,
    key: "surface-" + (isView(kind) ? kind : symbol),
    enabled:
      (kind !== "side-chat" || (live && !departed)) &&
      (kind !== "subagents" || live) &&
      (kind !== "pull-request" || hasPullRequest) &&
      (kind !== "linked" || hasLinkedItems),
    choose() {
      panel.adding = false;
      openSurface(panel, threadId, kind, preview);
    },
  }));
}

/** Opens the choice whose letter is pressed while `focus`, in the one child, has the keyboard. */
function byLetter(entries, focus, child) {
  const lettered = entries.filter(({ letter, enabled }) => letter && enabled);
  return ui.shortcuts(
    {
      keys: lettered.map(({ letter }) => letter.toLowerCase()),
      focus,
      onPress: ({ index }) => lettered[index].choose(),
    },
    [child],
  );
}

function surfaceMenu(panel, entries) {
  return ui.anchored(
    {
      anchor: "panel-new",
      side: "bottom",
      align: "start",
      gap: 4,
      onDismiss() {
        panel.adding = false;
      },
    },
    [
      byLetter(
        entries,
        entries.find(({ enabled }) => enabled).key,
        ui.menu(
          { key: "surface-menu", width: 200, label: "New tab" },
          entries.map(({ key, title, symbol, letter, enabled, choose }) =>
            ui.menuItem({
              key,
              title,
              symbol,
              disabled: !enabled,
              trailing: letter
                ? [label(letter, "meta", { color: enabled ? "text-weak" : "text-weaker" })]
                : undefined,
              onPress: choose,
            }),
          ),
        ),
      ),
    ],
  );
}

function picker(threadId, entries, height, live) {
  const list = col(
    { ...ui.track, key: "surface-list", w: "full", maxW: 320, gap: 2 },
    entries.map(({ kind, key, title, symbol, letter, enabled, choose }) => {
      const color = enabled ? "text-weak" : "text-weaker";
      return row(
        {
          key,
          h: ui.tabSize,
          w: "full",
          px: 10,
          gap: 6,
          align: "center",
          radius: ui.tabRadius(),
          ...(enabled
            ? {
                role: "button",
                label: title,
                focusable: true,
                hover: "surface-hover",
                onPress: choose,
              }
            : {
                role: "button",
                label: title,
                disabled: true,
              }),
        },
        [
          icon(symbol, enabled ? "icon-base" : "icon-weaker", 14, "extensions"),
          label(title, "control", { color, grow: 1, minW: 0, truncate: true }),
          !live && enabled && (kind === "diff" || kind === "pull-request")
            ? ui.slot({
                name: "git.summary",
                id: "summary-" + kind + "-" + threadId,
                input: { threadId, kind },
              })
            : null,
          letter
            ? row(
                {
                  w: 20,
                  h: 20,
                  radius: radius.sm,
                  center: true,
                  fill: "surface-1",
                  shadow: "ring",
                },
                [label(letter, "meta", { color })],
              )
            : null,
        ],
      );
    }),
  );
  return byLetter(
    entries,
    "surface-picker",
    col(
      {
        key: "surface-picker",
        focusable: true,
        exit: "none",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        align: "center",
        px: 16,
        pt: Math.min(96, Math.max(16, (height - 420) / 2)),
        pb: 16,
      },
      [list],
    ),
  );
}

const closeInset = 4;

function tabButton(panel, tab, maxW, closeTab) {
  const active = panel.active === tab;
  const { id, title } = tab;
  const status = tab.link?.state?.category ?? tab.link?.state;
  const chat = tab.status;
  const symbol =
    !active && chat?.needsYou
      ? "attention"
      : !active && chat?.working
        ? "working"
        : tab.kind === "issue" && status === "closed"
          ? "issue-closed"
          : status === "merged"
            ? "merge"
            : tab.symbol;
  const color =
    symbol === "attention"
      ? "status-warning"
      : symbol === "working"
        ? "text-interactive"
        : status === "open"
          ? "status-success"
          : status === "closed" && tab.kind === "pull-request"
            ? "status-danger"
            : status === "closed" || status === "merged"
              ? "text-interactive"
              : active
                ? "icon-strong"
                : "icon-base";
  const node = row(
    {
      key: "tab-" + id,
      h: ui.tabSize,
      maxW,
      shrink: false,
      align: "center",
      radius: ui.tabRadius(),
      pr: closeInset,

      hover: "surface-hover",
    },
    [
      ui.selection("panel-tabs", active),
      tooltip({ text: tab.path ?? title, side: "bottom" }, [
        row(
          {
            key: "panel-tab-" + id,
            role: "button",
            label: tab.path ?? title,
            selected: active,
            focusable: true,
            h: ui.tabSize,
            maxW: maxW - 24,
            minW: 0,
            pl: 10,
            pr: 4,
            gap: 6,
            align: "center",
            onPress: () => select(panel, tab),
          },
          [
            icon(symbol, color, 14, "grid", undefined, active),
            label(title, "control", {
              truncate: true,
              minW: 0,
              maxW: maxW - 58,
              color: active ? "text-strong" : "text-weak",
            }),
          ],
        ),
      ]),
      iconButton({
        key: "panel-close-" + id,
        title: "Close " + title,
        symbol: "close",
        size: ui.tabSize - 2 * closeInset,
        corner: radius.sm,
        onPress: () => closeTab(tab),
      }),
    ],
  );
  return active ? ui.layer(-1, node) : node;
}

function tabs(panel, width, entries, closeTab) {
  const choosing = panel.active.kind === "picker";
  const available = width - 2 * ui.track.pad - ui.tabSize - 2;
  const maxW = Math.max(80, Math.min(220, available - 24));
  return row({ ...ui.track, key: "panel-tabs", align: "center", gap: 2, h: ui.control.h }, [
    ui.scrollStrip({ active: "tab-" + panel.active.id, revision: panel.active.title }, [
      row(
        {
          key: "panel-scroll",
          maxW: available + 2,
          minW: 0,
          h: ui.tabSize + 2,
          m: -1,
          pad: 1,
          align: "center",
          gap: 2,
        },
        panel.tabs.map((tab) => tabButton(panel, tab, maxW, closeTab)),
      ),
    ]),
    choosing
      ? null
      : iconButton({
          key: "panel-new",
          title: "New tab",
          symbol: "plus",
          corner: ui.tabRadius(),
          pressed: !!panel.adding,
          onPress: () => {
            panel.adding = !panel.adding;
          },
        }),
    panel.adding && !choosing ? surfaceMenu(panel, entries) : null,
  ]);
}

function layout(
  thread,
  project,
  chrome,
  {
    bot,
    preview,
    projects,
    connected,
    terminal = true,
    browser = true,
    device = true,
    hasPullRequest,
    hasLinkedItems,
    sideChats = [],
    conversation,
    preferences,
    onCloseTab,
    onEndTerminal,
    drawView,
  },
) {
  const live = connected !== undefined;
  floatsOnClose = preferences?.["browser.floatOnClose"] !== false;
  const threadId = thread?.threadId;
  const panel = bot ? botPanel : threadId && state(threadId);
  const sizes = bot ? botWidth : threadWidth;
  for (const tab of panel?.tabs ?? []) {
    if (tab.kind !== "side-chat") continue;
    tab.status = sideChats.find((chat) => chat.threadId === tab.side.chat);
    if (tab.status) tab.title = tab.status.title;
  }
  const startIfEmpty = terminalRequest === threadId;
  terminalRequest = null;
  const visible = !!panel?.visible;
  const full = visible && panel.full;
  let sidebar = showSidebar !== false && (!visible || (!full && chrome.width >= 1080));
  const toggleLeft = chrome.titlebarInset ? chrome.titlebarInset + 8 : toggleRest;
  function toggleSidebar() {
    if (visible && (chrome.width < 1080 || chrome.width - sidebarWidth - 16 - 408 < 340))
      toggle(panel);
    showSidebar = !sidebar;
  }
  let sidebarSize = sidebar ? sidebarWidth : 8;
  let available = Math.max(0, chrome.width - sidebarSize - 16);
  let splitMax = available - 400 - 8;
  if (visible && !full && sidebar && splitMax < sizes.min) {
    sidebar = false;
    sidebarSize = 8;
    available = Math.max(0, chrome.width - sidebarSize - 16);
    splitMax = available - 400 - 8;
  }
  const expanded = full || (visible && splitMax < sizes.min);
  if (expanded) {
    sidebar = false;
    sidebarSize = 8;
  }
  if (panel) panel.covers = visible && splitMax < sizes.min;
  const max = Math.min(sizes.max, Math.max(sizes.min, splitMax));
  const width = Math.max(sizes.min, Math.min(max, sizes.preferred));
  const resizing = sizes.dragStart !== undefined;
  const motion = { moveFrame: true, slide: true, resizing };
  const divider =
    visible && !expanded
      ? ui.dragHandle(
          {
            horizontal: true,
            pitch: 1,
            onMove({ phase, steps, keyboard }) {
              sizes.dragStart ??= width;
              sizes.preferred = Math.max(
                sizes.min,
                Math.min(max, sizes.dragStart - steps * (keyboard ? 16 : 1)),
              );
              if (phase !== "move") sizes.dragStart = undefined;
            },
          },
          [
            box({
              key: "panel-resize",
              label: "Resize panel",
              focusable: true,
              w: 8,
              h: "full",
              shrink: false,
            }),
          ],
        )
      : null;
  const panelWidth = expanded ? Math.max(0, chrome.width - 16) : width;
  const panelHeight = Math.max(0, chrome.height - 65);
  const inset = expanded ? chrome.titlebarInset + 8 : 8;
  const active = visible ? panel.active : null;
  const sourceItem =
    active?.kind === "linked" || active?.kind === "issue" || active?.kind === "pull-request";
  const gallery = active?.kind === "gallery";
  const context = active?.kind === "context";
  const codeNeedsSize =
    active?.kind === "code" &&
    (ui.fileKind(active.path ?? "") !== null || /\.md$/i.test(active.path ?? ""));
  const slotInput =
    active && !bot && active.kind !== "picker" && active.kind !== "side-chat"
      ? {
          threadId,
          connected,
          project,
          ...(sourceItem
            ? {
                projects,
                selection: {
                  modelSelection: thread.modelSelection,
                  runtimeMode: thread.runtimeMode,
                },
              }
            : {}),
          cwd: active.checkout?.cwd ?? cwdOf(thread, project),
          branch: active.checkout ? active.checkout.branch : thread.branch,
          tab: active,
          ...(active.kind === "pull-request" && thread.pullRequest
            ? { pullRequest: thread.pullRequest }
            : {}),
          ...(active.kind === "terminal"
            ? {
                startIfEmpty,
                browser,
                terminalIds: panel.tabs.flatMap((t) =>
                  t.terminalId == null ? [] : [t.terminalId],
                ),
              }
            : {}),
          ...(active.kind === "browser" ? { preferences } : {}),
          ...(active.kind === "browser" || active.kind === "terminal" ? { covers: expanded } : {}),
          ...(active.kind === "browser" ||
          active.kind === "device" ||
          active.kind === "terminal" ||
          sourceItem ||
          gallery ||
          context ||
          codeNeedsSize ||
          (active.kind === "code" && panelWidth < 128)
            ? { width: panelWidth }
            : {}),
          ...(active.kind === "browser" ||
          active.kind === "device" ||
          active.kind === "terminal" ||
          sourceItem ||
          gallery ||
          codeNeedsSize ||
          (active.kind === "code" && panelHeight < 196)
            ? { height: panelHeight }
            : {}),
        }
      : null;
  const surface =
    slotInput &&
    ui.slot({
      name: "panel.right",
      id: "surface-" + threadId + "-" + active.id,
      input: slotInput,
    });
  const pullRequestLinked = hasPullRequest ?? Boolean(thread?.pullRequest);
  const linkedItemsPresent = hasLinkedItems ?? Boolean(pullRequestLinked || thread?.issues?.length);
  const entries =
    visible && !bot
      ? surfaceChoices(panel, thread, {
          preview,
          live,
          terminal,
          browser,
          device,
          hasPullRequest: pullRequestLinked,
          hasLinkedItems: linkedItemsPresent,
        })
      : [];
  const closeTab = (tab) => {
    if (tab.kind === "terminal" && onEndTerminal) return onEndTerminal(threadId, tab);
    close(panel, tab, onCloseTab && ((closed) => onCloseTab(threadId, closed)));
  };
  const threadBody = () => [
    row(
      {
        key: "panel-header",
        w: "full",
        h: 48,
        shrink: false,
        align: "center",
        pl: inset,
        pr: toggleInset,
      },
      [
        tabs(panel, panelWidth - inset - actionsWidth, entries, closeTab),
        box({ grow: 1, minW: ui.toolbarLayout.groupGap }),
        iconButton({
          key: "panel-expand",
          title: full ? "Restore panel" : "Expand panel",
          symbol: full ? "restore" : "expand",
          onPress: () => {
            panel.full = !panel.full;
          },
        }),
      ],
    ),
    ui.divider(),
    ui.motion({ key: "panel-body", w: "full", grow: 1, minH: 0 }, [
      active.kind === "picker"
        ? picker(threadId, entries, chrome.height, live)
        : isView(active.kind)
          ? drawView(active.kind.slice(5), panelWidth, panelHeight, thread)
          : active.side && holdsThread(active)
            ? col({ key: "side-chat", w: "full", grow: 1, minH: 0 }, [
                active.kind === "subagents"
                  ? col({ key: "subagent-over", w: "full", h: 41, shrink: false }, [surface])
                  : null,
                ui.slot({
                  name: "thread.side",
                  id: "side-" + threadId + "-" + active.id,
                  input: {
                    ...conversation,
                    threadId,
                    tab: {
                      id: active.id,
                      kind: active.kind,
                      title: active.title,
                      side: active.side,
                    },
                  },
                }),
              ])
            : surface,
    ]),
  ];
  const content = visible
    ? ui.motion(
        {
          ...motion,
          key: "panel",
          exit: "slide-right:8 spring:0.3",
          w: panelWidth,
          h: "full",
          shrink: false,
          radius: radius.panel,
          fill: "bg-base",
          shadow: "raised",
          instantEntrances: true,
        },
        [
          col({ w: "full", h: "full", radius: radius.panel, clip: true }, [
            ...(bot ? [bot.draw(chrome)] : threadBody()),
          ]),
        ],
      )
    : null;
  const toggleButton = panel
    ? row(
        {
          key: "panel-toggle",
          pin: { right: 16, top: 14 },
          pad: 4,
          radius: radius.panel,
          fill: "bg-base",
        },
        [
          ui.shortcuts(
            {
              commands: [
                "rightPanel.toggle",
                ...(terminal && !bot ? ["terminal.toggle"] : []),
                ...(bot || thread.noProject ? [] : ["diff.toggle"]),
              ],
              onPress: ({ command }) =>
                command === "rightPanel.toggle"
                  ? toggle(panel)
                  : toggleSurface(panel, threadId, command.split(".")[0], live, preview),
            },
            [
              iconButton({
                key: "right-panel",
                title: visible ? "Hide right panel" : "Show right panel",
                symbol: "panel",
                pressed: visible,
                onPress: () => toggle(panel),
              }),
            ],
          ),
        ],
      )
    : null;
  return {
    visible,
    active: visible ? panel.active.kind : null,
    full: expanded,
    sidebar,
    headerInset: sidebar ? 20 : toggleLeft + ui.toolbarLayout.size,
    sidebarToggle: expanded
      ? null
      : row({ key: "sidebar-toggle", pin: { left: toggleLeft, top: 18 } }, [
          ui.shortcuts({ commands: ["sidebar.toggle"], onPress: toggleSidebar }, [
            iconButton({
              key: "toggle",
              title: sidebar ? "Hide sidebar" : "Show sidebar",
              symbol: "sidebar",
              active: sidebar,
              onPress: toggleSidebar,
            }),
          ]),
        ]),
    compact: visible && !expanded && available - width - 8 < 520,
    sidebarWidth,
    sidebarSize,
    sidebarResizing: sidebarDrag !== undefined,
    sidebarResize: sidebar
      ? ui.dragHandle(
          {
            horizontal: true,
            pitch: 1,
            onMove({ phase, steps, keyboard }) {
              sidebarDrag ??= sidebarWidth;
              sidebarWidth = Math.min(
                sidebarRange.max,
                Math.max(sidebarRange.min, sidebarDrag + steps * (keyboard ? 16 : 1)),
              );
              if (phase !== "move") sidebarDrag = undefined;
            },
          },
          [
            box({
              key: "sidebar-resize",
              label: "Resize sidebar",
              focusable: true,
              w: 8,
              ml: -8,
              h: "full",
              shrink: false,
            }),
          ],
        )
      : null,
    motion,
    divider,
    toggleButton,
    frame: ui.slideWidth({ id: "panel", width: visible ? panelWidth + 2 : 2, instant: resizing }, [
      col({ key: "panel-clip", m: -1, pad: 1, clip: true, shrink: false }, [content]),
    ]),
  };
}

function frame(panel, sidebar, children, ...overlays) {
  return ui.row({ w: "full", h: "full", fill: "bg-weak", py: 8, pr: 8 }, [
    ui.slideWidth({ id: "sidebar", width: panel.sidebarSize, instant: panel.sidebarResizing }, [
      col({ key: "sidebar-clip", h: "full", shrink: false, clip: true }, [sidebar]),
    ]),
    panel.sidebarResize,
    panel.full
      ? null
      : ui.motion(
          {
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
            ui.motion(
              {
                key: "page-content",
                radius: radius.panel,
                clip: true,
                w: "full",
                grow: 1,
                minH: 0,
              },
              children,
            ),
          ],
        ),
    panel.divider,
    panel.frame,
    panel.toggleButton,
    panel.sidebarToggle,
    ...overlays,
  ]);
}

module.exports = {
  frame,
  layout,
  contribute,
  closeTabs,
  toggleInset,
  open(id, tab, from) {
    const panel = state(id);
    const shown = tab.kind === "subagents" && tab.side && from && showing(panel, from);
    if (shown?.kind === "subagents")
      tab = { ...tab, side: { ...tab.side, from: { title: shown.title, side: shown.side } } };
    if (tab.uncoverThread) {
      panel.full = false;
      if (panel.covers) hide(panel);
      return;
    }
    if (tab.floatAt) {
      floatPlace = tab.floatAt;
      return;
    }
    if (tab.closeFloat) {
      panel.floating = null;
      return;
    }
    if (tab.close || tab.closeBrowserTab)
      return close(
        panel,
        panel.tabs.find((item) =>
          tab.close ? item.id === tab.close : item.browserTabId === tab.closeBrowserTab,
        ),
      );
    if (tab.side?.chat) {
      const existing = showing(panel, tab.side.chat);
      if (existing) return select(panel, existing);
    }
    if (tab.browserTabId != null) {
      const existing = panel.tabs.find((item) => item.browserTabId === tab.browserTabId);
      if (existing) {
        Object.assign(existing, tab);
        return select(panel, existing);
      }
    }
    if (tab.terminalId != null) {
      const existing = panel.tabs.find((item) => item.terminalId === tab.terminalId);
      if (existing) return select(panel, existing);
    }
    activate(panel, tab);
  },
  /** Shows the page of a Browser tab small over its thread, unless the panel shows it. */
  float(id, tab) {
    const panel = state(id);
    let floating = panel.tabs.find((item) => item.browserTabId === tab.browserTabId);
    if (floating) Object.assign(floating, tab);
    else {
      floating = { ...tab, symbol: kinds.get(tab.kind).symbol, serial: ++panel.serial };
      panel.tabs.push(floating);
    }
    panel.active ??= floating;
    if (!panel.visible || panel.active !== floating) panel.floating = floating;
  },
  /** The page that floats over the thread, and where a person left the last one. */
  floating(id) {
    const { tabs: open, floating } = panels.get(id) ?? {};
    if (!floating || !open.includes(floating)) return null;
    return { browserTabId: floating.browserTabId, place: floatPlace };
  },
  /** Shows the question that ending the shell of `tabId` waits for. */
  askToEnd(id, tabId) {
    const panel = panels.get(id);
    const tab = panel?.tabs.find((entry) => entry.id === tabId);
    if (!tab) return;
    tab.ending = tab.terminalId;
    select(panel, tab);
  },
  /** The thread whose panel shows the side chat or subagent `chat`, the `selected` one first. */
  hostOf(chat, selected) {
    const hosts = [...panels].flatMap(([id, panel]) => (showing(panel, chat) ? [id] : []));
    return hosts.includes(selected) ? selected : hosts.at(-1);
  },
  /** Gives a tab the side chat its request started. False when the tab closed meanwhile. */
  sideChatStarted(id, { tabId, chat }) {
    const tab = panels.get(id)?.tabs.find((entry) => entry.id === tabId);
    if (tab) tab.side = { chat };
    return !!tab;
  },
  closeSideChat(chat) {
    for (const panel of panels.values()) {
      const tab = showing(panel, chat);
      if (tab?.kind === "subagents") Object.assign(tab, { side: null, title: "Subagents" });
      else if (tab) close(panel, tab);
    }
  },
  title(id, { tabId, title }) {
    const tab = state(id).tabs.find((entry) => entry.id === tabId);
    if (tab) tab.title = title;
  },
  session() {
    const savedEntries = [];
    for (const [id, panel] of panels.entries()) {
      const savedTabs = [];
      for (const tab of panel.tabs) {
        if (tab.kind === "picker" || !kinds.has(tab.kind)) continue;
        const saved = {
          id: tab.id,
          kind: tab.kind,
          title: tab.title,
          symbol: tab.symbol,
        };
        if (tab.path) saved.path = tab.path;
        if (tab.url) saved.url = tab.url;
        if (tab.browserTabId != null) saved.browserTabId = tab.browserTabId;
        if (tab.terminalId != null) saved.terminalId = tab.terminalId;
        if (tab.link) saved.link = tab.link;
        if (tab.side) saved.side = tab.side;
        if (tab.checkout) saved.checkout = tab.checkout;
        savedTabs.push(saved);
      }
      if (!savedTabs.length) continue;
      const activeId = savedTabs.some((t) => t.id === panel.active?.id)
        ? panel.active.id
        : savedTabs[0].id;
      savedEntries.push([
        id,
        {
          visible: Boolean(panel.visible),
          full: Boolean(panel.full),
          activeId,
          tabs: savedTabs,
        },
      ]);
    }
    const savedPanels = Object.fromEntries(savedEntries.slice(-24));
    return {
      showSidebar: showSidebar !== false,
      preferredWidth: savedWidth(threadWidth),
      botInspectorWidth: savedWidth(botWidth),
      botInspectorOpen: botPanel.visible,
      sidebarWidth: Math.round(sidebarDrag ?? sidebarWidth),
      ...(floatPlace ? { floatPlace } : {}),
      ...(Object.keys(savedPanels).length ? { panels: savedPanels } : {}),
    };
  },
  restore(saved) {
    showSidebar ??= saved?.showSidebar !== false;
    for (const [sizes, width] of [
      [threadWidth, saved?.preferredWidth],
      [botWidth, saved?.botInspectorWidth],
    ])
      if (width >= sizes.min && width <= sizes.max) sizes.preferred = width;
    botPanel.visible = saved?.botInspectorOpen !== false;
    floatPlace ??= saved?.floatPlace ?? null;
    if (
      Number.isFinite(saved?.sidebarWidth) &&
      saved.sidebarWidth >= sidebarRange.min &&
      saved.sidebarWidth <= sidebarRange.max
    )
      sidebarWidth = saved.sidebarWidth;
    if (saved?.panels && typeof saved.panels === "object") {
      for (const [id, entry] of Object.entries(saved.panels)) {
        if (panels.has(id) || !Array.isArray(entry?.tabs)) continue;
        const restoredTabs = [];
        let maxTerminal = 0;
        let maxBrowser = 0;
        for (const raw of entry.tabs) {
          const info = kinds.get(raw?.kind);
          if ((!info && !isView(raw?.kind)) || raw.kind === "picker" || typeof raw.id !== "string")
            continue;
          if (
            raw.kind === "side-chat" &&
            typeof (raw.side?.chat ?? raw.side?.requestId) !== "string"
          )
            continue;
          const terminalMatch = /^terminal-(\d+)$/.exec(raw.id);
          if (terminalMatch) maxTerminal = Math.max(maxTerminal, Number(terminalMatch[1]));
          const browserMatch = /^browser-(\d+)$/.exec(raw.id);
          if (browserMatch) maxBrowser = Math.max(maxBrowser, Number(browserMatch[1]));
          restoredTabs.push({
            id: raw.id,
            kind: raw.kind,
            title: typeof raw.title === "string" ? raw.title : (info?.title ?? "Extension"),
            symbol: typeof raw.symbol === "string" ? raw.symbol : (info?.symbol ?? "extensions"),
            serial: 1,
            ...(typeof raw.path === "string" ? { path: raw.path } : {}),
            ...(typeof raw.url === "string" ? { url: raw.url } : {}),
            ...(typeof raw.browserTabId === "string" ? { browserTabId: raw.browserTabId } : {}),
            ...(Number.isInteger(raw.terminalId) ? { terminalId: raw.terminalId } : {}),
            ...(raw.link && typeof raw.link === "object" ? { link: raw.link } : {}),
            ...(typeof raw.checkout?.cwd === "string" ? { checkout: raw.checkout } : {}),
            ...(raw.kind === "side-chat" ? { side: raw.side } : {}),
            ...(raw.kind === "subagents"
              ? { side: typeof raw.side?.chat === "string" ? raw.side : null }
              : {}),
          });
        }
        if (!restoredTabs.length) continue;
        const active = restoredTabs.find((tab) => tab.id === entry.activeId) ?? restoredTabs[0];
        panels.set(id, {
          visible: Boolean(entry.visible),
          full: Boolean(entry.full),
          tabs: restoredTabs,
          active,
          serial: Math.max(restoredTabs.length, maxBrowser),
          terminals: maxTerminal,
        });
      }
    }
  },
  setSidebar(visible) {
    showSidebar = visible;
  },
  remove(id) {
    panels.delete(id);
  },
};
