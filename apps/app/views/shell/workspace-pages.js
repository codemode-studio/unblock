const { isRunning } = require("./automation-runs");
const remote = require("./remote");
const rpc = require("./rpc");
const onlyPage = require("@unblock/onlyPage");
const inboxView = require("./inbox");
const createSettingsView = require("./settings");
const { displayName, entryOf } = require("./pickers");
const { ask: askSnooze } = require("./snooze");
const { snoozeTimes, snoozeUntil } = require("./time");

function inboxItemStatus(entry) {
  return entry.doneAt ? "done" : entry.snoozedUntil ? "snoozed" : "active";
}

function inboxItemUnseenActive(entry) {
  return !entry.seenAt && !entry.doneAt && !entry.snoozedUntil;
}
const { usageRows } = require("./providers");
const references = require("./references");
const drafts = require("./drafts");
const { readyProvider } = require("./usage-limits");
const {
  agentIcon,
  anchored,
  menuLayout,
  botPortrait,
  box,
  button,
  col,
  confirmDialog,
  divider,
  slot,
  windowDrag,
  menu,
  menuDivider,
  feedback,
  icon,
  setExtensionIcons,
  iconButton,
  label,
  menuItem,
  menuItems,
  openUrl,
  pageHeader,
  popover,
  radius,
  row,
  emptyState,
  undoToast,
} = require("./view");

const lostThread = "Connection lost. Check the thread before trying again.";
const lostInbox = "Connection lost. Check the inbox before trying again.";
const lostBot = "Connection lost. Check the bot before trying again.";
const lostSetting = "Connection lost. Check the setting before trying again.";

const accessOptions = [
  { key: "approval-required", title: "Approval", symbol: "ask" },
  { key: "auto-accept-edits", title: "Accept edits", symbol: "accept-edits" },
  { key: "auto", title: "Approve for me", symbol: "access" },
  { key: "full-access", title: "Full access", symbol: "full-access", warning: true },
];

const reasonLabels = {
  review_requested: "Review requested",
  assigned: "Assigned",
  mentioned: "Mentioned",
  authored: "Authored",
};

const outgoing = [];
let serial = 0;
let currentPage = null;
let currentDialog = null;
const active = () => currentDialog ?? currentPage;
let onSelect = null;
let activeThread = null;
const ctx = {
  connected: false,
  projects: new Map(),
  projectById: new Map(),
  threads: new Map(),
  now: Date.now(),
  get activeThread() {
    return activeThread;
  },
  workflowsWaiting: 0,
  sync: null,
  extensionProblems: new Map(),
  generations: new Map(),
  machineKey: null,
  localMachine: null,
  get bots() {
    return homes.here.items;
  },
  space: null,
  spaceKey: null,
  localSetting,
  describeSetting,
  playSound: null,
  machineIcons: require("./machine-icons")({
    invoke,
    chosen: () => localSetting("machines.icons")?.value,
  }),
  get preferences() {
    const { local } = settings;
    if (preferences.from !== local) {
      preferences = {
        from: local,
        values: Object.fromEntries(local.map(({ id, value }) => [id, value])),
      };
    }
    return preferences.values;
  },
};
let preferences = { from: null, values: {} };

let providers = null;
let providersKey = null;
let providersError = null;
const usage = { key: null, providers: null, error: null };

const inbox = {
  source: "all",
  views: {},
  choices: null,
  choicesKey: null,
  listWidth: null,
  global: true,
  listedSource: null,
  listedInput: null,
  allCount: null,
  items: [],
  query: "",
  queryVersion: 0,
  unread: 0,
  unreadStream: null,
  allStream: null,
  allStreamSynced: false,
  stale: false,
  narrowed: null,
  most: inboxView.PAGE,
  more: false,
  matchingUnread: 0,
  counts: { active: 0, snoozed: 0, done: 0 },
  sources: [],
  selectedId: null,
  loaded: false,
  listedNarrowed: false,
  listKey: null,
  refreshKey: null,
  actionKey: null,
  actionMeta: null,
  /** What was hidden and can still be brought back from its toast. */
  undos: [],
  startKey: null,
  startItem: null,
  follow: false,
  linkRetryKey: null,
  pendingLink: null,
  workspace: null,
  accessMode: null,
  error: null,
};

/** What draws the Inbox's list, for the next window to start with. */
const LISTED_INBOX = [
  "loaded",
  "items",
  "selectedId",
  "sources",
  "counts",
  "allCount",
  "more",
  "matchingUnread",
  "choices",
  "listedInput",
  "listedNarrowed",
];

const bots = {
  selectedId: null,
  /** The open bot as it was last listed. */
  shown: null,
  /** The bots found on another machine, until the rest of the window has followed them. */
  arrived: [],
  generation: undefined,
  getKey: null,
  getBotId: null,
  activityKey: null,
  activityBotId: null,
  activityByBot: new Map(),
  pairChat: null,
  pairKey: null,
  details: new Map(),
  menu: false,
  moveMenu: null,
  confirmDelete: null,
  deleteKey: null,
  deleteBotId: null,
  error: null,
};

const settings = {
  local: [],
  userLocal: null,
  userRead: null,
  localUi: { pages: [], sections: [] },
  links: [],
  target: null,
  scope: null,
  pageScopes: new Map(),
  spaceCache: new Map(),
  remoteCache: new Map(),
  remoteWrites: new Map(),
  remoteWriteFailed: false,
  remote: null,
  remoteUi: null,
  pendingRemoteUi: null,
  requested: null,
  requestedFrom: null,
  listKey: null,
  uiKey: null,
  linksKey: null,
  remoteKey: null,
  remoteUiKey: null,
  writeKey: null,
  writeInput: null,
  writeTarget: null,
  writeScope: null,
  group: "all",
  filter: "",
  editingId: null,
  error: null,
};

const handoff = {
  threadId: null,
  options: [],
  loaded: false,
  selectedMachine: null,
  selectedProject: null,
  checkedMachines: new Set(),
  optionsKey: null,
  checkKey: null,
  checkMachine: null,
  moveKey: null,
  cancelKey: null,
  result: null,
  allowForceCancel: false,
  error: null,
};

const pages = new Map();
const inlinePages = new Set(["inbox", "bots", "automations", "machines", "extensions"]);
let external;

function openExternal(url) {
  if (/^https?:\/\//.test(url)) external = { key: "source-external-" + ++serial, url };
}

function externalLink() {
  if (!external) return null;
  const link = external;
  external = null;
  return openUrl({ ...link, autoOpen: true }, [box({ w: 0, h: 0 })]);
}

const loaders = {
  setup: () => require("./setup"),
  machines: () => require("./machines"),
  automations: () => require("./automations"),
  extensions: () => require("./extensions"),
};
const spaceManager = require("./spaces")({ ctx, invoke, open });
const extensionViews = require("./extension-views")({ ctx, invoke, subscribe, unsubscribe });
const VIEW = "view:";
const isView = (page) => typeof page === "string" && page.startsWith(VIEW);
let extensionWatch;
const assets = new Map();
let iconsKey, viewsKey;
let appearance = "dark",
  themeStream,
  followedTheme,
  shownTheme;
function localSetting(id) {
  return settings.local.find((entry) => entry.id === id);
}
/** How Settings shows the setting `id`: the icon of its page and its values as text. */
function describeSetting(id) {
  const setting = localSetting(id);
  if (!setting) return null;
  return {
    symbol: settings.localUi.pages.find((page) => page.id === setting.ui?.page)?.icon,
    text(value) {
      if (typeof value?.model !== "string") return createSettingsView.valueText(setting, value);
      ensureProviders();
      const { instanceId, agent, model } = value;
      return displayName(entryOf(providers ?? [], instanceId ?? agent, model)?.model, model);
    },
  };
}
function followTheme() {
  const selected = localSetting("themes.selected")?.value;
  const scheme =
    selected?.scheme === "light" || selected?.scheme === "dark" ? selected.scheme : appearance;
  const id = selected?.[scheme];
  if (!id) return;
  const key = JSON.stringify([
    scheme,
    id,
    selected.sans,
    selected.mono,
    selected.sansSize,
    selected.monoSize,
  ]);
  if (followedTheme === key) return;
  followedTheme = key;
  unsubscribe(themeStream);
  themeStream = subscribe("themes.resolved", { id, appearance: scheme });
}
function systemAppearance(value) {
  appearance = value;
  ctx.appearance = value;
  followTheme();
}
function loadAssets(kind) {
  const needed = Array.from(assets.values()).some((status) =>
    kind === "icons" ? status.hasIcons || status.icon?.includes("/") : status.views?.length,
  );
  const kept = (ctx[kind] ?? []).filter((asset) => assets.has(asset.extensionId));
  ctx[kind] = needed ? kept : [];
  if (kind === "icons") setExtensionIcons(ctx.icons);
  return needed ? invoke("extensions." + kind, {}) : null;
}
const extensionIcons = new Map();
const extensionStates = new Map();
function enabled(id) {
  const state = extensionStates.get(id);
  return !state || state === "active" || state === "warning";
}

function running(id) {
  const state = extensionStates.get(id);
  return state === "active" || state === "warning";
}

function trackAvailability(status) {
  ctx.generations.set(status.id, status.generation);
  if (status.error) ctx.extensionProblems.set(status.id, status);
  else ctx.extensionProblems.delete(status.id);
  extensionIcons.set(status.id, status.icon);
  extensionStates.set(
    status.id,
    status.error && status.state === "active" ? "warning" : status.state,
  );
  if (
    status.state === "active" &&
    (status.hasIcons || status.icon?.includes("/") || status.views?.length)
  )
    assets.set(status.id, status);
  else assets.delete(status.id);
}

const INVITATION_LIFE = 5 * 60_000;
let arrivedInvitation = null;

/** Opens Set up machine with a pairing link the system handed the app, once the kernel answers. */
function openInvitation(link) {
  arrivedInvitation = link === undefined ? arrivedInvitation : link && { link, at: Date.now() };
  if (!arrivedInvitation || !ctx.connected || !ctx.extensionStates) return;
  const { link: invitation, at } = arrivedInvitation;
  arrivedInvitation = null;
  if (Date.now() - at < INVITATION_LIFE) open("machines", { invitation });
}

function extensionChanges(events) {
  const hadMachines = enabled("machines");
  const hadShortcuts = enabled("shortcuts");
  for (const event of events) {
    if (event._tag === "Snapshot") {
      extensionStates.clear();
      ctx.extensionProblems.clear();
      assets.clear();
      for (const status of event.extensions) trackAvailability(status);
    } else if (event._tag === "Updated") trackAvailability(event.status);
    else if (event._tag === "Removed") {
      extensionStates.set(event.id, "removed");
      ctx.extensionProblems.delete(event.id);
      assets.delete(event.id);
    }
  }
  ctx.extensionStates = extensionStates;
  if (events.some((event) => event._tag === "Updated" && event.status.id === "themes")) {
    followedTheme = null;
    followTheme();
  }
  iconsKey = loadAssets("icons");
  viewsKey = loadAssets("views");
  for (const event of events)
    if (event._tag === "Updated") extensionViews.reloaded(event.status.id);
  if (
    isView(currentPage) &&
    !Array.from(assets.values()).some(({ views }) =>
      views?.includes(currentPage.slice(VIEW.length)),
    )
  )
    currentPage = null;
  if (hadMachines && !enabled("machines")) {
    ctx.localMachine = ctx.machineKey = settings.linksKey = null;
    settings.links = [];
    if (settings.target || settings.requested) selectMachine(null);
  }
  openInvitation();
  pages.get("extensions")?.updateStatuses(events);
  pages.get("automations")?.extensionsChanged();
  const inboxSources = new Set([
    "inbox",
    "source-control",
    ...(inbox.sources ?? []).map((s) => s.id),
  ]);
  if (
    currentPage === "inbox" &&
    events.some((event) => {
      if (event._tag === "Snapshot") return false;
      const id = event.status?.id ?? event.id;
      return !id || inboxSources.has(id);
    })
  ) {
    fetchInbox();
  }
  if (!enabled(currentDialog)) currentDialog = null;
  if (!enabled(currentPage)) {
    hidePage(currentPage);
    currentPage = null;
    inbox.follow = false;
  }
  followBots();
  updates.follow();
  followInboxUnread();
  followInboxAll();
  waiting.follow();
  synced.follow();
  if (!hadShortcuts && enabled("shortcuts"))
    outgoing.push({
      id: "app:shortcuts",
      method: "stream.subscribe",
      params: { id: "shortcuts.bindings", input: {} },
    });
}
let setupCheck;
let setupSave;
let setupNotice;
let initial = true;

function initialWorkspace(empty) {
  if (!initial || !settings.subscribed) return false;
  initial = false;
  if (!empty) return false;
  if (!active() && !ctx.preferences["threads.defaultModel"])
    setupCheck = invoke("extensions.setupStatus", {});
  return true;
}

function completeSetup() {
  if (setupSave || !ctx.connected) return;
  setupNotice = null;
  setupSave = invoke("extensions.completeSetup", {});
}

function setupFailure() {
  setupNotice = () => ({
    key: "setup-error",
    tone: "error",
    title: "Setup",
    message: "Couldn’t mark setup as complete.",
    action: ctx.connected ? { key: "setup-retry", title: "Retry", onPress: completeSetup } : null,
    dismiss: () => {
      setupNotice = null;
    },
  });
}

function subscribe(id, input, space, machine) {
  return request("stream.subscribe", { id, input }, space, machine);
}

function unsubscribe(requestId, space) {
  if (!requestId) return;
  request("@effect/rpc/Interrupt", { requestId }, space);
}

const updates = require("./updates")({
  subscribe,
  unsubscribe,
  invoke,
  active: () => extensionStates.get("updater") === "active",
  openAbout: () => openSettings("about"),
  confirm() {
    if (currentDialog === "settings") clearSettingsScope();
    currentDialog = "update";
  },
});

function openSettings(group, machine, section = null) {
  open("settings");
  settings.group = group;
  settings.revealed = section;
  if (machine !== undefined) {
    settings.pageScopes.set(group, { space: null, machine });
    applyPageScope(group);
  }
}

function followInboxUnread() {
  const loaded = extensionStates.get("inbox") === "active";
  if (loaded && !inbox.unreadStream) {
    inbox.unreadStream = subscribe("inbox.unread", {});
  }
  if (!loaded && inbox.unreadStream) {
    unsubscribe(inbox.unreadStream);
    inbox.unreadStream = null;
  }
}

/** Follows a stream on every page while its extension runs. `take` gets undefined once it doesn't. */
function watched(extension, stream, take) {
  let key = null;
  let generation;
  return {
    follow() {
      const loaded = running(extension);
      const now = ctx.generations.get(extension);
      if (!loaded || generation !== now) {
        unsubscribe(key);
        key = null;
      }
      if (!loaded) take();
      else if (!key) {
        generation = now;
        key = subscribe(stream, {});
      }
    },
    receive(frame) {
      if (!key || frame.id !== key) return false;
      if (!frame.chunk) key = null;
      const latest = frame.result?.at?.(-1)?.item;
      return (latest && take(latest)) || { sameStructure: true };
    },
    lost() {
      key = null;
    },
  };
}

const waiting = watched("workflows", "workflows.waiting", ({ count } = { count: 0 }) => {
  const changed = count !== ctx.workflowsWaiting;
  ctx.workflowsWaiting = count;
  return changed;
});
/** What of `status` tells that a project here changed, which the sidebar only hears with threads. */
const projectsIn = (status) =>
  JSON.stringify([
    status?.offers?.map(({ key }) => key),
    [...(status?.changes ?? []), ...(status?.held ?? [])]
      .filter(({ key }) => key.startsWith("project"))
      .map(({ id, key, undone, approval }) => [id ?? key, undone, approval?.hash]),
  ]);
const synced = watched("sync", "sync.changes", (status = null) => {
  if (ctx.sync && status && projectsIn(ctx.sync) !== projectsIn(status)) ctx.projectsChanged?.();
  ctx.sync = status;
  return true;
});

function followInboxAll() {
  const want = currentPage === "inbox" && extensionStates.get("inbox") === "active";
  if (want && !inbox.allStream) {
    inbox.allStreamSynced = false;
    inbox.allStream = subscribe("inbox.all", { changesOnly: true });
  }
  if (!want && inbox.allStream) {
    unsubscribe(inbox.allStream);
    inbox.allStream = null;
    inbox.allStreamSynced = false;
  }
}

function request(method, params, space, machine) {
  const key = "pages:" + ++serial;
  outgoing.push(remote.to(machine, { id: key, method, params, ...(space ? { space } : {}) }));
  return key;
}

function invoke(id, input, space, machine) {
  return request("command.invoke", { id, input }, space, machine);
}

function close(result) {
  if (currentDialog) {
    if (currentDialog === "settings") {
      clearSettingsScope();
      if (currentPage === "machines") pages.get("machines")?.refresh();
    }
    if (currentDialog === "setup" && result?.completed) completeSetup();
    if (currentDialog === "palette") paletteView.closed();
    currentDialog = null;
    return;
  }
  showThread();
}

function hidePage(page) {
  if (page === "inbox") {
    inboxController.hide();
    if (inbox.allStream) {
      unsubscribe(inbox.allStream);
      inbox.allStream = null;
      inbox.allStreamSynced = false;
    }
  } else pages.get(page)?.hide?.();
}

function showThread() {
  if (currentDialog === "settings") clearSettingsScope();
  if (currentDialog === "palette") paletteView.closed();
  currentDialog = null;
  setupCheck = null;
  inbox.follow = false;
  hidePage(currentPage);
  currentPage = null;
}

/** `machine` is the name of the linked machine it is on, for one the sidebar may not list. */
function activateThread(threadId, machine) {
  if (!threadId) return;
  onSelect?.(threadId, undefined, undefined, machine);
}

function openProject(project) {
  const latest = [...ctx.threads.values()]
    .filter(
      (thread) =>
        !thread.noProject &&
        thread.projectId === project.id &&
        thread.section !== "settled" &&
        thread.section !== "snoozed",
    )
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  onSelect?.(latest ? latest.threadId : "new", latest ? undefined : project);
}

const paletteView = require("./palette")({
  ctx,
  invoke,
  request,
  close: () => {
    if (currentDialog === "palette") close();
  },
  selectThread: activateThread,
  startThread: (project) => onSelect?.("new", project),
  openProject,
  pageActions,
  contextActions,
  extensionIcon: (id) => extensionIcons.get(id),
});

function openSettingsSection(group, initialProjectId = null, initialProjectTab = null) {
  currentDialog = "settings";
  settings.editingId = null;
  settings.initialProjectId = initialProjectId;
  settings.initialProjectTab = initialProjectTab;
  const pageId = initialProjectId ? "projects" : group;
  settings.group = pageId;
  resetSettingsSession();
  settingsView.onOpen();
  applyPageScope(pageId);
  fetchSettings();
}

function pageAction(id, title, symbol, extension = id) {
  return (
    enabled(extension) && {
      id,
      title,
      symbol,
      run() {
        close();
        open(id);
      },
    }
  );
}

function settingsAction(id, title, symbol, group, extension = "settings") {
  return (
    enabled(extension) && {
      id,
      title,
      symbol,
      detail: "Settings",
      run() {
        close();
        openSettingsSection(group);
      },
    }
  );
}

function pageActions() {
  const update = updates.step();
  return [
    update && {
      id: "update",
      title: update.title,
      symbol: "update",
      run() {
        close();
        update.run();
      },
    },
    ctx.connected && {
      id: "add-project",
      title: "Add project",
      symbol: "folder",
      terms: "new create open folder clone git",
      run() {
        close();
        ctx.addProjectFromPalette();
      },
    },
    pageAction("inbox", "Open inbox", "inbox"),
    pageAction("settings", "Open settings", "settings"),
    pageAction("extensions", "Open extensions", "extensions"),
    pageAction("automations", "Open automations", "automations"),
    pageAction("machines", "Open machines", "machines"),
    ...extensionViews.list("page").map((view) => ({
      id: VIEW + view.id,
      title: "Open " + view.title,
      symbol: view.icon ?? "extensions",
      run() {
        close();
        open(VIEW + view.id);
      },
    })),
    pageAction("new-space", "New space", "plus", "spaces"),
    pageAction("spaces", "Manage spaces", "group"),
    pageAction("setup", "Open setup", "book"),
    settingsAction("settings-providers", "Open providers", "circuitry", "providers"),
    settingsAction("settings-appearance", "Open appearance", "palette", "themes"),
    settingsAction("settings-shortcuts", "Open keyboard shortcuts", "keyboard", "shortcuts"),
    settingsAction("settings-notifications", "Open notification settings", "bell", "notifications"),
    settingsAction("settings-threads", "Open thread settings", "chat", "threads"),
    settingsAction("settings-projects", "Open project settings", "folder", "projects"),
    enabled("bots") && {
      id: "bots",
      title: "Open bots",
      symbol: "bot",
      run() {
        close();
        open("bots");
      },
    },
  ].filter(Boolean);
}

function snoozeChoices(threadId, runCommand) {
  const snooze = (until) => runCommand("threads.snooze", { threadId, until });
  return [
    ...snoozeTimes(Date.now(), ctx.preferences["threads.snoozePresets"]).map((entry) => ({
      key: "palette-snooze-" + entry.id,
      title: entry.title,
      detail: entry.when,
      symbol: "snooze",
      run: () => snooze(snoozeUntil(entry, Date.now()).toISOString()),
    })),
    {
      key: "palette-snooze-custom",
      title: "Custom",
      symbol: "snooze",
      run() {
        close();
        askSnooze({ snooze: (until) => ctx.invokeThread(threadId, "threads.snooze", { until }) });
      },
    },
  ];
}

function contextActions(runCommand, openSubmenu, confirm) {
  const actions = [];
  const thread = activeThread;
  const project =
    thread && !thread.noProject
      ? (ctx.projects.get(thread.projectId) ?? ctx.projectById.get(thread.projectId) ?? null)
      : null;

  if (thread && ctx.connected) {
    const threadId = thread.threadId;
    if (thread.working || thread.waitingSince) {
      actions.push({
        id: "threads.interrupt",
        title: thread.working ? "Stop current run" : "Stop background work",
        detail: thread.title,
        symbol: "stop",
        run: () => runCommand("threads.interrupt", { threadId }),
      });
    }
    actions.push(
      thread.section === "pinned"
        ? {
            id: "threads.unpin",
            title: "Unpin thread",
            detail: thread.title,
            symbol: "pin",
            run: () => runCommand("threads.unpin", { threadId }),
          }
        : {
            id: "threads.pin",
            title: "Pin thread",
            detail: thread.title,
            symbol: "pin",
            run: () => runCommand("threads.pin", { threadId }),
          },
    );
    actions.push(
      thread.section === "settled"
        ? {
            id: "threads.unsettle",
            title: "Unsettle thread",
            detail: thread.title,
            symbol: "check",
            run: () => runCommand("threads.unsettle", { threadId }),
          }
        : {
            id: "threads.settle",
            title: "Settle thread",
            detail: thread.title,
            symbol: "check",
            run: () => runCommand("threads.settle", { threadId }),
          },
    );
    actions.push(
      thread.section === "snoozed"
        ? {
            id: "threads.unsnooze",
            title: "Wake thread",
            detail: thread.title,
            symbol: "snooze",
            run: () => runCommand("threads.unsnooze", { threadId }),
          }
        : {
            id: "threads.snooze",
            title: "Snooze thread",
            detail: thread.title,
            symbol: "snooze",
            submenu: true,
            run: () =>
              openSubmenu({
                title: "Snooze thread",
                placeholder: "Choose when to wake this thread",
                get items() {
                  return snoozeChoices(threadId, runCommand);
                },
              }),
          },
    );
    actions.push(
      thread.unread
        ? {
            id: "threads.visit",
            title: "Mark thread read",
            detail: thread.title,
            symbol: "chat",
            run: () => runCommand("threads.visit", { threadId }),
          }
        : {
            id: "threads.markUnread",
            title: "Mark thread unread",
            detail: thread.title,
            symbol: "chat",
            run: () => runCommand("threads.markUnread", { threadId }),
          },
    );
    if (!thread.machine) {
      actions.push({
        id: "threads.fork",
        title: "Fork thread",
        detail: thread.title,
        symbol: "branch",
        run: () =>
          runCommand("threads.fork", { threadId }, (forked) => activateThread(forked.threadId)),
      });
    }
    if (thread.forkOf) {
      actions.push({
        id: "threads.mergeBack",
        title: "Merge fork back",
        detail: thread.title,
        symbol: "branch",
        run: () => runCommand("threads.mergeBack", { threadId }),
      });
    }
    if (thread.arrived?.fenced) {
      const title = "Adopt moved thread";
      actions.push({
        id: "threads.adopt",
        title,
        detail: "From " + thread.arrived.from,
        symbol: "machines",
        run: () =>
          confirm(
            {
              id: "threads.adopt",
              title,
              detail:
                "Its agent will no longer be limited by the link to " + thread.arrived.from + ".",
            },
            () => runCommand("threads.adopt", { threadId }),
          ),
      });
    }
    if (ctx.renameThread) {
      actions.push({
        id: "threads.rename",
        title: "Rename thread",
        detail: thread.title,
        symbol: "edit",
        run() {
          close();
          ctx.renameThread();
        },
      });
    }
    if (enabled("machines") && !thread.machine) {
      actions.push({
        id: "threads.handoff",
        title: "Move thread to another machine",
        detail: thread.title,
        symbol: "handoff",
        run() {
          close();
          open("handoff");
        },
      });
    }
    if (ctx.openPanel) {
      if (!thread.noProject) {
        actions.push({
          id: "panel.files",
          title: "Open files",
          symbol: "folder",
          run() {
            close();
            ctx.openPanel("files");
          },
        });
      }
      actions.push({
        id: "panel.gallery",
        title: "Open gallery",
        symbol: "image",
        run() {
          close();
          ctx.openPanel("gallery");
        },
      });
      actions.push({
        id: "panel.context",
        title: "Open context",
        symbol: "context",
        run() {
          close();
          ctx.openPanel("context");
        },
      });
      if (enabled("browser")) {
        actions.push({
          id: "panel.browser",
          title: "Open browser",
          symbol: "globe",
          run() {
            close();
            ctx.openPanel("browser");
          },
        });
      }
      if (ctx.hasPullRequest) {
        const folder = thread.worktreePath ?? project?.workspaceRoot;
        const title = "Re-run failing checks";
        if (folder)
          actions.push({
            id: "source-control.rerunChecks",
            title,
            detail: thread.branch ?? undefined,
            symbol: "reload",
            run: () =>
              confirm(
                {
                  id: "source-control.rerunChecks",
                  title,
                  detail: "Starts them again on the code host.",
                },
                () => runCommand("source-control.rerunChecks", { folder }),
              ),
          });
        actions.push({
          id: "panel.pullRequest",
          title: "Open pull request",
          symbol: "pull-request",
          run() {
            close();
            ctx.openPanel("pull-request");
          },
        });
      }
      if (ctx.hasLinkedItems) {
        actions.push({
          id: "panel.linked",
          title: "Open linked items",
          symbol: "link",
          run() {
            close();
            ctx.openPanel("linked");
          },
        });
      }
    }
    const scripts = enabled("terminal") && ctx.openPanel ? (project?.scripts ?? []) : [];
    if (scripts.length) {
      const runScript = (script) => {
        close();
        ctx.openPanel({
          kind: "terminal",
          title: script.name,
          scriptId: script.id,
          ...(enabled("browser") && script.autoOpenPreview && script.previewUrl
            ? { previewUrl: script.previewUrl }
            : {}),
        });
      };
      actions.push({
        id: "project.runScript",
        title: "Run project script",
        detail: project.title,
        symbol: "terminal",
        submenu: true,
        run: () =>
          openSubmenu({
            title: "Run project script",
            placeholder: "Search scripts in " + project.title,
            items: scripts.map((script) => ({
              key: "palette-script-" + script.id,
              title: script.name,
              detail: script.command,
              symbol: script.icon === "lint" ? "check" : (script.icon ?? "terminal"),
              run: () => runScript(script),
            })),
          }),
      });
      for (const script of scripts) {
        actions.push({
          id: "project.script." + script.id,
          title: "Run script: " + script.name,
          detail: script.command,
          symbol: script.icon === "lint" ? "check" : (script.icon ?? "terminal"),
          searchOnly: true,
          run: () => runScript(script),
        });
      }
    }
    if (project && !project.machine) {
      actions.push({
        id: "project.settings",
        title: "Project settings: " + project.title,
        symbol: "settings",
        searchOnly: true,
        run() {
          close();
          openSettingsSection("projects", project.id);
        },
      });
    }
  }

  if (ctx.connected && enabled("themes")) {
    actions.push({
      id: "themes.appearance",
      title: "Switch appearance",
      symbol: "palette",
      submenu: true,
      run: () =>
        openSubmenu({
          title: "Switch appearance",
          placeholder: "Choose appearance",
          items: [
            { key: "palette-appearance-system", title: "System", value: "system" },
            { key: "palette-appearance-dark", title: "Dark", value: "dark" },
            { key: "palette-appearance-light", title: "Light", value: "light" },
          ].map(({ key, title, value }) => ({
            key,
            title,
            symbol: "palette",
            run() {
              const current = localSetting("themes.selected")?.value ?? {};
              runCommand("settings.set", {
                id: "themes.selected",
                value: {
                  ...current,
                  light: current.light ?? "themes.unblock",
                  dark: current.dark ?? "themes.unblock",
                  scheme: value,
                },
              });
            },
          })),
        }),
    });
  }

  const switchableSpaces = (ctx.spaces?.spaces ?? []).filter(
    (space) => !space.current && (space.running || ctx.canStartSpaces),
  );
  if (switchableSpaces.length > 0) {
    actions.push({
      id: "spaces.switch",
      title: "Switch space",
      symbol: "group",
      submenu: true,
      run: () =>
        openSubmenu({
          title: "Switch space",
          placeholder: "Choose a space",
          items: switchableSpaces.map((space) => ({
            key: "palette-space-" + space.id,
            title: space.name,
            detail: space.running ? undefined : "Stopped",
            symbol: "group",
            run() {
              close();
              spaceManager.switchTo(space.id);
            },
          })),
        }),
    });
  }

  return actions;
}

function pickModel(projectId) {
  const projectModel = projectId ? ctx.projects.get(projectId)?.defaultModelSelection : null;
  if (projectModel?.instanceId && projectModel?.model) return projectModel;
  const defaultModel = ctx.preferences["threads.defaultModel"];
  if (defaultModel?.instanceId && defaultModel?.model) return defaultModel;
  if (activeThread?.modelSelection?.instanceId && activeThread?.modelSelection?.model)
    return activeThread.modelSelection;
  if (Array.isArray(providers)) {
    for (const provider of providers) {
      if (provider.available === false) continue;
      const model = provider.models?.[0];
      if (model?.slug) return { instanceId: provider.id, model: model.slug };
    }
  }
  return null;
}

function ensureProviders() {
  if (!providers) readProviders();
}

function readProviders() {
  if (!ctx.connected || providersKey) return;
  providersError = null;
  providersKey = invoke("threads.providers", {});
}

function readUsage() {
  usage.providers = null;
  usage.error = null;
  usage.key = ctx.connected ? invoke("threads.providers", {}) : null;
}

function providerUsage(provider) {
  const limits = usage.providers ? provider.usageLimits : null;
  const windows = usageRows(limits, "usage-" + provider.id + "-");
  const problem = limits?.needsUsageAccess ? "Usage access required" : limits?.unavailable?.message;
  return col({ key: "usage-" + provider.id, w: "full", gap: 8, px: 6, py: 6, shrink: false }, [
    row({ w: "full", h: 20, align: "center", gap: 10 }, [
      agentIcon(provider.driver, 16, provider.id, provider.accentColor),
      label(provider.name ?? provider.id, "control", {
        color: "text-strong",
        grow: 1,
        truncate: true,
      }),
      usage.providers && !windows.length && !problem
        ? label("No usage reported", "meta", { color: "text-weaker", shrink: false })
        : null,
    ]),
    problem ? label(problem, "meta", { color: "status-warning", wrap: true }) : null,
    ...windows,
  ]);
}

function usageMenu(closeMenu) {
  const error = ctx.connected ? usage.error : "Connection lost";
  const ready = (usage.providers ?? providers ?? []).filter(readyProvider);
  const body = error
    ? [
        row({ key: "usage-error", w: "full", px: 6, py: 6, shrink: false }, [
          label(error, "meta", { color: "status-danger", wrap: true }),
        ]),
      ]
    : usage.providers && !ready.length
      ? [
          row({ key: "usage-empty", w: "full", px: 6, py: 6, shrink: false }, [
            label("No usage reported", "meta", { color: "text-weaker" }),
          ]),
        ]
      : ready.map(providerUsage);
  return menu({ key: "usage-menu", width: 280, label: "Usage" }, [
    ...body,
    body.length ? menuDivider() : null,
    menuItem({
      key: "usage-provider-settings",
      title: "Provider settings",
      symbol: "settings",
      disabled: !ctx.connected,
      onPress: () => {
        closeMenu();
        open("providers");
      },
    }),
  ]);
}

function waitsOnYou(thread) {
  return !!thread && ["approval", "input", "request"].includes(thread.needsYou);
}

function fetchChoices() {
  if (ctx.connected) inbox.choicesKey = invoke("inbox.filters", inboxView.scopeOf(inbox.source));
}

function fetchInbox() {
  fetchChoices();
  listInbox();
}

function listInbox() {
  inbox.listDue = false;
  if (!ctx.connected) return;
  inbox.error = null;
  inbox.stale = false;
  const narrowed = JSON.stringify({ ...inboxView.listInput(inbox), limit: 0 });
  if (narrowed !== inbox.narrowed) inbox.most = inboxView.PAGE;
  inbox.narrowed = narrowed;
  const input = inboxView.listInput(inbox);
  inbox.global = Object.keys(input).length === 1;
  inbox.listedSource = inbox.source;
  inbox.listedInput = JSON.stringify(input);
  inbox.listKey = invoke("inbox.list", input);
}

function loadMoreInbox() {
  inbox.most += inboxView.PAGE;
  listInbox();
}

function listChangedInbox() {
  if (inbox.stale && currentPage === "inbox" && !inbox.listKey && !inbox.actionKey) listInbox();
}

/** The toast that brings back what was hidden from the inbox. */
function undoHide(hidden) {
  const forget = () => {
    inbox.undos = inbox.undos.filter((each) => each !== hidden);
  };
  return undoToast({
    key: "hidden-" + hidden.key,
    title: hidden.label,
    undo: {
      key: "undo-" + hidden.key,
      disabled: !ctx.connected || !!inbox.actionKey,
      onPress() {
        forget();
        runInboxAction("inbox.reopen", { ids: hidden.ids }, { undoing: hidden });
      },
    },
    dismiss: forget,
  });
}

function runInboxAction(command, input, meta = null) {
  if (!ctx.connected || inbox.actionKey) return;
  inbox.error = null;
  inbox.actionMeta = meta;
  inbox.actionKey = invoke(command, input);
}

/** Runs from the first connection on, before the shell hears which extensions are loaded. */
function followBots() {
  const generation = ctx.generations.get("bots");
  const again = bots.generation !== undefined && bots.generation !== generation;
  bots.generation = generation;
  homes.follow({ again });
}

function selectListedBot(home, reread = false) {
  const before = homes.find(bots.selectedId);
  if (before) bots.shown = before;
  else if (hasLeft(bots.shown)) return;
  else selectFirstBot();
  if (currentPage === "bots" && (!before || (reread && before.link === home.link)))
    fetchBotDetail(bots.selectedId);
}

function selectFirstBot() {
  bots.shown = homes.list()[0] ?? null;
  bots.selectedId = bots.shown?.id ?? null;
}

/** Whether the open `bot` is gone from a machine that can say where it went. */
const hasLeft = (bot) =>
  bot?.id === bots.selectedId && bots.deleteBotId !== bot.id && !!homes.at(bot.link)?.loaded;

const homeOf = (bot) => homes.at(bot.link);
/** Whether `bot`'s home can be asked about it now. */
const reaches = (bot) => ctx.connected && !bot.isAway && !bot.isCard;
const canChange = (bot) => reaches(bot) && !bot.moving;
const callBot = (bot, command, input) => homeOf(bot).invoke(command, { bot: bot.botId, ...input });

function fetchBotActivity(id) {
  const bot = homes.find(id);
  if (!bot || !reaches(bot)) return;
  bots.activityBotId = id;
  bots.activityKey = callBot(bot, "bots.activity", { limit: 30 });
}

function fetchBotDetail(id) {
  bots.menu = false;
  fetchMachine();
  const bot = homes.find(id);
  if (!bot || !reaches(bot)) return;
  bots.getBotId = id;
  bots.getKey = callBot(bot, "bots.get");
  fetchBotActivity(id);
  const { models } = homeOf(bot);
  if (!bot.link) ensureProviders();
  else if (!models.providers) homes.readModels(homeOf(bot));
}

function openPairChat(bot, peerId) {
  const peer = homes.find(homes.windowId(bot.link, peerId));
  bots.pairChat = {
    link: bot.link,
    botA: { name: bot.name, avatar: bot.avatar ?? { color: "green" } },
    botB: { name: peer?.name ?? peerId, avatar: peer?.avatar ?? { color: "blue" } },
    messages: [],
    loading: true,
    error: null,
  };
  if (ctx.connected) {
    const input = { botA: bot.botId, botB: peerId, limit: 100 };
    bots.pairKey = homeOf(bot).invoke("bots.pairMessages", input);
  }
}

function closePairChat() {
  bots.pairChat = null;
  bots.pairKey = null;
}

function openRoutineById(automationId) {
  const selected = selectedBot();
  if (!selected || !automationId) return;
  const found = homeOf(selected).routines.find(automationId);
  if (found) {
    bots.menu = false;
    bots.confirmDelete = null;
    routineModalOf(selected).showEdit(selected, found, "settings");
  }
}

function fetchMachine() {
  if (enabled("machines") && !ctx.machineKey && !ctx.localMachine)
    ctx.machineKey = invoke("machines.status", {});
}

function watchSettings() {
  settings.stream = "pages:" + ++serial;
  return {
    id: settings.stream,
    method: "stream.subscribe",
    params: { id: "settings.changes", input: {} },
  };
}

function localHasSpaceOverride() {
  return settings.local.some((entry) => entry.layer === "space");
}

function ensureUserLocal(force = false) {
  if (!ctx.connected || settings.userRead) return;
  if (!force && settings.userLocal) return;
  if (!force && !localHasSpaceOverride()) return;
  settings.userRead = {
    key: invoke("settings.list", { layer: "user" }),
    local: settings.local,
    defaults: settings.userLocal,
  };
}

const MACHINE_LOCAL_SETTINGS = new Set([
  "machines.name",
  "machines.listen",
  "machines.startup",
  "tailscale.expose",
  "threads.linkFolders",
  "threads.cloneFolder",
]);

function localMachineTarget() {
  return {
    machine: ctx.localMachine?.machine ?? "local",
    name: ctx.localMachine?.name ?? null,
    remote: false,
  };
}

function ensureRemoteCached(target, { needUi = false, retry = false } = {}) {
  if (!ctx.connected || !target?.remote || target.disabled) return null;
  let entry = settings.remoteCache.get(target.machine);
  if (!entry) {
    entry = {
      target,
      items: null,
      ui: null,
      listKey: null,
      uiKey: null,
      error: null,
      pendingUpdates: new Map(),
    };
    settings.remoteCache.set(target.machine, entry);
  } else {
    entry.target = target;
    entry.pendingUpdates = entry.pendingUpdates ?? new Map();
  }
  if (!entry.items && !entry.listKey && (retry || !entry.error)) {
    entry.error = null;
    entry.listKey = invokeSetting("settings.list", { layer: "user" }, target);
  }
  if (needUi && !entry.ui && !entry.uiKey && (retry || !entry.error)) {
    entry.uiKey = invokeSetting("settings.ui", {}, target);
  }
  return entry;
}

function ensureAllRemotesCached() {
  if (!ctx.connected) return;
  if (["projects", "spaces", "about"].includes(settings.group)) return;
  for (const link of settings.links) {
    if (!link.disabled) ensureRemoteCached(link);
  }
}

function fetchSettings() {
  if (!ctx.connected) return;
  settings.error = null;
  if (!settings.subscribed) {
    settings.listKey = invoke("settings.list", {});
    settings.uiKey = invoke("settings.ui", {});
  } else {
    ensureUserLocal();
  }
  fetchMachine();
  if ((settings.group !== "spaces" || settings.scope?.reconnecting) && !ctx.space && !ctx.spaceKey)
    ctx.spaceKey = invoke("spaces.current", {});
  if (enabled("machines")) settings.linksKey = invoke("machines.links", {});
}

function invokeSetting(command, input, target = settings.target) {
  if (target?.remote) {
    return invoke("machines.call", { machine: target.machine, command, input });
  }
  if (!target?.app && settings.scope?.space && !settings.scope.stream) {
    return null;
  }
  return invoke(command, input, target?.app ? undefined : settings.scope?.stream);
}

function invokeOnMachine(target, command, input) {
  if (target?.remote) {
    return invoke("machines.call", { machine: target.machine, command, input });
  }
  if (settings.scope?.space && !settings.scope.stream) {
    return null;
  }
  return invoke(command, input, settings.scope?.stream);
}

function writeAllMachinesSetting(reset, input) {
  if (
    !ctx.connected ||
    settings.target !== null ||
    input.layer === "space" ||
    MACHINE_LOCAL_SETTINGS.has(input.id)
  ) {
    return;
  }
  const command = reset ? "settings.reset" : "settings.set";
  for (const link of settings.links) {
    if (link.disabled) continue;
    const cached = settings.remoteCache.get(link.machine);
    const remoteEntry = cached?.items?.find((entry) => entry.id === input.id);
    if (cached?.items && !remoteEntry) continue;
    if (input.id === "terminal.shell" && !reset && input.value !== "") {
      const options = remoteEntry?.ui?.options;
      if (!Array.isArray(options) || !options.some((opt) => opt.value === input.value)) continue;
    }
    const key = invokeSetting(command, input, link);
    if (key) settings.remoteWrites.set(key, { target: link, input });
  }
}

function clearSettingsScope() {
  for (const cached of settings.spaceCache.values()) {
    if (cached.stream) unsubscribe(cached.stream, cached.stream);
  }
  settings.spaceCache.clear();
  settings.remoteCache.clear();
  settings.remoteWrites.clear();
  settings.remoteWriteFailed = false;
  settings.pageScopes.clear();
  settings.userLocal = null;
  settings.userRead = null;
  if (settings.scope?.stream) unsubscribe(settings.scope.stream, settings.scope.stream);
  settings.scope = null;
  settings.target = null;
  settings.remote = null;
  settings.remoteUi = null;
  settings.requested = null;
  settings.requestedFrom = null;
  settings.remoteKey = null;
  settings.remoteUiKey = null;
  settings.pendingRemoteUi = null;
  settings.editingId = null;
  settings.writeKey = settings.writeInput = settings.writeTarget = settings.writeScope = null;
  settingsView.onTargetChange();
}

function resetSettingsSession() {
  for (const cached of settings.spaceCache.values()) {
    if (cached.stream) unsubscribe(cached.stream, cached.stream);
  }
  settings.spaceCache.clear();
  settings.remoteCache.clear();
  settings.remoteWrites.clear();
  settings.remoteWriteFailed = false;
  settings.pageScopes.clear();
  settings.userLocal = null;
  settings.userRead = null;
  settings.scope = null;
  settings.target = null;
  settings.remote = null;
  settings.remoteUi = null;
  settings.requested = null;
  settings.requestedFrom = null;
  settings.remoteKey = null;
  settings.remoteUiKey = null;
  settings.pendingRemoteUi = null;
}

/** Pages about what each space has of its own, so they open on the space in use. */
const SPACE_PAGES = new Set(["providers", "browser", "mcp-servers"]);

function defaultPageScope(pageId) {
  if (SPACE_PAGES.has(pageId)) {
    return { space: ctx.space ?? null, machine: null };
  }
  if (pageId === "machines") {
    return { space: null, machine: localMachineTarget() };
  }
  return { space: null, machine: null };
}

function pageScopeOf(pageId) {
  const saved = settings.pageScopes.get(pageId);
  if (!saved) return defaultPageScope(pageId);
  return spaceManager.switcher().isOnly
    ? { ...saved, space: defaultPageScope(pageId).space }
    : saved;
}

function stopOtherSpaceStream(keepSpaceId = null) {
  for (const [spaceId, cached] of settings.spaceCache) {
    if (spaceId === keepSpaceId || !cached.stream) continue;
    unsubscribe(cached.stream, cached.stream);
    cached.stream = null;
  }
}

function applyPageScope(pageId, { forceUserLocal = false, prevScope } = {}) {
  const saved = pageScopeOf(pageId);
  const machine = saved.machine ?? null;
  const space = machine?.remote ? null : (saved.space ?? null);
  settings.error = null;
  settings.editingId = null;
  settings.pendingRemoteUi = null;
  settings.requested = null;
  settings.requestedFrom = null;
  settings.remoteKey = null;
  settings.remoteUiKey = null;

  if (machine?.remote) {
    stopOtherSpaceStream();
    const cached = ensureRemoteCached(machine, { needUi: true, retry: true });
    if (cached?.items) {
      settings.target = machine;
      settings.scope = null;
      settings.remote = cached.items;
      settings.remoteUi = cached.ui ?? settings.localUi;
    } else {
      settings.requested = machine;
      settings.requestedFrom = {
        pageId,
        machine: machine.machine,
        prevScope: prevScope === undefined ? null : prevScope,
      };
      settings.remoteKey = cached?.listKey ?? null;
      settings.remoteUiKey = cached?.uiKey ?? null;
    }
    settingsView.onScopeChange?.();
    return;
  }

  settings.target = machine;
  settings.remote = null;
  settings.remoteUi = null;
  if (machine === null) ensureAllRemotesCached();

  if (space && space.id === ctx.space?.id) {
    stopOtherSpaceStream();
    settings.scope = null;
  } else if (!space) {
    stopOtherSpaceStream();
    ensureUserLocal(forceUserLocal);
    settings.scope = {
      space: null,
      items: settings.userLocal ?? settings.local,
    };
  } else {
    stopOtherSpaceStream(space.id);
    let cached = settings.spaceCache.get(space.id);
    if (!cached) {
      cached = { space, stream: null, items: null, ui: null };
      settings.spaceCache.set(space.id, cached);
    }
    if (!cached.stream && ctx.space) {
      cached.stream = subscribe(
        "settings.changes",
        {},
        {
          current: ctx.space.id,
          id: space.id,
          path: space.path,
        },
      );
    }
    settings.scope = cached;
  }
  settingsView.onScopeChange?.();
}

function switchSettingsPage(pageId) {
  applyPageScope(pageId);
}

function selectSettingsSpace(space) {
  if (!ctx.connected || settings.target?.remote || settings.writeKey || settings.editingId) return;
  const pageId = settings.group || "general";
  const current = pageScopeOf(pageId);
  const nextSpace = space ?? null;
  const forceUserLocal = !nextSpace && current.space !== null;
  settings.pageScopes.set(pageId, { space: nextSpace, machine: current.machine ?? null });
  settings.error = settings.initialProjectId = null;
  applyPageScope(pageId, { forceUserLocal });
}

function receiveSettingsScope(frame) {
  if (!frame.id) return false;
  if (frame.id === settings.userRead?.key) {
    const read = settings.userRead;
    settings.userRead = null;
    if (read.local !== settings.local || read.defaults !== settings.userLocal) {
      ensureUserLocal(true);
      return true;
    }
    if (!Array.isArray(frame.result) || frame.result.some((entry) => entry.layer === "space")) {
      settings.error = rpc.reason(frame.error, "Unable to read settings for all spaces.");
      if (settings.scope?.space === null && !settings.userLocal) settings.scope.failed = true;
    } else {
      settings.userLocal = visibleSettings(frame.result);
      if (settings.scope?.space === null) {
        settings.scope.items = settings.userLocal;
        settings.scope.failed = false;
      }
    }
    return true;
  }
  for (const [spaceId, cached] of settings.spaceCache) {
    if (frame.id !== cached.stream) continue;
    if (!frame.chunk) {
      cached.stream = null;
      if (settings.scope === cached) {
        settingsView.onScopeChange?.();
        settings.error = settings.writeKey
          ? lostSetting
          : rpc.reason(
              frame.error,
              "Unable to connect to this space. Select a space to try again.",
            );
        settings.editingId =
          settings.writeKey =
          settings.writeTarget =
          settings.writeScope =
          settings.writeInput =
            null;
      }
      settings.spaceCache.delete(spaceId);
      return true;
    }
    for (const { item } of frame.result) {
      if (item._tag === "Snapshot") {
        cached.items = visibleSettings(item.settings);
        cached.ui = { pages: item.pages ?? [], sections: item.sections ?? [] };
      } else if (item._tag === "Changed" && cached.items) {
        cached.items = updateSetting(cached.items, item.setting);
      }
    }
    return true;
  }
  for (const [machineId, cached] of settings.remoteCache) {
    if (frame.id === cached.listKey) {
      cached.listKey = null;
      const result = settingResult(frame, cached.target);
      const isRequested = settings.requested?.machine === machineId;
      const requestedFrom = isRequested ? settings.requestedFrom : null;
      if (settings.remoteKey === frame.id) settings.remoteKey = null;
      if (isRequested) {
        settings.requested = null;
        settings.requestedFrom = null;
      }
      if (!Array.isArray(result) || result.some((entry) => entry.layer === "space")) {
        cached.error = rpc.reason(frame.error, "Unable to read settings on this machine.");
        if (!cached.items) {
          if (requestedFrom && requestedFrom.machine === machineId) {
            if (requestedFrom.prevScope) {
              settings.pageScopes.set(requestedFrom.pageId, requestedFrom.prevScope);
            } else {
              settings.pageScopes.delete(requestedFrom.pageId);
            }
          }
          for (const [pid, ps] of settings.pageScopes) {
            if (ps.machine?.remote && ps.machine.machine === machineId) {
              settings.pageScopes.delete(pid);
            }
          }
        }
        if (isRequested || (settings.target?.remote && settings.target.machine === machineId)) {
          const pageId = settings.group || "general";
          if (settings.target?.remote && settings.target.machine === machineId) {
            settings.pageScopes.set(pageId, { space: null, machine: null });
            applyPageScope(pageId);
          } else if (requestedFrom && requestedFrom.pageId === pageId) {
            applyPageScope(pageId);
          }
          settings.error = cached.error;
        }
      } else {
        cached.error = null;
        cached.items = visibleSettings(result);
        let needsUserRefresh = false;
        for (const { setting, masked } of cached.pendingUpdates.values()) {
          cached.items = updateSetting(cached.items, setting);
          needsUserRefresh ||= masked;
        }
        cached.pendingUpdates.clear();
        if (isRequested || (settings.target?.remote && settings.target.machine === machineId)) {
          settings.target = cached.target;
          settings.scope = null;
          settings.remote = cached.items;
          settings.remoteUi = cached.ui ?? settings.remoteUi ?? settings.localUi;
          settingsView.onScopeChange?.();
        }
        if (needsUserRefresh && !cached.listKey) {
          cached.listKey = invokeSetting("settings.list", { layer: "user" }, cached.target);
          if (settings.target?.remote && settings.target.machine === machineId) {
            settings.remoteKey = cached.listKey;
          }
        }
      }
      return true;
    }
    if (frame.id === cached.uiKey) {
      cached.uiKey = null;
      const result = settingResult(frame, cached.target);
      if (settings.remoteUiKey === frame.id || settings.requested?.machine === machineId) {
        settings.remoteUiKey = null;
      }
      if (result && (Array.isArray(result.pages) || Array.isArray(result.sections))) {
        cached.ui = {
          pages: Array.isArray(result.pages) ? result.pages : [],
          sections: Array.isArray(result.sections) ? result.sections : [],
        };
        if (settings.target?.remote && settings.target.machine === machineId) {
          settings.remoteUi = cached.ui;
        }
      }
      return true;
    }
  }
  const remoteWrite = settings.remoteWrites.get(frame.id);
  if (remoteWrite) {
    const { target, input } = remoteWrite;
    const result = settingResult(frame, target);
    if (frame.error || result?.id !== input.id) {
      settings.remoteWriteFailed = true;
      settings.error = rpc.interrupted(frame.error)
        ? `Connection lost while updating ${target.name}.`
        : `Couldn’t update ${target.name}: ${rpc.reason(frame.error, "Unable to update setting.")}`;
    } else {
      for (const [key, earlier] of settings.remoteWrites) {
        if (key === frame.id) break;
        if (earlier.target.machine === target.machine && earlier.input.id === input.id)
          settings.remoteWrites.delete(key);
      }
      applyMachineDefault(result, target, input);
    }
    settings.remoteWrites.delete(frame.id);
    return true;
  }
  return false;
}

function updateSetting(items, setting) {
  return visibleSettings(items.map((entry) => (entry.id === setting.id ? setting : entry)));
}

function selectMachine(target) {
  if (settings.writeKey || settings.editingId || target?.disabled) return;
  const pageId = settings.group || "general";
  if (pageId === "machines" && !target) return;
  const prevScope = settings.pageScopes.has(pageId) ? { ...settings.pageScopes.get(pageId) } : null;
  const current = pageScopeOf(pageId);
  const nextMachine = target ?? null;
  const nextSpace = nextMachine?.remote ? null : (current.space ?? null);
  settings.pageScopes.set(pageId, { space: nextSpace, machine: nextMachine });
  if (nextMachine?.remote) settings.initialProjectId = null;
  applyPageScope(pageId, { prevScope });
}

function applyMachineDefault(setting, target = settings.target, input) {
  if (!ctx.connected || !setting) return;
  const masked = setting.layer === "space";
  if (masked && input?.layer === "user") setting = settingsView.effectiveSetting(setting, input);
  if (setting.layer !== "space") {
    if (target?.remote) {
      const cached = ensureRemoteCached(target);
      if (cached?.items) cached.items = updateSetting(cached.items, setting);
      if (cached && (cached.listKey || !cached.items))
        cached.pendingUpdates.set(setting.id, { setting, masked });
      if (
        settings.target?.remote &&
        settings.target.machine === target.machine &&
        settings.remote
      ) {
        settings.remote = updateSetting(settings.remote, setting);
      }
    } else if (settings.userLocal) {
      settings.userLocal = updateSetting(settings.userLocal, setting);
      if (settings.scope?.space === null) settings.scope.items = settings.userLocal;
      if (!settings.local.some((entry) => entry.id === setting.id && entry.layer === "space")) {
        settings.local = updateSetting(settings.local, setting);
      }
    } else if (
      !settings.local.some((entry) => entry.id === setting.id && entry.layer === "space")
    ) {
      settings.local = updateSetting(settings.local, setting);
    }
    if (!masked) return;
  }
  if (target?.remote) {
    const cached = settings.remoteCache.get(target.machine);
    if (cached && !cached.listKey) {
      cached.listKey = invokeSetting("settings.list", { layer: "user" }, target);
      if (settings.target?.remote && settings.target.machine === target.machine) {
        settings.remoteKey = cached.listKey;
      }
    }
  } else if (settings.scope?.space === null) {
    ensureUserLocal(true);
  }
}

function applyLocalSetting(setting, target = settings.target, originSpaceId = null) {
  if (!ctx.connected || !setting || target?.remote) return;
  if (originSpaceId && originSpaceId !== ctx.space?.id) {
    const cached = settings.spaceCache.get(originSpaceId);
    if (cached?.items) cached.items = updateSetting(cached.items, setting);
    return;
  }
  if (settings.scope?.space) {
    if (settings.scope.items) settings.scope.items = updateSetting(settings.scope.items, setting);
    return;
  }
  settings.local = updateSetting(settings.local, setting);
  if (setting.layer !== "space" && settings.userLocal) {
    settings.userLocal = updateSetting(settings.userLocal, setting);
  }
}

function settingResult(frame, target = settings.target) {
  if (!target?.remote) return frame.result;
  if (frame.result?.machine === target.machine) return frame.result.output;
  return undefined;
}

/** A setting with a secret has no row of its own. Its view shows one that is hidden. */
function visibleSettings(items) {
  return Array.isArray(items)
    ? items.filter((entry) => !entry.secrets?.length || entry.ui?.hidden)
    : [];
}

function fetchHandoff(threadId) {
  if (!ctx.connected || !threadId) return;
  handoff.error = null;
  handoff.optionsKey = invoke("threads.handoffOptions", { threadId });
}

/** The page `page`, whose code loads the first time it is asked for. */
function pageOf(page) {
  if (!pages.has(page))
    pages.set(
      page,
      loaders[page]()({
        invoke,
        subscribe,
        unsubscribe,
        enabled,
        ctx,
        open,
        openSettings,
        openThread: activateThread,
        close: (result) => {
          if (active() === page) close(result);
        },
      }),
    );
  return pages.get(page);
}

function open(page, target) {
  if (!enabled(page)) return;
  const arriving = currentPage !== page;
  if (currentDialog === "settings") clearSettingsScope();
  setupCheck = null;
  if (inlinePages.has(page) || isView(page)) {
    if (currentPage !== page) hidePage(currentPage);
    currentDialog = null;
    currentPage = page;
  } else currentDialog = page;
  if (page === "spaces" || page === "new-space") {
    currentDialog = "settings";
    settings.group = "spaces";
    settings.filter = "";
    settings.editingId = null;
    resetSettingsSession();
    settingsView.onOpen();
    applyPageScope("spaces");
    spaceManager.start(page === "new-space");
    fetchSettings();
    return;
  }
  if (loaders[page]) {
    pageOf(page).start(target);
    return;
  }
  if (page === "inbox") {
    followInboxAll();
    fetchChoices();
    inbox.listDue = arriving && inbox.items.length > 0;
    if (!inbox.listDue) listInbox();
    if (!pickModel(null)) ensureProviders();
    return;
  }
  if (page === "settings" || page === "providers") {
    currentDialog = "settings";
    settings.editingId = null;
    settings.initialProjectId = target;
    settings.initialProjectTab = null;
    const pageId = target ? "projects" : page === "providers" ? page : "general";
    settings.group = pageId;
    resetSettingsSession();
    settingsView.onOpen();
    applyPageScope(pageId);
    if (spaceManager.switcher().isOnly) spaceManager.refresh();
    fetchSettings();
    return;
  }
  if (page === "handoff") {
    const threadId = activeThread?.threadId ?? null;
    if (handoff.threadId !== threadId) {
      handoff.threadId = threadId;
      handoff.options = [];
      handoff.loaded = false;
      handoff.selectedMachine = null;
      handoff.selectedProject = null;
      handoff.checkedMachines.clear();
      handoff.result = null;
      handoff.allowForceCancel = false;
      handoff.error = null;
    }
    if (threadId) fetchHandoff(threadId);
  }
}

function toggle(page) {
  if (active() === page) close();
  else open(page);
}

function togglePalette(available) {
  if (currentDialog === "palette") return close();
  openPalette(available);
}

function newThread(available) {
  if (paletteView.picksProject()) openPalette(available);
  paletteView.newThread();
}

function openPalette(available) {
  if (currentDialog === "settings") clearSettingsScope();
  setupCheck = null;
  currentDialog = "palette";
  paletteView.open(available);
}

/** A page that takes an answer and stays open changes nothing drawn around it. */
function pageChanged(id) {
  if (active() === id) onlyPage();
  return true;
}

function receive(frame) {
  if (!frame?.id?.startsWith("pages:")) return false;

  if (frame.id === themeStream) {
    if (!frame.chunk) {
      themeStream = followedTheme = null;
      return true;
    }
    const { sequence, item: theme } = frame.result.at(-1);
    if (sequence > 1) ctx.themeEdits = (ctx.themeEdits ?? 0) + 1;
    const selected = localSetting("themes.selected")?.value;
    shownTheme = {
      palette: theme.colors,
      radius: theme.radius,
      typography: {
        sans: selected?.sans ?? theme.fonts?.sans ?? "Geist",
        mono: selected?.mono ?? theme.fonts?.mono ?? "Geist Mono",
        sansSize: selected?.sansSize ?? 14,
        monoSize: selected?.monoSize ?? 13,
      },
    };
    return shownTheme;
  }
  if (frame.id === iconsKey) {
    iconsKey = null;
    ctx.icons = frame.result?.icons ?? [];
    setExtensionIcons(ctx.icons);
    return true;
  }
  if (frame.id === viewsKey) {
    viewsKey = null;
    ctx.views = frame.result?.views ?? [];
    if (isView(currentPage) && !extensionViews.find(currentPage.slice(VIEW.length)))
      currentPage = null;
    return true;
  }
  if (frame.id === extensionWatch) {
    if (frame.chunk) extensionChanges(frame.result);
    else {
      extensionWatch = null;
      ctx.extensionStates = null;
    }
    return true;
  }
  if (updates.receive(frame)) return true;
  if (ctx.machineIcons.receive(frame)) {
    botMoves.follow();
    return true;
  }
  if (paletteView.receive(frame)) return true;
  if (extensionViews.heard(frame)) return { sameStructure: true };
  if (extensionViews.receive(frame)) return pageChanged(currentPage);
  if (frame.id === setupCheck) {
    setupCheck = null;
    if (
      !frame.error &&
      frame.result?.completed === false &&
      !active() &&
      !ctx.threads.size &&
      !ctx.projects.size
    )
      open("setup");
    return true;
  }
  if (frame.id === setupSave) {
    setupSave = null;
    if (!frame.result?.completed) setupFailure();
    return true;
  }
  const spaceResult = spaceManager.receive(frame);
  if (spaceResult) return spaceResult;
  for (const [id, page] of pages) if (page.receive(frame)) return pageChanged(id);
  if (inboxController.receive(frame)) return pageChanged("inbox");
  if (frame.id === usage.key) {
    usage.key = null;
    if (frame.error) usage.error = rpc.reason(frame.error, "Unable to read usage.");
    else if (Array.isArray(frame.result)) providers = usage.providers = frame.result;
    return true;
  }
  if (frame.id === providersKey) {
    providersKey = null;
    if (frame.error) providersError = rpc.reason(frame.error, "Couldn’t read the models.");
    else if (Array.isArray(frame.result)) providers = frame.result;
    return true;
  }

  for (const stream of [waiting, synced]) {
    const taken = stream.receive(frame);
    if (taken) return taken;
  }
  if (frame.id === inbox.unreadStream) {
    if (frame.chunk && Array.isArray(frame.result)) {
      const latest = frame.result.at(-1)?.item;
      if (currentPage !== "inbox") fetchInbox();
      if (latest?.count === inbox.unread) return { sameStructure: true };
      if (typeof latest?.count === "number") inbox.unread = latest.count;
    } else if (frame.done || frame.error) {
      inbox.unreadStream = null;
    }
    return true;
  }

  if (frame.id === inbox.allStream) {
    if (frame.chunk && Array.isArray(frame.result)) {
      for (const entry of frame.result) {
        const tag = entry?.item?._tag;
        if (tag === "Snapshot") inbox.allStreamSynced = true;
        else if (inbox.allStreamSynced && (tag === "Put" || tag === "Deleted")) inbox.stale = true;
      }
      listChangedInbox();
      return { sameStructure: true };
    } else if (frame.done || frame.error) {
      inbox.allStream = null;
      inbox.allStreamSynced = false;
    }
    return true;
  }

  if (frame.id === inbox.choicesKey) {
    inbox.choicesKey = null;
    inbox.choices = frame.error ? null : (frame.result ?? null);
    if (JSON.stringify(inboxView.listInput(inbox)) !== inbox.listedInput) listInbox();
    return currentPage === "inbox" || { sameStructure: true };
  }

  if (frame.id === inbox.listKey) {
    inbox.listKey = null;
    if (frame.error) {
      inbox.error = rpc.reason(frame.error, "Unable to load inbox.");
    } else {
      inbox.error = null;
      inbox.loaded = true;
      const { filters, query } = JSON.parse(inbox.listedInput);
      inbox.listedNarrowed = !!filters || !!query;
      inbox.items = frame.result?.items ?? [];
      inbox.more = frame.result?.next != null;
      inbox.matchingUnread = frame.result?.unread ?? 0;
      if (currentPage === "inbox" && inbox.global && typeof frame.result?.unread === "number") {
        inbox.unread = frame.result.unread;
      }
      if (frame.result?.counts) {
        inbox.counts = {
          active: frame.result.counts.active ?? 0,
          snoozed: frame.result.counts.snoozed ?? 0,
          done: frame.result.counts.done ?? 0,
        };
      } else {
        inbox.counts = {
          ...inbox.counts,
          [inboxView.inboxStatus(inbox)]: inbox.items.length,
        };
      }
      if (inbox.listedSource === "all") {
        inbox.allCount = inbox.counts[inboxView.inboxStatus(inbox)] ?? inbox.items.length;
      }
      inbox.sources = frame.result?.sources ?? [];
      if (!inbox.items.some((entry) => entry.id === inbox.selectedId)) {
        inbox.selectedId = inbox.items[0]?.id ?? null;
      }
      if (
        inbox.source !== "all" &&
        !inbox.sources.some((s) => inboxView.sourceKey(s) === inbox.source) &&
        !inbox.items.some((entry) => inboxView.sourceKey(entry) === inbox.source)
      ) {
        inbox.source = "all";
        fetchInbox();
      }
    }
    listChangedInbox();
    if (currentPage !== "inbox") return { sameStructure: true };
    onlyPage();
    return true;
  }

  if (frame.id === inbox.refreshKey) {
    inbox.refreshKey = null;
    if (frame.error) {
      inbox.error = rpc.reason(frame.error, "Unable to refresh inbox.");
    } else {
      inbox.error = null;
      if (Array.isArray(frame.result?.sources)) inbox.sources = frame.result.sources;
      if (frame.result?.read !== false) fetchInbox();
    }
    return true;
  }

  if (frame.id === inbox.actionKey) {
    const meta = inbox.actionMeta;
    inbox.actionKey = null;
    inbox.actionMeta = null;
    if (frame.error) {
      inbox.error = rpc.interrupted(frame.error)
        ? lostInbox
        : rpc.reason(frame.error, "Unable to update inbox item.");
      if (meta?.undoing) inbox.undos.push(meta.undoing);
    } else {
      inbox.error = null;
      const updated = new Map((frame.result?.items ?? []).map((entry) => [entry.id, entry]));
      const currentIds = new Set(inbox.items.map((entry) => entry.id));
      let restored = false;
      for (const id of updated.keys()) {
        if (!currentIds.has(id)) {
          restored = true;
          break;
        }
      }
      const prevIndex = inbox.items.findIndex((entry) => entry.id === inbox.selectedId);
      const next = [];
      const status = inboxView.inboxStatus(inbox);
      const counts = { ...inbox.counts };
      let unreadDelta = 0;
      for (const entry of inbox.items) {
        const replaced = updated.get(entry.id);
        if (replaced) {
          const beforeStatus = inboxItemStatus(entry);
          const afterStatus = inboxItemStatus(replaced);
          if (beforeStatus !== afterStatus) {
            counts[beforeStatus] = Math.max(0, (counts[beforeStatus] ?? 0) - 1);
            counts[afterStatus] = (counts[afterStatus] ?? 0) + 1;
          }
          unreadDelta +=
            (inboxItemUnseenActive(replaced) ? 1 : 0) - (inboxItemUnseenActive(entry) ? 1 : 0);
        }
        const current = replaced ?? entry;
        const hiddenByFilter =
          (status === "active" && (current.doneAt || current.snoozedUntil)) ||
          (status === "done" && !current.doneAt) ||
          (status === "snoozed" && (!current.snoozedUntil || current.doneAt));
        if (!hiddenByFilter) next.push(current);
      }
      inbox.items = next;
      inbox.counts = counts;
      if (inbox.listedSource === "all") {
        inbox.allCount = counts[status] ?? next.length;
      }
      if (!inbox.items.some((entry) => entry.id === inbox.selectedId)) {
        const fallbackIndex =
          prevIndex >= 0 ? Math.min(prevIndex, Math.max(0, inbox.items.length - 1)) : 0;
        inbox.selectedId = inbox.items[fallbackIndex]?.id ?? null;
      }
      if (inbox.global && !inbox.unreadStream) {
        inbox.unread = Math.max(0, inbox.unread + unreadDelta);
      }
      if (meta?.undoLabel && updated.size > 0)
        inbox.undos.push({ key: frame.id, label: meta.undoLabel, ids: [...updated.keys()] });
      const back = (id) => updated.has(id) && inboxItemStatus(updated.get(id)) === "active";
      inbox.undos = inbox.undos.filter(({ ids }) => !ids.some(back));
      if (restored || !frame.result?.items) inbox.stale = true;
    }
    listChangedInbox();
    return true;
  }

  if (frame.id === inbox.startKey) {
    const started = inbox.startItem;
    inbox.startKey = null;
    inbox.startItem = null;
    if (frame.error) {
      inbox.error = rpc.interrupted(frame.error)
        ? lostInbox
        : rpc.reason(frame.error, "Unable to start thread.");
    } else {
      inbox.error = null;
      const { threadId, linkError } = frame.result ?? {};
      if (threadId && started) {
        inbox.items = inbox.items.map((entry) =>
          entry.id === started.id ? { ...entry, threadId } : entry,
        );
      }
      if (linkError && threadId) {
        inbox.pendingLink = {
          threadId,
          itemId: started?.id,
          kind: started?.kind ?? "pull_request",
          url: started?.url ?? "",
          error: linkError,
        };
      } else if (threadId) {
        inbox.pendingLink = null;
        if (inbox.follow && active() === "inbox" && inbox.selectedId === started?.id)
          activateThread(threadId);
      }
    }
    return true;
  }

  if (frame.id === inbox.linkRetryKey) {
    inbox.linkRetryKey = null;
    if (frame.error) {
      if (inbox.pendingLink) {
        inbox.pendingLink = {
          ...inbox.pendingLink,
          error: rpc.interrupted(frame.error)
            ? lostInbox
            : rpc.reason(frame.error, "Unable to link item."),
        };
      }
    } else if (inbox.pendingLink) {
      const { threadId, itemId } = inbox.pendingLink;
      inbox.pendingLink = null;
      if (inbox.follow && active() === "inbox" && inbox.selectedId === itemId)
        activateThread(threadId);
    }
    return true;
  }

  if (homes.receive(frame) || botMoves.receive(frame)) return true;

  if (frame.id === ctx.spaceKey) {
    ctx.spaceKey = null;
    ctx.space = frame.result?.space ?? null;
    if (settings.scope?.reconnecting) {
      if (ctx.space || !settings.scope.space) selectSettingsSpace(settings.scope.space);
      else settings.error = rpc.reason(frame.error, "Unable to restore the selected space.");
    } else if (
      currentDialog === "settings" &&
      SPACE_PAGES.has(settings.group) &&
      !settings.pageScopes.has(settings.group) &&
      ctx.space
    ) {
      applyPageScope(settings.group);
    }
    return true;
  }
  if (frame.id === ctx.machineKey) {
    ctx.machineKey = null;
    ctx.localMachine = frame.result ?? null;
    if (ctx.localMachine) ctx.machineIcons.setHere(ctx.localMachine);
    return true;
  }

  if (frame.id === bots.getKey) {
    const targetBotId = bots.getBotId;
    bots.getKey = null;
    bots.getBotId = null;
    if (frame.error) {
      bots.error = rpc.reason(frame.error, "Unable to load bot details.");
    } else if (frame.result?.bot) {
      bots.error = null;
      const { bot, index = "", notes = [] } = frame.result;
      bots.details.set(targetBotId, { index, notes });
      const known = homes.find(targetBotId);
      if (known) homes.put(homeOf(known), bot);
      botMemoryModal.syncBot(homes.find(targetBotId), notes);
    } else if (targetBotId) {
      bots.details.delete(targetBotId);
    }
    return true;
  }

  if (frame.id === bots.activityKey) {
    const targetBotId = bots.activityBotId;
    bots.activityKey = null;
    bots.activityBotId = null;
    if (!frame.error && targetBotId) {
      bots.activityByBot.set(targetBotId, frame.result?.activities ?? []);
    }
    return true;
  }

  if (frame.id === bots.pairKey) {
    bots.pairKey = null;
    if (bots.pairChat) {
      if (frame.error) {
        bots.pairChat = {
          ...bots.pairChat,
          loading: false,
          error: rpc.reason(frame.error, "Unable to load bot conversation."),
        };
      } else {
        bots.pairChat = {
          link: bots.pairChat.link,
          botA: frame.result?.botA ?? bots.pairChat.botA,
          botB: frame.result?.botB ?? bots.pairChat.botB,
          messages: frame.result?.messages ?? [],
          loading: false,
          error: null,
        };
      }
    }
    return true;
  }

  if (frame.id === bots.deleteKey) {
    const botId = bots.deleteBotId;
    bots.deleteKey = null;
    bots.deleteBotId = null;
    if (frame.error) {
      bots.error = rpc.interrupted(frame.error)
        ? lostBot
        : rpc.reason(frame.error, "Unable to delete bot.");
    } else {
      bots.error = null;
      bots.confirmDelete = null;
      if (bots.shown?.id === botId) bots.shown = null;
      const removed = homes.find(botId);
      if (removed) homes.remove(homeOf(removed), removed.botId);
    }
    return true;
  }

  if (receiveSettingsScope(frame)) return true;
  if (frame.id === settings.stream) {
    settings.subscribed = !!frame.chunk;
    if (!frame.chunk) {
      settings.stream = null;
      if (currentDialog === "settings" && !settings.listKey) fetchSettings();
      return true;
    }
    for (const { item } of frame.result) {
      if (item._tag === "Snapshot") {
        settings.listKey = null;
        settings.uiKey = null;
        settings.local = visibleSettings(item.settings);
        if (!settings.local.some((entry) => entry.layer === "space")) {
          settings.userLocal = settings.local;
        }
        if (Array.isArray(item.pages) || Array.isArray(item.sections)) {
          settings.localUi = {
            pages: Array.isArray(item.pages) ? item.pages : [],
            sections: Array.isArray(item.sections) ? item.sections : [],
          };
        }
        spaceManager.refresh();
        if (!extensionWatch) {
          extensionWatch = "pages:" + ++serial;
          outgoing.push({ id: extensionWatch, method: "extension.watch" });
        }
      } else if (item._tag === "Changed") {
        settings.local = updateSetting(settings.local, item.setting);
        if (item.setting.layer !== "space" && settings.userLocal) {
          settings.userLocal = updateSetting(settings.userLocal, item.setting);
        }
      }
    }
    if (!localHasSpaceOverride()) {
      settings.userLocal = settings.local;
    } else if (settings.userLocal === settings.local) {
      settings.userLocal = null;
    }
    if (settings.scope?.space === null) {
      if (localHasSpaceOverride()) {
        const needsDefaults = frame.result.some(
          ({ item }) => item._tag === "Snapshot" || item.setting.layer === "space",
        );
        ensureUserLocal(needsDefaults);
        settings.scope.items = settings.userLocal ?? settings.local;
      } else {
        settings.scope.items = settings.userLocal;
      }
    }
    followTheme();
    return true;
  }
  if (frame.id === settings.linksKey) {
    settings.linksKey = null;
    settings.links = (frame.result?.links ?? [])
      .filter((l) => l.machine && !l.ended && l.status !== "expired")
      .map((l) => ({
        machine: l.machine,
        name: l.label || l.name,
        remote: true,
        disabled: l.level !== "full-access",
      }));
    if (frame.error) settings.error = rpc.reason(frame.error, "Unable to list linked machines.");
    else if (currentDialog === "settings" && settings.target === null) {
      ensureAllRemotesCached();
    }
    return true;
  }
  if (frame.id === settings.uiKey) {
    settings.uiKey = null;
    if (!frame.error && frame.result) {
      settings.localUi = {
        pages: Array.isArray(frame.result.pages) ? frame.result.pages : [],
        sections: Array.isArray(frame.result.sections) ? frame.result.sections : [],
      };
    }
    return true;
  }
  if (frame.id === settings.listKey) {
    settings.listKey = null;
    if (frame.error) {
      settings.error = rpc.reason(frame.error, "Unable to load settings.");
    } else {
      settings.local = visibleSettings(frame.result);
      if (!localHasSpaceOverride()) {
        settings.userLocal = settings.local;
      } else if (settings.userLocal === settings.local) {
        settings.userLocal = null;
      }
      if (settings.scope?.space === null) {
        if (localHasSpaceOverride()) {
          settings.scope.items = settings.userLocal ?? settings.local;
          ensureUserLocal();
        } else {
          settings.scope.items = settings.local;
        }
      }
      followTheme();
    }
    return true;
  }

  if (settingsView.receive(frame)) return true;
  if (newBotModal.receive(frame)) return true;
  if (botInspectorView.receive(frame)) return true;
  for (const modal of routineModals.values()) if (modal.receive(frame)) return true;
  if (botMemoryModal.receive(frame)) return true;

  if (frame.id === settings.writeKey) {
    const input = settings.writeInput;
    const id = input.id;
    const target = settings.writeTarget;
    const originScope = target?.app ? null : settings.writeScope;
    const result = settingResult(frame, target);
    settings.writeTarget = null;
    settings.writeScope = null;
    settings.writeKey = null;
    settings.writeInput = null;
    if (frame.error || result?.id !== id) {
      settings.error = rpc.interrupted(frame.error)
        ? lostSetting
        : rpc.reason(frame.error, "Unable to update setting.");
    } else {
      if (!settings.remoteWriteFailed) settings.error = null;
      if (target?.remote || originScope?.space === null) {
        applyMachineDefault(result, target, input);
      } else if (originScope?.space) {
        if (originScope.items) originScope.items = updateSetting(originScope.items, result);
      } else {
        settings.local = updateSetting(settings.local, result);
        if (result.layer !== "space" && settings.userLocal) {
          settings.userLocal = updateSetting(settings.userLocal, result);
        }
      }
      if (id === "machines.name" && target?.remote) {
        const named = (each) =>
          each.machine === target.machine ? Object.assign({}, each, { name: result.value }) : each;
        settings.links = settings.links.map(named);
        if (settings.target) settings.target = named(settings.target);
        for (const [page, scope] of settings.pageScopes)
          if (scope.machine)
            settings.pageScopes.set(page, { ...scope, machine: named(scope.machine) });
      }
      if (id === "machines.name" && !target?.remote) {
        if (settings.target && !settings.target.remote) {
          settings.target = { ...settings.target, name: result.value };
        }
        ctx.localMachine = null;
        fetchMachine();
      }
      if (
        (!originScope || originScope.space === null) &&
        !target?.remote &&
        id === "themes.selected"
      )
        followTheme();
      settingsView.saved(id);
    }
    return true;
  }

  if (frame.id === handoff.optionsKey) {
    handoff.optionsKey = null;
    if (frame.error) {
      handoff.error = rpc.reason(frame.error, "Unable to check linked machines.");
    } else {
      handoff.error = null;
      handoff.loaded = true;
      handoff.options = frame.result?.options ?? [];
      const current = handoff.options.find(
        (entry) => entry.usable && entry.machine === handoff.selectedMachine,
      );
      const fallback = handoff.options.find((entry) => entry.usable) ?? null;
      const chosen = current ?? fallback;
      handoff.selectedMachine = chosen?.machine ?? null;
      handoff.selectedProject = chosen?.targets?.[0]?.projectId ?? null;
    }
    return true;
  }

  if (frame.id === handoff.checkKey) {
    const machine = handoff.checkMachine;
    handoff.checkKey = null;
    handoff.checkMachine = null;
    if (frame.error) {
      handoff.error = rpc.reason(frame.error, "Unable to inspect remote checkouts.");
    } else {
      handoff.error = null;
      const updated = (frame.result?.options ?? []).find((entry) => entry.machine === machine);
      if (updated) {
        handoff.checkedMachines.add(machine);
        handoff.options = handoff.options.map((entry) =>
          entry.machine === machine ? updated : entry,
        );
        if (handoff.selectedMachine === machine) {
          handoff.selectedProject = updated.targets?.[0]?.projectId ?? null;
        }
      }
    }
    return true;
  }

  if (frame.id === handoff.moveKey) {
    handoff.moveKey = null;
    if (frame.error) {
      handoff.error = rpc.interrupted(frame.error)
        ? lostThread
        : rpc.reason(frame.error, "Unable to move thread.");
    } else {
      handoff.error = null;
      handoff.result = frame.result ?? null;
    }
    return true;
  }

  if (frame.id === handoff.cancelKey) {
    handoff.cancelKey = null;
    if (frame.error) {
      handoff.error = rpc.interrupted(frame.error)
        ? lostThread
        : rpc.reason(frame.error, "Unable to cancel move.");
      if (!rpc.interrupted(frame.error)) handoff.allowForceCancel = true;
    } else {
      handoff.error = null;
      handoff.allowForceCancel = false;
      handoff.result = null;
      if (handoff.threadId) fetchHandoff(handoff.threadId);
    }
    return true;
  }

  return false;
}

function disconnect() {
  assets.clear();
  ctx.icons = [];
  setExtensionIcons([]);
  extensionViews.disconnect();
  themeStream = followedTheme = iconsKey = viewsKey = null;
  extensionWatch = null;
  ctx.extensionStates = null;
  updates.disconnect();
  setupCheck = null;
  if (setupSave) setupFailure();
  setupSave = null;
  spaceManager.disconnect();
  for (const page of pages.values()) page.disconnect();
  inboxController.disconnect();
  ctx.connected = false;
  outgoing.length = 0;
  providersKey = null;
  usage.key = usage.providers = null;
  usage.error = null;

  paletteView.disconnect();

  inbox.listKey = null;
  inbox.choicesKey = null;
  inbox.refreshKey = null;
  waiting.lost();
  synced.lost();
  ctx.sync = null;
  inbox.unreadStream = null;
  inbox.allStream = null;
  inbox.allStreamSynced = false;
  if (inbox.actionKey || inbox.startKey || inbox.linkRetryKey) {
    inbox.actionKey = null;
    inbox.actionMeta = null;
    inbox.startKey = null;
    inbox.startItem = null;
    inbox.linkRetryKey = null;
    inbox.error = lostInbox;
  }

  ctx.machineKey = null;
  ctx.localMachine = null;
  ctx.machineIcons.disconnect();
  ctx.spaceKey = null;
  ctx.space = null;
  homes.disconnect();
  botMoves.disconnect();
  bots.getKey = null;
  bots.getBotId = null;
  bots.activityKey = null;
  bots.activityBotId = null;
  bots.pairKey = null;
  newBotModal.disconnect();
  botInspectorView.disconnect();
  for (const modal of routineModals.values()) modal.disconnect();
  botMemoryModal.disconnect();
  if (bots.deleteKey) {
    bots.deleteKey = null;
    bots.deleteBotId = null;
    bots.error = lostBot;
  }

  settings.stream = null;
  settings.subscribed = false;
  settings.userLocal = null;
  settings.userRead = null;
  settings.spaceCache.clear();
  settings.remoteCache.clear();
  settings.remoteWrites.clear();
  settings.remoteWriteFailed = false;
  if (settings.scope) {
    settings.editingId = null;
    settings.scope.items = settings.scope.stream = null;
    settings.scope.reconnecting = true;
  }
  settings.listKey = null;
  settings.uiKey = null;
  settings.linksKey = null;
  settings.remoteKey = null;
  settings.remoteUiKey = null;
  settings.pendingRemoteUi = null;
  settings.requested = null;
  settings.requestedFrom = null;
  settingsView.disconnect();
  if (settings.writeKey) {
    settings.writeKey = null;
    settings.writeInput = null;
    settings.writeTarget = null;
    settings.writeScope = null;
    settings.error = lostSetting;
  }

  handoff.optionsKey = null;
  handoff.checkKey = null;
  handoff.checkMachine = null;
  if (handoff.moveKey || handoff.cancelKey) {
    handoff.moveKey = null;
    handoff.cancelKey = null;
    handoff.error = lostThread;
  }
}

function defaultWorkspace(projectId) {
  const project = projectId ? ctx.projects.get(projectId) : null;
  const raw = project?.defaultThreadEnvMode ?? ctx.preferences["threads.defaultWorkspace"];
  return raw === "worktree" ? "worktree" : "folder";
}

function defaultAccessMode(projectId) {
  const project = projectId ? ctx.projects.get(projectId) : null;
  return (
    project?.defaultAccessMode ??
    ctx.preferences["threads.defaultPermissions"] ??
    "approval-required"
  );
}

const inboxController = inboxView({
  inbox,
  ctx,
  invoke,
  call: (method, id, input) => request(method, { id, input }),
  interrupt: unsubscribe,
  enabled,
  openExternal,
  fetchInbox,
  listInbox,
  loadMoreInbox,
  runInboxAction,
  pickModel,
  defaultWorkspace,
  defaultAccessMode,
  accessOptions,
  reasonLabels,
  activateThread,
  openExtensions: () => open("extensions"),
  openSourceControl: () => openSettingsSection("source-control"),
  close,
});

const homes = require("./bot-homes").createBotHomes({
  invoke,
  subscribe,
  unsubscribe,
  ctx,
  enabled,
  onListed(home, isSnapshot) {
    if (isSnapshot && !home.link) {
      bots.loaded = true;
      bots.error = null;
    }
    selectListedBot(home, isSnapshot);
    for (const id of bots.details.keys())
      if (!homes.find(id) && id !== bots.selectedId) bots.details.delete(id);
    botMoves.follow();
  },
  onFailed(error) {
    if (!rpc.interrupted(error)) bots.error = rpc.reason(error, "Unable to load bots.");
  },
  onRoutineChanged: (link, automation) => routineModals.get(link)?.sync(automation),
});

const botMoves = require("./bot-moves")({
  homes,
  invoke,
  isLaptop: ({ symbol }) => symbol === "laptop",
  watched: () => [...drafts.written(), ...(hasLeft(bots.shown) ? [bots.shown.id] : [])],
  onArrived(from, to) {
    const bot = homes.find(to);
    bots.arrived.push({ from, to, threadId: bot.threadId });
    botInspectorView.moved(from, to);
    botMemoryModal.moved(from, bot);
    moveRoutineModal(from, bot);
    if (from !== bots.selectedId) return;
    bots.shown = bot;
    bots.selectedId = to;
    if (currentPage === "bots") fetchBotDetail(to);
  },
  onOutOfReach(id, machine) {
    if (id !== bots.selectedId || !bots.shown) return;
    const { name } = bots.shown;
    selectFirstBot();
    bots.error = machine ? `${name} moved to ${machine}.` : null;
    if (currentPage === "bots") fetchBotDetail(bots.selectedId);
  },
});

let lastBotStyle = "dither";
const newBotModal = require("./new-bot")({
  homes,
  modelsAt: (home) => modelsAt(home),
  onCreated(home, bot) {
    lastBotStyle = bot.avatar?.face?.style ?? lastBotStyle;
    bots.error = null;
    homes.put(home, bot);
    chooseBot(homes.windowId(home.link, bot.id));
  },
});

const createRoutineModal = require("./bot-routine-modal");
/** What edits the routines of each home, by its link. */
const routineModals = new Map();

function routineModalOf(bot) {
  const { link } = bot;
  if (!routineModals.has(link)) {
    const modal = createRoutineModal({
      home: homeOf(bot),
      onSaved: fetchBotDetail,
      onDeleted: fetchBotDetail,
      onOpenThread: (threadId, home) => activateThread(threadId, home.link),
      onConnect: (page, home) =>
        openSettings(page, home.link && { ...home.machine(), remote: true }),
    });
    routineModals.set(link, modal);
  }
  return routineModals.get(link);
}

/** Takes the open routine of the bot `from` along to where that is now `bot`. */
function moveRoutineModal(from, bot) {
  for (const [link, modal] of routineModals) {
    if (!modal.moved(from, bot, homeOf(bot))) continue;
    routineModals.delete(link);
    routineModals.set(bot.link, modal);
    return;
  }
}

const reachesSelected = () => {
  const bot = selectedBot();
  return bot ? canChange(bot) : ctx.connected;
};

function renderRoutineModal(chrome) {
  for (const modal of routineModals.values()) {
    const drawn = modal.render(reachesSelected(), chrome);
    if (drawn) return drawn;
  }
  return null;
}

const botMemoryModal = require("./bot-memory-modal")({
  callBot,
  onRefreshBot: fetchBotDetail,
});

const botInspectorView = require("./bot-inspector")({
  onBotUpdated: homes.put,
  onIdentitySaved(home, bot) {
    lastBotStyle = bot.avatar?.face?.style ?? lastBotStyle;
    homes.put(home, bot);
  },
  onRefreshBot: fetchBotDetail,
  onAddRoutine(bot) {
    bots.menu = false;
    bots.confirmDelete = null;
    routineModalOf(bot).showCreate(bot);
  },
  onEditRoutine(bot, automation, initialTab) {
    bots.menu = false;
    bots.confirmDelete = null;
    routineModalOf(bot).showEdit(bot, automation, initialTab);
  },
  onMove: botMoves.ask,
  onOpenMemory(bot) {
    bots.menu = false;
    bots.confirmDelete = null;
    const detail = bots.details.get(bot.id);
    botMemoryModal.show(bot, detail?.notes ?? [], detail?.index ?? "");
  },
});

function chooseBot(id) {
  open("bots");
  bots.selectedId = id;
  bots.shown = homes.find(id);
  bots.pairChat = null;
  bots.pairKey = null;
  bots.confirmDelete = null;
  bots.error = null;
  fetchBotDetail(id);
}

function newBot() {
  bots.confirmDelete = null;
  bots.menu = false;
  newBotModal.show(ctx.preferences["bots.defaultModel"] ?? pickModel(null), lastBotStyle);
}

function selectedBot() {
  if (currentPage !== "bots") return null;
  return homes.find(bots.selectedId) ?? (hasLeft(bots.shown) ? bots.shown : null);
}

function botState(bot) {
  if (bot.isAway) return "idle";
  if (bot.moving) return "moving";
  const home = homeOf(bot);
  const status = home.activity[bot.botId];
  const routines = home.routines.of(bot).filter((routine) => routine.enabled);
  if (status === "needsYou" || routines.some((r) => r.lastRun?.status === "waiting"))
    return "needsYou";
  if (status === "working" || routines.some(isRunning)) return "working";
  if (routines.some((r) => r.triggers.some((t) => t.kind !== "schedule"))) return "watching";
  return routines.length ? "scheduled" : "idle";
}

function botInspector(chrome) {
  const selected = selectedBot();
  return botInspectorView.render({
    bot: selected,
    at: homeOf(selected),
    machines: homes.machines(),
    detail: bots.details.get(selected.id),
    models: {
      ...modelsAt(homeOf(selected)),
      hiddenModels: ctx.preferences["threads.hiddenModels"],
      modelOrder: ctx.preferences["threads.modelOrder"],
      presets: ctx.preferences["threads.modelPresets"],
    },
    state: botState(selected),
    connected: ctx.connected,
    chrome,
  });
}

/** The agents and models of `home`, as its bots can use them. */
const modelsAt = (home) =>
  home.link
    ? {
        providers: home.models.providers,
        error: home.models.error,
        refresh: () => homes.readModels(home),
      }
    : { providers, error: providersError, refresh: readProviders };

function formatPairTime(ms) {
  if (!ms) return "";
  try {
    const d = new Date(ms);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const h = d.getHours();
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    const min = String(d.getMinutes()).padStart(2, "0");
    return (
      days[d.getDay()] +
      ", " +
      months[d.getMonth()] +
      " " +
      d.getDate() +
      " " +
      h12 +
      ":" +
      min +
      " " +
      ampm
    );
  } catch {
    return "";
  }
}

/** What a message to `selected` can name besides threads, as the menu at the caret lists it. */
function mentionTargets(selected) {
  return {
    bot: homeOf(selected)
      .items.filter(({ id }) => id !== selected.botId)
      .map(({ id, name, avatar }) => ({ kind: "bot", id, name, avatar })),
    routine: homeOf(selected).routines.mentions(selected),
  };
}

function botNameColor(color) {
  if (color === "green") return "status-success";
  if (color === "orange" || color === "yellow") return "status-warning";
  if (color === "red" || color === "pink") return "status-danger";
  if (color === "blue" || color === "cyan" || color === "purple") return "text-interactive";
  return "text-strong";
}

function renderPairChat(chrome, pair) {
  const { botA, botB, messages, loading, error } = pair;
  const rows = [];
  let lastStamp = 0;
  for (const msg of messages) {
    if (!lastStamp || msg.createdAt - lastStamp > 10 * 60 * 1000) {
      lastStamp = msg.createdAt;
      rows.push(
        row({ key: "pair-ts-" + msg.id, w: "full", justify: "center", pt: 4 }, [
          label(formatPairTime(msg.createdAt), "meta", { color: "text-weaker" }),
        ]),
      );
    }
    const senderColor = msg.fromAvatar?.color || "blue";
    const threadMentions = (msg.mentions ?? []).filter((m) => m.kind === "thread");
    rows.push(
      row({ key: "pair-msg-" + msg.id, w: "full", align: "end", gap: 10 }, [
        botPortrait(msg.fromBotName, msg.fromAvatar, 24),
        col({ maxW: 540, minW: 0, gap: 4 }, [
          label(msg.fromBotName, "meta", { color: botNameColor(senderColor), weight: 500 }),
          col(
            {
              py: 11,
              px: 14,
              gap: 6,
              radius: radius.panel,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
            },
            [
              threadMentions.length
                ? row(
                    { w: "full", wrap: true, align: "center", gap: 8 },
                    threadMentions.map((m, idx) =>
                      row(
                        {
                          key: "pair-thread-" + msg.id + "-" + idx,
                          role: "button",
                          label: "Open thread " + (m.title || m.threadId),
                          focusable: true,
                          align: "center",
                          gap: 5,
                          radius: radius.sm,
                          hover: "surface-hover",
                          onPress: () => {
                            closePairChat();
                            activateThread(m.threadId, pair.link);
                          },
                        },
                        [
                          icon("comment", "text-interactive", 14),
                          label(m.title || m.threadId, "control", {
                            color: "text-interactive",
                            weight: 500,
                          }),
                        ],
                      ),
                    ),
                  )
                : null,
              label(references.plain(msg.text), "body", { color: "text-strong", wrap: true }),
            ],
          ),
        ]),
      ]),
    );
  }

  return col({ key: "page-bots-pair", grow: 1, minH: 0, w: "full", exit: "none" }, [
    windowDrag([
      pageHeader(
        {
          key: "pair-header",
          h: 52,
          justify: "center",
          inset: chrome.headerInset,
          pr: chrome.headerEnd,
        },
        [
          row(
            {
              key: "pair-header-pill",
              h: 32,
              px: 12,
              gap: 8,
              align: "center",
              radius: 16,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
            },
            [
              botPortrait(botA.name, botA.avatar, 18),
              label(botA.name, "control", { color: "text-strong", weight: 500 }),
              label("⇄", "meta", { color: "text-weaker" }),
              botPortrait(botB.name, botB.avatar, 18),
              label(botB.name, "control", { color: "text-strong", weight: 500 }),
            ],
          ),
        ],
      ),
    ]),
    divider(),
    col({ w: "full", grow: 1, minH: 0, scrollY: true, align: "center", px: 24, py: 24 }, [
      col({ w: "full", maxW: 640, gap: 18 }, [
        error
          ? feedback("pair-error", error, {
              dismiss: () => {
                if (bots.pairChat) bots.pairChat = { ...bots.pairChat, error: null };
              },
            })
          : null,
        loading
          ? null
          : rows.length
            ? col({ w: "full", gap: 18 }, rows)
            : emptyState({
                symbol: "comment",
                title: "No messages between these bots yet",
                grow: 0,
              }),
      ]),
    ]),
    row({ w: "full", justify: "center", py: 14, shrink: false }, [
      button({ key: "pair-close-chat", title: "Close chat", onPress: closePairChat }),
    ]),
  ]);
}

function renderBots(chrome) {
  const selected = selectedBot();
  if (selected && bots.pairChat) {
    return renderPairChat(chrome, bots.pairChat);
  }
  const dismissMenu = () => {
    bots.menu = false;
    bots.moveMenu = null;
    bots.confirmDelete = null;
  };
  const destinations = selected
    ? homes.machines().filter(({ home }) => home !== homeOf(selected))
    : [];
  const option = menuItems(bots.moveMenu, (next) => (bots.moveMenu = next));
  const current = ctx.threads.get(selected?.threadId);
  return col({ key: "page-bots", grow: 1, minH: 0, w: "full", exit: "none" }, [
    windowDrag([
      pageHeader(
        {
          key: "page-header",
          gap: 10,
          inset: chrome.headerInset,
          pr: chrome.headerEnd,
        },
        [
          selected
            ? box({ opacity: selected.isAway ? 0.5 : 1, shrink: false }, [
                botPortrait(selected.name, selected.avatar, 20, { state: botState(selected) }),
              ])
            : null,
          label(selected?.title ?? "Bots", "card", { truncate: true, minW: 0 }),
          current?.working
            ? label("1 thread running", "meta", { color: "text-interactive" })
            : null,
          box({ grow: 1 }),
          selected
            ? iconButton({
                key: "bot-options",
                symbol: "more",
                title: "Bot options",
                pressed: bots.menu,
                onPress: () => {
                  bots.menu = !bots.menu;
                  bots.moveMenu = null;
                },
              })
            : null,
          selected && bots.menu
            ? anchored(
                {
                  anchor: "bot-options",
                  side: "bottom",
                  align: "end",
                  gap: 6,
                  onDismiss: dismissMenu,
                  focusReturn: "bot-options",
                },
                [
                  menu({ key: "bot-options-menu", width: 220, label: "Bot options" }, [
                    destinations.length
                      ? option({
                          key: "bot-move",
                          title: "Move to",
                          symbol: "handoff",
                          submenu: "machines",
                          disabled: !canChange(selected),
                        })
                      : null,
                    option({
                      key: "bot-delete",
                      title: "Delete bot",
                      symbol: "delete",
                      danger: true,
                      disabled: !canChange(selected) || !!bots.deleteKey,
                      onPress: () => {
                        dismissMenu();
                        bots.error = null;
                        bots.confirmDelete = selected.id;
                      },
                    }),
                  ]),
                ],
              )
            : null,
          selected && bots.menu && bots.moveMenu && canChange(selected)
            ? anchored(
                {
                  anchor: "bot-move",
                  side: "right",
                  align: "start",
                  gap: 4,
                  onClose: () => (bots.moveMenu = null),
                },
                [
                  menu(
                    { key: "bot-move-menu", width: 220, label: "Move to" },
                    destinations.map((to, index) =>
                      menuItem({
                        key: "bot-move-" + to.key,
                        title: to.title,
                        symbol: to.symbol,
                        detail: to.detail,
                        disabled: to.disabled,
                        autoFocus: index === 0,
                        onPress: () => {
                          dismissMenu();
                          botMoves.ask(selected, to);
                        },
                      }),
                    ),
                  ),
                ],
              )
            : null,
          selected ? botMoves.dialog(selected, canChange(selected)) : null,
          selected && bots.confirmDelete === selected.id
            ? confirmDialog({
                key: "bot-delete-dialog",
                title: "Delete “" + selected.title + "”?",
                message:
                  bots.error ??
                  "This permanently deletes the bot, its chat history, routines, and memory notes.",
                cancelKey: "bot-delete-cancel",
                confirmKey: "bot-delete-confirm",
                confirmTitle: "Delete",
                confirmSymbol: "delete",
                disabled: !!bots.deleteKey,
                confirmDisabled: !canChange(selected),
                focusReturn: "bot-options",
                onCancel: dismissMenu,
                onConfirm: () => {
                  bots.deleteBotId = selected.id;
                  bots.error = null;
                  bots.deleteKey = callBot(selected, "bots.remove");
                },
              })
            : null,
        ],
      ),
    ]),
    divider(),
    bots.error && !bots.confirmDelete
      ? feedback("bot-error", bots.error, {
          dismiss: () => {
            bots.error = null;
          },
        })
      : null,
    selected && !chrome.panelShown ? botInspectorView.hidden(selected, homeOf(selected)) : null,
    selected
      ? slot({
          name: "thread.content",
          id: "bot-" + selected.id,
          input: {
            bot: {
              id: selected.id,
              name: selected.name,
              avatar: selected.avatar,
              instructions: selected.instructions,
              modelSelection: selected.modelSelection,
              index: bots.details.get(selected.id)?.index,
              botId: selected.botId,
              home: homeOf(selected).machine()?.machine,
              machine: selected.link,
              machineName: homeOf(selected).machine()?.name,
              machineIcon: homeOf(selected).icon(),
              isAway: selected.isAway,
              isCard: selected.isCard,
              hasRoutines: !!selected.routines?.length,
              moving: selected.moving && {
                label: selected.moving.to.label,
                isAway: !!homes.on(selected.moving.to.machine)?.away,
                isUnlinked:
                  selected.moving.stage === "confirming" &&
                  ctx.machineIcons.isUnlinked(selected.moving.to.machine),
              },
              moveFailed: selected.moveFailed && {
                why: selected.moveFailed.why,
                label: selected.moveFailed.to.label,
              },
              moves: selected.moves,
            },
            thread: selected.threadId
              ? {
                  threadId: selected.threadId,
                  modelSelection: selected.modelSelection,
                  machine: selected.link,
                }
              : null,
            room: chrome.room,
            mentionTargets: mentionTargets(selected),
            activities: bots.activityByBot.get(selected.id) ?? [],
            hiddenModels: ctx.preferences["threads.hiddenModels"],
            modelPresets: ctx.preferences["threads.modelPresets"],
            hasSpacePresets: localSetting("threads.modelPresets")?.layer === "space",
            modelOrder: ctx.preferences["threads.modelOrder"],
            connected: ctx.connected,
          },
        })
      : row({ w: "full", grow: 1, center: true }, [
          bots.loaded
            ? button({
                key: "create-bot",
                title: "New bot",
                symbol: "plus",
                showTitle: true,
                onPress: newBot,
              })
            : null,
        ]),
  ]);
}

const settingsView = createSettingsView({
  spaceManager,
  open,
  settings,
  ctx,
  invoke: invokeSetting,
  invokeOnMachine,
  writeAllMachinesSetting,
  kernelStatus() {
    const id = "pages:" + ++serial;
    outgoing.push({ id, method: "kernel.status" });
    return id;
  },
  subscribe: (id, input, machine) => subscribe(id, input, settings.scope?.stream, machine),
  unsubscribe: (id) => unsubscribe(id, settings.scope?.stream),
  updates: updates.state,
  unwrap: (frame, target) => settingResult(frame, target),
  selectMachine,
  selectSettingsSpace,
  switchSettingsPage,
  applyMachineDefault,
  applyLocalSetting,
  close,
});

function renderHandoff(chrome, thread) {
  if (!thread || thread.threadId !== handoff.threadId) return null;
  const chosen =
    handoff.options.find((entry) => entry.usable && entry.machine === handoff.selectedMachine) ??
    null;
  const targets = chosen?.targets ?? [];
  const chosenTarget =
    targets.find((t) => t.projectId === handoff.selectedProject) ?? targets[0] ?? null;
  const moveState = handoff.result?.handoff?.state ?? thread.move?.state ?? null;
  const activeMove =
    (handoff.result && !handoff.result.done) || (moveState && moveState !== "departed");
  const departed = moveState === "departed";
  const blockedByThread = thread.working || waitsOnYou(thread);
  const canMove =
    ctx.connected &&
    !!chosen &&
    chosen.usable &&
    !blockedByThread &&
    !activeMove &&
    !departed &&
    !handoff.moveKey &&
    !handoff.cancelKey;

  const body = col(
    { key: "handoff-body", w: "full", maxH: chrome.height - 140, gap: 8, scrollY: true },
    [
      col({ w: "full", px: menuLayout.rowPad }, [
        label("Continue on another machine", "control", { weight: 500, color: "text-strong" }),
      ]),
      handoff.error
        ? feedback("handoff-error", handoff.error, {
            dismiss: () => {
              handoff.error = null;
            },
          })
        : null,
      blockedByThread
        ? label("Finish or stop the current run before moving this thread.", "meta", {
            key: "handoff-blocked",
            color: "status-warning",
            wrap: true,
          })
        : null,
      handoff.result?.next
        ? col(
            {
              key: "handoff-next",
              w: "full",
              pad: 12,
              gap: 4,
              radius: radius.lg,
              fill: "surface-1",
            },
            [label(handoff.result.next, "control", { color: "text-strong", wrap: true })],
          )
        : null,
      col(
        { key: "handoff-machines", w: "full", gap: 2 },
        handoff.options.map((option) =>
          menuItem({
            key: "handoff-machine-" + option.machine,
            symbol: ctx.machineIcons.linked(option.machine),
            title: option.label || option.machine,
            detail: option.usable ? undefined : option.reason,
            wrapDetail: true,
            marked: chosen?.machine === option.machine,
            disabled: !option.usable || !ctx.connected || !!handoff.moveKey || !!handoff.cancelKey,
            onPress: option.usable
              ? () => {
                  handoff.error = null;
                  handoff.selectedMachine = option.machine;
                  handoff.selectedProject = option.targets?.[0]?.projectId ?? null;
                  if (!handoff.checkedMachines.has(option.machine) && !handoff.checkKey) {
                    handoff.checkMachine = option.machine;
                    handoff.checkKey = invoke("threads.handoffOptions", {
                      threadId: thread.threadId,
                      machine: option.machine,
                    });
                  }
                }
              : undefined,
          }),
        ),
      ),
      handoff.loaded && handoff.options.length === 0
        ? label("No linked machines available.", "meta", { key: "handoff-no-machines" })
        : null,
      targets.length > 0
        ? col({ key: "handoff-targets", w: "full", gap: 4 }, [
            label("Target checkout", "section", { key: "handoff-targets-label" }),
            ...targets.map((target) =>
              menuItem({
                key: "handoff-target-" + target.projectId,
                symbol: "folder",
                title: target.title,
                detail: target.folder,
                marked: chosenTarget?.projectId === target.projectId,
                onPress: () => {
                  handoff.selectedProject = target.projectId;
                },
              }),
            ),
          ])
        : null,
      chosen?.sends
        ? col({ key: "handoff-summary", w: "full", gap: 4, px: menuLayout.rowPad }, [
            label(chosen.sends, "meta", { key: "handoff-sends", wrap: true }),
            chosen.stays ? label(chosen.stays, "meta", { key: "handoff-stays", wrap: true }) : null,
          ])
        : null,
    ],
  );

  const footer = row({ key: "handoff-footer", w: "full", align: "center", gap: 4, shrink: false }, [
    activeMove && !handoff.allowForceCancel
      ? button({
          key: "handoff-cancel-move",
          title: "Stop transfer",
          compact: true,
          danger: true,
          disabled: !ctx.connected || !!handoff.cancelKey,
          onPress: () => {
            handoff.error = null;
            handoff.cancelKey = invoke("threads.handoffCancel", { threadId: thread.threadId });
          },
        })
      : null,
    activeMove && handoff.allowForceCancel
      ? button({
          key: "handoff-force-cancel",
          title: "Keep thread here",
          compact: true,
          danger: true,
          disabled: !ctx.connected || !!handoff.cancelKey,
          onPress: () => {
            handoff.error = null;
            handoff.cancelKey = invoke("threads.handoffCancel", {
              threadId: thread.threadId,
              force: true,
            });
          },
        })
      : null,
    box({ key: "handoff-footer-spacer", grow: 1 }),
    button({
      key: "handoff-cancel",
      title: departed || activeMove ? "Close" : "Cancel",
      compact: true,
      onPress: close,
    }),
    departed || activeMove
      ? null
      : button({
          key: "handoff-move",
          title: "Move thread",
          compact: true,
          primary: true,
          disabled: !canMove,
          onPress: () => {
            handoff.error = null;
            handoff.moveKey = invoke("threads.handoff", {
              threadId: thread.threadId,
              machine: chosen.machine,
              ...(chosenTarget ? { project: chosenTarget.projectId } : {}),
            });
          },
        }),
  ]);

  return popover(
    {
      anchorKey: "popover-handoff",
      key: "page-handoff",
      anchor: "options-anchor",
      focusReturn: "thread-options",
      side: "bottom",
      align: "start",
      width: 320,
      label: "Continue on another machine",
      onDismiss: close,
    },
    [body, footer],
  );
}

function render(chrome, select, thread) {
  onSelect = select;
  activeThread = thread ?? null;
  if (!currentPage) return null;
  if (isView(currentPage)) return extensionViews.page(currentPage.slice(VIEW.length), chrome);
  if (pages.has(currentPage)) return pages.get(currentPage).render(chrome);
  if (currentPage === "inbox") return inboxController.render(chrome);
  if (currentPage === "bots") return renderBots(chrome);
  return null;
}

function dialog(chrome) {
  if (pages.has(currentDialog)) return pages.get(currentDialog).render(chrome);
  if (currentDialog === "palette") return paletteView.render(chrome);
  if (currentDialog === "update")
    return updates.dialog(chrome, { threads: [...ctx.threads.values()], close });
  if (currentDialog === "settings") return settingsView.render(chrome);
  if (currentDialog === "handoff") return renderHandoff(chrome, activeThread);
  return null;
}

function sync(snapshot, usageOpen) {
  ctx.projects = snapshot?.live?.projects ?? snapshot?.projectById ?? new Map();
  ctx.projectById = snapshot?.projectById ?? new Map();
  ctx.projectsReady = snapshot?.live?.projectsReady !== false;
  const reconnecting = !ctx.connected && snapshot?.live?.connected;
  ctx.currentProject = snapshot?.live?.currentProject;
  ctx.pinProject = snapshot?.live?.pinProject;
  ctx.rereadProjects = snapshot?.live?.rereadProjects;
  ctx.invokeThread = snapshot?.live?.invokeThread;
  ctx.connected = !!snapshot?.live?.connected;
  if (reconnecting) {
    if (usageOpen) readUsage();
    if (currentPage && !pages.has(currentPage)) {
      const previousDialog = currentDialog;
      open(currentPage);
      currentDialog = previousDialog;
    } else pages.get(currentPage)?.start();
    pages.get(currentDialog)?.start();
  }
  if (reconnecting && currentDialog === "settings" && settings.group === "spaces") {
    spaceManager.refresh();
    fetchSettings();
  } else if (reconnecting && currentDialog === "settings") {
    fetchSettings();
    if (settings.target?.remote) {
      const cached = ensureRemoteCached(settings.target, { needUi: true });
      settings.requested = settings.target;
      settings.remoteKey = cached?.listKey ?? null;
      settings.remoteUiKey = cached?.uiKey ?? null;
    }
  }
  ctx.addProject = snapshot?.live?.addProjectFromSettings;
  ctx.addProjectFromPalette = snapshot?.live?.addProjectFromPalette;
  ctx.openAddProject = snapshot?.live?.addProjectFromPage;
  ctx.projectsChanged = snapshot?.live?.projectsChanged;
  ctx.openPanel = snapshot?.live?.openPanel;
  ctx.hasPullRequest = Boolean(snapshot?.live?.hasPullRequest);
  ctx.hasLinkedItems = Boolean(snapshot?.live?.hasLinkedItems);
  ctx.renameThread = snapshot?.live?.renameThread;
  ctx.spaces = snapshot?.spaces ?? null;
  ctx.threads = snapshot?.threads ?? new Map();
  ctx.now = snapshot?.now ?? Date.now();
}

module.exports = {
  systemAppearance,
  projectAdded: (id) => currentDialog === "settings" && settingsView.projectAdded(id),
  projectAddError(message) {
    if (currentDialog !== "settings" || settings.group !== "projects") return false;
    settings.error = message;
    return true;
  },
  enabled,
  running,
  openExternal,
  setSoundPlayer(play) {
    ctx.playSound = play;
  },
  initialWorkspace,
  spaceManager,
  toasts: () =>
    [
      setupNotice?.(),
      ...updates.toasts(),
      ...inbox.undos.map(undoHide),
      botMemoryModal.toast(),
      homes.toast(),
    ].filter(Boolean),
  render,
  overlay: (chrome) =>
    externalLink() ??
    renderRoutineModal(chrome) ??
    botMemoryModal.render(reachesSelected(), chrome) ??
    newBotModal.render(
      chrome,
      ctx.connected,
      ctx.preferences["threads.modelPresets"],
      ctx.preferences["threads.hiddenModels"],
      ctx.preferences["threads.modelOrder"],
    ),
  receive(frame) {
    const result = receive(frame);
    if (!bots.arrived.length) return result;
    return { ...(typeof result === "object" && result), movedBots: bots.arrived.splice(0) };
  },
  disconnect,
  followBotDrafts: () => ctx.connected && botMoves.follow(),
  drain() {
    extensionViews.report();
    return outgoing.splice(0);
  },
  viewPages: () => extensionViews.list("page").map((view) => ({ ...view, page: VIEW + view.id })),
  viewPanels: () =>
    viewsKey || !ctx.views || !ctx.extensionStates ? null : extensionViews.list("panel"),
  drawViewPanel: extensionViews.panel,
  openInvitation,
  openProjectScripts: (projectId) => openSettingsSection("projects", projectId, "scripts"),
  beginViews: extensionViews.begin,
  settleViews: extensionViews.settle,
  select: activateThread,
  open,
  openSettings,
  generation: (id) => ctx.generations.get(id),
  toggle,
  togglePalette,
  newThread,
  showThread,
  sync,
  active,
  choosingProject: () => currentDialog === "palette" && paletteView.choosingProject(),
  dialog,
  session: () => ({
    lastBotStyle,
    page: currentPage,
    bot: currentPage === "bots" ? bots.selectedId : null,
    linkedBots: homes.session(),
    inbox: { source: inbox.source, views: inbox.views, listWidth: inbox.listWidth },
  }),
  restore(saved) {
    ctx.canStartSpaces = saved?.canStartSpaces === true;
    lastBotStyle = saved?.lastBotStyle === "soft-matte" ? "soft-matte" : "dither";
    homes.restore(saved?.linkedBots);
    const kept = saved?.inbox;
    if (typeof kept?.source === "string") inbox.source = kept.source;
    if (kept?.views && typeof kept.views === "object") inbox.views = kept.views;
    if (Number.isFinite(kept?.listWidth)) inbox.listWidth = kept.listWidth;
    if (inlinePages.has(saved?.page) || isView(saved?.page)) {
      if (saved.page === "bots" && typeof saved.bot === "string") bots.selectedId = saved.bot;
      currentPage = saved.page;
    }
  },
  /** What the window draws around its pages, for the next one to start with. */
  remember: () => ({
    inbox:
      currentPage === "inbox" && inbox.loaded
        ? Object.fromEntries(LISTED_INBOX.map((field) => [field, inbox[field]]))
        : null,
    automations: currentPage === "automations" ? pageOf("automations").remember() : null,
    botDetails: [...bots.details].filter(([id]) => id === selectedBot()?.id),
    settings: settings.local,
    extensions: [...extensionStates],
    theme: shownTheme,
    spaces: spaceManager.remember(),
    machines: ctx.machineIcons.remember(),
    bots: homes.remember(),
    inboxUnread: inbox.unread,
    workflowsWaiting: ctx.workflowsWaiting,
  }),
  recall(saved) {
    settings.local = [...saved.settings];
    for (const [id, state] of saved.extensions) extensionStates.set(id, state);
    shownTheme = saved.theme;
    spaceManager.recall(saved.spaces);
    ctx.machineIcons.recall(saved.machines);
    if (saved.bots) homes.recall(saved.bots);
    for (const [id, detail] of saved.botDetails) bots.details.set(id, detail);
    if (saved.inbox) Object.assign(inbox, saved.inbox);
    if (saved.automations) pageOf("automations").recall(saved.automations);
    inbox.unread = saved.inboxUnread;
    ctx.workflowsWaiting = saved.workflowsWaiting;
  },
  inline: () => !!currentPage,
  inboxUnread: () => inbox.unread,
  workflowsWaiting: () => ctx.workflowsWaiting,
  syncOffers: () => ctx.sync?.offers ?? [],
  syncChoices: () =>
    ctx.sync?.machines.length
      ? ctx.sync.choices.length + ctx.sync.held.filter(({ approval }) => approval).length
      : 0,
  readUsage,
  usageMenu,
  updates,
  chooseBot,
  newBot,
  botInspector,
  followBots,
  watchSettings,
  preferences: () => settings.local,
  localSetting,
  fetchMachine,
  machineIcons: ctx.machineIcons,
  botRoster: homes.list,
  reorderBots: homes.reorder,
  /** The link of the machine a bot, or its chat, is on. */
  botHome: (id) =>
    id ? homes.list().find((bot) => bot.id === id || bot.threadId === id)?.link : undefined,
  /** The bot whose chat that thread is. */
  botOfChat: (threadId) =>
    threadId ? homes.list().find((bot) => bot.threadId === threadId) : undefined,
  linksChanged: homes.linksChanged,
  botState,
  selectedBot,
  botActivity: homes.setActivity,
  botThread: homes.setThread,
  openPairChat(peerId) {
    const selected = selectedBot();
    if (selected) openPairChat(selected, peerId);
  },
  openRoutine: openRoutineById,
  refreshBotActivity: fetchBotActivity,
};
