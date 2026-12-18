const { modal, shortcuts } = require("@rune/ui");
const rpc = require("./rpc");
const {
  anchored,
  menuLayout,
  avatar,
  box,
  button,
  col,
  confirmDialog,
  slot,
  windowDrag,
  menu,
  feedback,
  icon,
  setExtensionIcons,
  iconButton,
  keymap,
  label,
  menuItem,
  radius,
  row,
  searchField,
  tile,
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
  threads: new Map(),
  machineKey: null,
  localMachine: null,
  space: null,
  spaceKey: null,
  get preferences() {
    return Object.fromEntries(settings.local.map(({ id, value }) => [id, value]));
  },
};

let providers = null;
let providersKey = null;

const search = {
  query: "",
  ranQuery: "",
  matches: [],
  pendingKey: null,
  error: null,
  revision: 0,
};

const palette = {
  query: "",
  revision: 0,
  available: new Set(),
  kernel: [],
  listKey: null,
  runKey: null,
  error: null,
};

const inbox = {
  filter: "active",
  items: [],
  unread: 0,
  counts: { active: 0, snoozed: 0, done: 0 },
  sources: [],
  selectedId: null,
  loaded: false,
  listKey: null,
  refreshKey: null,
  actionKey: null,
  startKey: null,
  startItem: null,
  follow: false,
  linkRetryKey: null,
  pendingLink: null,
  workspace: null,
  accessMode: null,
  error: null,
};

const bots = {
  items: [],
  selectedId: null,
  loaded: false,
  listKey: null,
  getKey: null,
  getBotId: null,
  activityKey: null,
  activityBotId: null,
  activityByBot: new Map(),
  pairChat: null,
  pairKey: null,
  details: new Map(),
  menu: false,
  confirmDelete: null,
  deleteKey: null,
  deleteBotId: null,
  error: null,
};

const settings = {
  local: [],
  localUi: { pages: [], sections: [] },
  links: [],
  target: null,
  remote: null,
  remoteUi: null,
  pendingRemoteUi: null,
  requested: null,
  listKey: null,
  uiKey: null,
  linksKey: null,
  remoteKey: null,
  remoteUiKey: null,
  writeKey: null,
  writeId: null,
  writeTarget: null,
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
const loaders = {
  setup: () => require("./setup"),
  machines: () => require("./machines"),
  extensions: () => require("./extensions"),
};
const spaceManager = require("./spaces")({ ctx, invoke, open });
let extensionWatch;
const assets = new Map();
let iconsKey, viewsKey;
let appearance = "dark",
  themeKey,
  appliedTheme;
function resolveTheme() {
  const selected = settings.local.find((entry) => entry.id === "themes.selected")?.value;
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
  if (appliedTheme === key) return;
  appliedTheme = key;
  themeKey = invoke("themes.resolve", { id, appearance: scheme });
}
function systemAppearance(value) {
  appearance = value;
  ctx.appearance = value;
  resolveTheme();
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

function extensionChanges(events) {
  const hadBots = enabled("bots");
  const hadMachines = enabled("machines");
  const hadShortcuts = enabled("shortcuts");
  for (const event of events) {
    if (event._tag === "Snapshot") {
      extensionStates.clear();
      assets.clear();
      for (const status of event.extensions) trackAvailability(status);
    } else if (event._tag === "Updated") trackAvailability(event.status);
    else if (event._tag === "Removed") {
      extensionStates.set(event.id, "removed");
      assets.delete(event.id);
    }
  }
  ctx.extensionStates = extensionStates;
  const selected = settings.local.find((e) => e.id === "themes.selected")?.value;
  if (
    events.some((event) => {
      const owner = event.status?.id ?? event.id;
      return owner && [selected?.light, selected?.dark].some((id) => id?.startsWith(owner + "."));
    })
  ) {
    appliedTheme = null;
    resolveTheme();
  }
  iconsKey = loadAssets("icons");
  viewsKey = loadAssets("views");
  if (hadMachines && !enabled("machines")) {
    ctx.localMachine = ctx.machineKey = settings.linksKey = null;
    settings.links = [];
    if (settings.target || settings.requested) selectMachine(null);
  }
  pages.get("extensions")?.updateStatuses(events);
  if (!enabled(currentDialog)) currentDialog = null;
  if (!enabled(currentPage)) {
    currentPage = null;
    inbox.follow = false;
  }
  if (!hadBots && enabled("bots")) fetchBots();
  followUpdates();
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
    title: "Setup",
    message: "Couldn’t mark setup as complete.",
    action: ctx.connected
      ? button({ key: "setup-retry", title: "Retry", compact: true, onPress: completeSetup })
      : null,
    dismiss: () => {
      setupNotice = null;
    },
  });
}

function subscribe(id, input) {
  const key = "pages:" + ++serial;
  outgoing.push({ id: key, method: "stream.subscribe", params: { id, input } });
  return key;
}

function unsubscribe(requestId) {
  if (!requestId) return;
  const key = "pages:" + ++serial;
  outgoing.push({ id: key, method: "@effect/rpc/Interrupt", params: { requestId } });
}

const updates = { key: null, state: null, quit: false };

function followUpdates() {
  const loaded = extensionStates.get("updater") === "active";
  if (loaded && !updates.key) updates.key = subscribe("updater.state", {});
  if (!loaded && updates.key) {
    unsubscribe(updates.key);
    updates.key = updates.state = null;
  }
}

function updatesFrame(frame) {
  if (frame.chunk && Array.isArray(frame.result)) {
    updates.state = frame.result.at(-1)?.item ?? updates.state;
  } else if (frame.done || frame.error) updates.key = null;
  return true;
}

function invoke(id, input) {
  const key = "pages:" + ++serial;
  outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
  return key;
}

function close(result) {
  if (currentDialog) {
    if (currentDialog === "setup" && result?.completed) completeSetup();
    currentDialog = null;
    return;
  }
  showThread();
}

function showThread() {
  currentDialog = null;
  setupCheck = null;
  inbox.follow = false;
  currentPage = null;
}

function activateThread(threadId) {
  if (!threadId) return;
  onSelect?.(threadId);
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
  if (!ctx.connected || providers || providersKey) return;
  providersKey = invoke("threads.providers", {});
}

function waitsOnYou(thread) {
  return !!thread && ["approval", "input", "request"].includes(thread.needsYou);
}

function runSearch(text) {
  search.query = text;
  search.error = null;
  const trimmed = text.trim();
  if (trimmed.length < 2) {
    search.pendingKey = null;
    search.ranQuery = "";
    search.matches = [];
    return;
  }
  if (!ctx.connected) return;
  search.pendingKey = invoke("threads.search", { query: trimmed, limit: 20 });
}

function fetchInbox() {
  if (!ctx.connected) return;
  inbox.error = null;
  const input = { limit: 50 };
  if (inbox.filter === "done") input.done = true;
  if (inbox.filter === "snoozed") input.snoozed = true;
  inbox.listKey = invoke("inbox.list", input);
}

function fetchBots() {
  if (bots.listKey) return;
  bots.error = null;
  bots.listKey = invoke("bots.list", {});
}

function fetchBotActivity(botId) {
  if (!ctx.connected || !botId) return;
  bots.activityBotId = botId;
  bots.activityKey = invoke("bots.activity", { bot: botId, limit: 30 });
}

function fetchBotDetail(botId) {
  if (!ctx.connected || !botId) return;
  bots.menu = false;
  bots.getBotId = botId;
  bots.getKey = invoke("bots.get", { bot: botId });
  fetchBotActivity(botId);
  fetchMachine();
}

function openPairChat(botAId, botBId) {
  if (!botAId || !botBId) return;
  const botA = bots.items.find((b) => b.id === botAId) ?? {
    id: botAId,
    name: botAId,
    avatar: { color: "green" },
  };
  const botB = bots.items.find((b) => b.id === botBId) ?? {
    id: botBId,
    name: botBId,
    avatar: { color: "blue" },
  };
  bots.pairChat = {
    botA: { id: botA.id, name: botA.name, avatar: botA.avatar ?? { color: "green" } },
    botB: { id: botB.id, name: botB.name, avatar: botB.avatar ?? { color: "blue" } },
    messages: [],
    loading: true,
    error: null,
  };
  if (ctx.connected) {
    bots.pairKey = invoke("bots.pairMessages", { botA: botAId, botB: botBId, limit: 100 });
  }
}

function closePairChat() {
  bots.pairChat = null;
  bots.pairKey = null;
}

function openRoutineById(automationId) {
  const selected = selectedBot();
  if (!selected || !automationId) return;
  const found = botInspectorView.findRoutine(automationId);
  if (found) {
    bots.menu = false;
    bots.confirmDelete = null;
    botRoutineModal.showEdit(selected, found, "settings");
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

function fetchSettings() {
  if (!ctx.connected) return;
  settings.error = null;
  if (!settings.subscribed) {
    settings.listKey = invoke("settings.list", {});
    settings.uiKey = invoke("settings.ui", {});
  }
  fetchMachine();
  if (settings.group !== "spaces" && !ctx.space && !ctx.spaceKey)
    ctx.spaceKey = invoke("spaces.current", {});
  if (enabled("machines")) settings.linksKey = invoke("machines.links", {});
}

function invokeSetting(command, input, target = settings.target) {
  return target?.remote
    ? invoke("machines.call", { machine: target.machine, command, input })
    : invoke(command, input);
}

function showSettings(target, items = null, ui = null) {
  if (target?.remote) settings.initialProjectId = null;
  settings.target = target;
  settings.remote = items;
  settings.remoteUi = target?.remote ? (ui ?? { pages: [], sections: [] }) : null;
  settingsView.onTargetChange();
}

function selectMachine(target) {
  if (settings.writeKey || settings.editingId || target?.disabled) return;
  settings.error = null;
  settings.pendingRemoteUi = null;
  settings.requested = target?.remote ? target : null;
  settings.remoteKey = settings.requested ? invokeSetting("settings.list", {}, target) : null;
  settings.remoteUiKey = settings.requested ? invokeSetting("settings.ui", {}, target) : null;
  if (!settings.requested) showSettings(target);
}

function settingResult(frame, target = settings.target) {
  if (!target?.remote) return frame.result;
  if (frame.result?.machine === target.machine) return frame.result.output;
  return undefined;
}

function visibleSettings(items) {
  return Array.isArray(items) ? items.filter((entry) => !entry.secrets?.length) : [];
}

function fetchHandoff(threadId) {
  if (!ctx.connected || !threadId) return;
  handoff.error = null;
  handoff.optionsKey = invoke("threads.handoffOptions", { threadId });
}

function open(page, initialProjectId) {
  if (!enabled(page)) return;
  setupCheck = null;
  if (["inbox", "bots", "extensions", "machines"].includes(page)) {
    currentDialog = null;
    currentPage = page;
  } else currentDialog = page;
  if (page === "spaces" || page === "new-space") {
    currentDialog = "settings";
    settings.group = "spaces";
    settings.filter = "";
    settings.editingId = null;
    selectMachine(null);
    spaceManager.start(page === "new-space");
    fetchSettings();
    return;
  }
  if (loaders[page]) {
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
          close: (result) => {
            if (active() === page) close(result);
          },
        }),
      );
    pages.get(page).start();
    return;
  }
  if (page === "search") {
    runSearch("");
    search.revision++;
    return;
  }
  if (page === "inbox") {
    fetchInbox();
    if (!pickModel(null)) ensureProviders();
    return;
  }
  if (page === "settings" || page === "providers") {
    currentDialog = "settings";
    settings.editingId = null;
    settings.initialProjectId = initialProjectId;
    settings.group = initialProjectId ? "projects" : page === "providers" ? page : "general";
    settingsView.onOpen();
    selectMachine(initialProjectId ? ctx.localMachine : null);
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
  setupCheck = null;
  currentDialog = "palette";
  palette.available = new Set(available);
  palette.query = "";
  palette.error = null;
  palette.revision++;
  if (!ctx.connected || palette.listKey) return;
  palette.listKey = "pages:" + ++serial;
  outgoing.push({ id: palette.listKey, method: "command.list", params: { schemas: "input" } });
}

function paletteItems() {
  const needle = palette.query.trim().toLowerCase();
  const actions = keymap
    .snapshot()
    .commands.filter(({ id }) => palette.available.has(id) && id !== "commandPalette.toggle")
    .map(({ id, title }) => ({ id, title, run: () => keymap.run(id) }));
  const commands = palette.kernel.map(({ id, title }) => ({
    id,
    title,
    run() {
      palette.error = null;
      palette.runKey = invoke(id, {});
    },
  }));
  return [...actions, ...commands].filter(
    ({ id, title }) => title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle),
  );
}

function runPaletteItem(item) {
  if (!item || palette.runKey) return;
  item.run();
  if (!palette.runKey) close();
}

function receive(frame) {
  if (!frame?.id?.startsWith("pages:")) return false;

  if (frame.id === themeKey) {
    themeKey = null;
    if (!frame.result?.colors) {
      appliedTheme = null;
      return true;
    }
    const selected = settings.local.find((entry) => entry.id === "themes.selected")?.value;
    return {
      palette: frame.result.colors,
      typography: {
        sans: selected?.sans ?? frame.result.fonts?.sans ?? "Geist",
        mono: selected?.mono ?? frame.result.fonts?.mono ?? "Geist Mono",
        sansSize: selected?.sansSize ?? 14,
        monoSize: selected?.monoSize ?? 13,
      },
    };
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
  if (updates.key && frame.id === updates.key) return updatesFrame(frame);
  if (frame.id === palette.listKey) {
    palette.listKey = null;
    if (!frame.error)
      palette.kernel = frame.result
        .filter(
          (entry) =>
            entry.expose.includes("palette") &&
            entry.access !== "read" &&
            !entry.input?.required?.length,
        )
        .toSorted((left, right) => left.title.localeCompare(right.title));
    return true;
  }
  if (frame.id === palette.runKey) {
    palette.runKey = null;
    if (frame.error) palette.error = rpc.reason(frame.error, "Couldn’t run the command.");
    else if (currentDialog === "palette") close();
    return true;
  }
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
  for (const page of pages.values()) if (page.receive(frame)) return true;
  if (frame.id === providersKey) {
    providersKey = null;
    if (!frame.error && Array.isArray(frame.result)) providers = frame.result;
    return true;
  }

  if (frame.id === search.pendingKey) {
    search.pendingKey = null;
    if (frame.error) {
      search.error = rpc.reason(frame.error, "Unable to search threads.");
    } else {
      search.error = null;
      search.ranQuery = search.query.trim();
      search.matches = frame.result?.matches ?? [];
    }
    return true;
  }

  if (frame.id === inbox.listKey) {
    inbox.listKey = null;
    if (frame.error) {
      inbox.error = rpc.reason(frame.error, "Unable to load inbox.");
    } else {
      inbox.error = null;
      inbox.loaded = true;
      inbox.items = frame.result?.items ?? [];
      if (typeof frame.result?.unread === "number") inbox.unread = frame.result.unread;
      if (frame.result?.counts) {
        inbox.counts = {
          active: frame.result.counts.active ?? 0,
          snoozed: frame.result.counts.snoozed ?? 0,
          done: frame.result.counts.done ?? 0,
        };
      } else {
        inbox.counts = {
          ...inbox.counts,
          [inbox.filter]: inbox.items.length,
        };
      }
      inbox.sources = frame.result?.sources ?? [];
      if (!inbox.items.some((entry) => entry.id === inbox.selectedId)) {
        inbox.selectedId = inbox.items[0]?.id ?? null;
      }
    }
    return true;
  }

  if (frame.id === inbox.refreshKey) {
    inbox.refreshKey = null;
    if (frame.error) {
      inbox.error = rpc.reason(frame.error, "Unable to refresh inbox.");
    } else {
      inbox.error = null;
      if (Array.isArray(frame.result?.sources)) inbox.sources = frame.result.sources;
      fetchInbox();
    }
    return true;
  }

  if (frame.id === inbox.actionKey) {
    inbox.actionKey = null;
    if (frame.error) {
      inbox.error = rpc.interrupted(frame.error)
        ? lostInbox
        : rpc.reason(frame.error, "Unable to update inbox item.");
    } else {
      inbox.error = null;
      const updated = new Map((frame.result?.items ?? []).map((entry) => [entry.id, entry]));
      const next = [];
      for (const entry of inbox.items) {
        const replaced = updated.get(entry.id) ?? entry;
        const hiddenByFilter =
          (inbox.filter === "active" && (replaced.doneAt || replaced.snoozedUntil)) ||
          (inbox.filter === "done" && !replaced.doneAt) ||
          (inbox.filter === "snoozed" && !replaced.snoozedUntil);
        if (!hiddenByFilter) next.push(replaced);
      }
      inbox.items = next;
      if (!inbox.items.some((entry) => entry.id === inbox.selectedId)) {
        inbox.selectedId = inbox.items[0]?.id ?? null;
      }
      if (inbox.filter === "active") {
        inbox.unread = inbox.items.filter((entry) => !entry.seenAt && !entry.doneAt).length;
      }
    }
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

  if (frame.id === bots.listKey) {
    bots.listKey = null;
    if (frame.error) {
      bots.error = rpc.reason(frame.error, "Unable to load bots.");
    } else {
      bots.error = null;
      bots.loaded = true;
      bots.items = frame.result?.bots ?? [];
      if (!bots.items.some((entry) => entry.id === bots.selectedId)) {
        bots.selectedId = bots.items[0]?.id ?? null;
      }
      if (currentPage === "bots" && bots.selectedId) fetchBotDetail(bots.selectedId);
    }
    return true;
  }

  if (frame.id === ctx.spaceKey) {
    ctx.spaceKey = null;
    ctx.space = frame.result?.space ?? null;
    return true;
  }
  if (frame.id === ctx.machineKey) {
    ctx.machineKey = null;
    ctx.localMachine = frame.result ?? null;
    if (
      ctx.localMachine &&
      currentDialog === "settings" &&
      settings.initialProjectId &&
      !settings.target &&
      !settings.requested
    )
      settings.target = ctx.localMachine;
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
      const bot = frame.result.bot;
      bots.details.set(bot.id, {
        bot,
        index: frame.result.index ?? "",
        notes: frame.result.notes ?? [],
      });
      bots.items = bots.items.map((entry) => (entry.id === bot.id ? bot : entry));
      botMemoryModal.syncBot(bot, frame.result.notes ?? []);
      if (bot.routines?.length && enabled("automations")) {
        botInspectorView.fetchRoutines(bot.id, bot.routines);
      }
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
      removeBotLocal(botId);
    }
    return true;
  }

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
        settings.local = visibleSettings(
          settings.local.map((entry) => (entry.id === item.setting.id ? item.setting : entry)),
        );
      }
    }
    resolveTheme();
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
    return true;
  }
  if (frame.id === settings.remoteKey) {
    settings.remoteKey = null;
    const target = settings.requested;
    const ui = settings.pendingRemoteUi;
    settings.requested = null;
    settings.pendingRemoteUi = null;
    const result = settingResult(frame, target);
    if (!Array.isArray(result))
      settings.error = rpc.reason(frame.error, "Unable to read settings on this machine.");
    else showSettings(target, visibleSettings(result), ui);
    return true;
  }
  if (frame.id === settings.remoteUiKey) {
    settings.remoteUiKey = null;
    const target = settings.requested ?? settings.target;
    const result = settingResult(frame, target);
    if (result && (Array.isArray(result.pages) || Array.isArray(result.sections))) {
      const ui = {
        pages: Array.isArray(result.pages) ? result.pages : [],
        sections: Array.isArray(result.sections) ? result.sections : [],
      };
      if (settings.requested && settings.requested.machine === target?.machine) {
        settings.pendingRemoteUi = ui;
      } else if (settings.target?.remote && settings.target.machine === target?.machine) {
        settings.remoteUi = ui;
      }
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
      resolveTheme();
    }
    return true;
  }

  if (settingsView.receive(frame)) return true;
  if (newBotModal.receive(frame)) return true;
  if (botInspectorView.receive(frame)) return true;
  if (botRoutineModal.receive(frame)) return true;
  if (botMemoryModal.receive(frame)) return true;

  if (frame.id === settings.writeKey) {
    const id = settings.writeId;
    const target = settings.writeTarget;
    const result = settingResult(frame, target);
    settings.writeTarget = null;
    settings.writeKey = null;
    settings.writeId = null;
    if (frame.error || result?.id !== id) {
      settings.error = rpc.interrupted(frame.error)
        ? lostSetting
        : rpc.reason(frame.error, "Unable to update setting.");
    } else {
      settings.error = null;
      const scope = target?.remote ? "remote" : "local";
      settings[scope] = settings[scope].map((entry) => (entry.id === id ? result : entry));
      if (id === "machines.name" && !settings.target?.remote) {
        if (settings.target) settings.target = { ...settings.target, name: result.value };
        ctx.localMachine = null;
        fetchMachine();
      }
      if (scope === "local" && id === "themes.selected") resolveTheme();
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
  ctx.views = [];
  themeKey = appliedTheme = iconsKey = viewsKey = null;
  extensionWatch = null;
  ctx.extensionStates = null;
  updates.key = updates.state = null;
  setupCheck = null;
  if (setupSave) setupFailure();
  setupSave = null;
  spaceManager.disconnect();
  for (const page of pages.values()) page.disconnect();
  ctx.connected = false;
  outgoing.length = 0;
  providersKey = null;

  search.pendingKey = null;
  palette.listKey = null;
  if (palette.runKey) palette.error = "Connection lost. Check before running the command again.";
  palette.runKey = null;

  inbox.listKey = null;
  inbox.refreshKey = null;
  if (inbox.actionKey || inbox.startKey || inbox.linkRetryKey) {
    inbox.actionKey = null;
    inbox.startKey = null;
    inbox.startItem = null;
    inbox.linkRetryKey = null;
    inbox.error = lostInbox;
  }

  ctx.machineKey = null;
  ctx.localMachine = null;
  ctx.spaceKey = null;
  ctx.space = null;
  bots.listKey = null;
  bots.getKey = null;
  bots.getBotId = null;
  bots.activityKey = null;
  bots.activityBotId = null;
  bots.pairKey = null;
  newBotModal.disconnect();
  botInspectorView.disconnect();
  botRoutineModal.disconnect();
  botMemoryModal.disconnect();
  if (bots.deleteKey) {
    bots.deleteKey = null;
    bots.deleteBotId = null;
    bots.error = lostBot;
  }

  settings.stream = null;
  settings.subscribed = false;
  settings.listKey = null;
  settings.uiKey = null;
  settings.linksKey = null;
  settings.remoteKey = null;
  settings.remoteUiKey = null;
  settings.pendingRemoteUi = null;
  settings.requested = null;
  settingsView.disconnect();
  if (settings.writeKey) {
    settings.writeKey = null;
    settings.writeId = null;
    settings.writeTarget = null;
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

function modalFrame(
  chrome,
  { pageKey, title, symbol, width, height, headerActions = [], body, footer },
) {
  const focusReturn =
    pageKey === "page-search"
      ? "search"
      : pageKey === "page-inbox"
        ? "Inbox"
        : pageKey === "page-bots"
          ? "Bots"
          : "spaces";
  return modal({ focusReturn, onDismiss: close }, [
    box(
      {
        key: pageKey,
        role: "dialog",
        label: title,
        w: Math.min(width, chrome.width - 48),
        h: Math.min(height, chrome.height - 48),
        fill: "surface-floating",
        radius: radius.panel,
        shadow: "overlay",
      },
      [
        col({ w: "full", h: "full", radius: radius.panel, clip: true }, [
          row(
            {
              key: pageKey + "-header",
              w: "full",
              h: 56,
              px: 20,
              gap: 10,
              align: "center",
              shrink: false,
            },
            [
              symbol ? icon(symbol, "icon-base", 16) : null,
              label(title, "card", { grow: 1, truncate: true, minW: 0 }),
              ...headerActions,
              iconButton({
                key: "workspace-page-close",
                title: "Close",
                symbol: "close",
                onPress: close,
              }),
            ],
          ),
          box({
            key: pageKey + "-header-rule",
            w: "full",
            h: 1,
            shrink: false,
            fill: "border-weak",
          }),
          body,
          footer
            ? box({
                key: pageKey + "-footer-rule",
                w: "full",
                h: 1,
                shrink: false,
                fill: "border-weak",
              })
            : null,
          footer ?? null,
        ]),
      ],
    ),
  ]);
}

function filterField(field, clear) {
  return row({ w: "full", h: 28, shrink: false }, [searchField(field, clear)]);
}

function renderSearch(chrome) {
  const trimmed = search.query.trim();
  const body = col({ key: "search-body", w: "full", grow: 1, minH: 0, pad: 16, gap: 12 }, [
    filterField(
      {
        id: "search-query",
        focusRequest: search.revision,
        placeholder: "Search threads",
        autoFocus: true,
        value: search.query,
        valueVersion: search.revision,
        keepText: true,
        onChange: ({ text }) => runSearch(text),
        onSubmit: () => {
          const first = search.matches[0];
          if (first && search.ranQuery === trimmed) activateThread(first.threadId);
        },
        onEscape: close,
      },
      search.query
        ? () => {
            runSearch("");
            search.revision++;
          }
        : null,
    ),
    search.error
      ? feedback("search-error", search.error, {
          action: button({
            key: "search-retry",
            title: "Retry",
            compact: true,
            disabled: !ctx.connected || !!search.pendingKey,
            onPress: () => runSearch(search.query),
          }),
          dismiss: () => {
            search.error = null;
          },
        })
      : null,
    col({ key: "search-results", w: "full", grow: 1, minH: 0, scrollY: true, gap: 2 }, [
      trimmed.length === 0
        ? label("Search by title, branch, project or message.", "meta", {
            key: "search-hint-empty",
            px: 6,
            py: 8,
          })
        : trimmed.length === 1
          ? label("Type at least two characters to search threads.", "meta", {
              key: "search-hint-short",
              px: 6,
              py: 8,
            })
          : search.matches.length > 0
            ? search.matches.map((match, index) => {
                const project = ctx.projects.get(match.projectId);
                const detail =
                  match.matchedIn === "title"
                    ? (project?.title ?? match.projectId)
                    : match.excerpt || (project?.title ?? match.projectId);
                return menuItem({
                  key: "search-result-" + index,
                  leading: project ? tile(project, 18) : tile({ title: match.projectId }, 18),
                  title: match.title,
                  detail,
                  trailing:
                    match.matchedIn && match.matchedIn !== "title"
                      ? [label(match.matchedIn, "meta")]
                      : [],
                  onPress:
                    search.ranQuery === trimmed ? () => activateThread(match.threadId) : undefined,
                });
              })
            : search.ranQuery === trimmed && !search.pendingKey
              ? label("No matching threads.", "meta", { key: "search-empty", px: 6, py: 8 })
              : null,
    ]),
  ]);
  return modalFrame(chrome, {
    pageKey: "page-search",
    title: "Search threads",
    symbol: "search",
    width: 600,
    height: 460,
    body: shortcuts(
      {
        key: "search-keys",
        commands: ["projectSearch.toggle"],
        onPress: close,
        w: "full",
        grow: 1,
        minH: 0,
      },
      [body],
    ),
  });
}

function renderPalette(chrome) {
  const items = paletteItems();
  return modal({ focusReturn: "search", onDismiss: close }, [
    box(
      {
        key: "page-palette",
        role: "dialog",
        label: "Commands",
        w: Math.min(600, chrome.width - 48),
        fill: "surface-floating",
        radius: radius.panel,
        shadow: "overlay",
      },
      [
        shortcuts(
          { key: "palette-keys", commands: ["commandPalette.toggle"], onPress: close, w: "full" },
          [
            col({ w: "full", radius: radius.panel, clip: true }, [
              row(
                { key: "palette-header", w: "full", h: 48, px: 16, align: "center", shrink: false },
                [
                  searchField(
                    {
                      id: "palette-query",
                      focusRequest: palette.revision,
                      placeholder: "Search commands",
                      autoFocus: true,
                      value: palette.query,
                      valueVersion: palette.revision,
                      keepText: true,
                      onChange: ({ text }) => {
                        palette.query = text;
                      },
                      onSubmit: () => runPaletteItem(items[0]),
                      onEscape: close,
                    },
                    palette.query
                      ? () => {
                          palette.query = "";
                          palette.revision++;
                        }
                      : null,
                    true,
                  ),
                ],
              ),
              box({
                key: "palette-header-rule",
                w: "full",
                h: 1,
                shrink: false,
                fill: "border-weak",
              }),
              palette.error
                ? box({ w: "full", px: 16, pt: 8, shrink: false }, [
                    feedback("palette-error", palette.error, {
                      dismiss: () => {
                        palette.error = null;
                      },
                    }),
                  ])
                : null,
              col(
                {
                  key: "palette-results",
                  w: "full",
                  maxH: Math.min(460, chrome.height - 48) - 49,
                  pad: 8,
                  gap: 2,
                  scrollY: true,
                },
                [
                  items.length
                    ? items.map((item) =>
                        menuItem({
                          key: "palette-" + item.id,
                          title: item.title,
                          trailing: keymap.label(item.id)
                            ? [label(keymap.label(item.id), "reference")]
                            : [],
                          disabled: !!palette.runKey,
                          onPress: () => runPaletteItem(item),
                        }),
                      )
                    : label("No matching commands.", "meta", {
                        key: "palette-empty",
                        px: 6,
                        py: 8,
                      }),
                ],
              ),
            ]),
          ],
        ),
      ],
    ),
  ]);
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

const renderInbox = require("./inbox")({
  inbox,
  ctx,
  invoke,
  fetchInbox,
  pickModel,
  defaultWorkspace,
  defaultAccessMode,
  accessOptions,
  reasonLabels,
  activateThread,
  openSettings: (group) => {
    open("settings");
    if (group) settings.group = group;
  },
  close,
});

function removeBotLocal(botId) {
  bots.items = bots.items.filter((entry) => entry.id !== botId);
  bots.details.delete(botId);
  if (bots.selectedId === botId) {
    bots.selectedId = bots.items[0]?.id ?? null;
    if (currentPage === "bots" && bots.selectedId) fetchBotDetail(bots.selectedId);
  }
}

function updateBotLocal(bot) {
  bots.items = bots.items.map((entry) => (entry.id === bot.id ? bot : entry));
  const detail = bots.details.get(bot.id);
  if (detail) bots.details.set(bot.id, { ...detail, bot });
}

const newBotModal = require("./new-bot")({
  invoke,
  onCreated(bot) {
    bots.error = null;
    bots.items = [...bots.items, bot];
    chooseBot(bot.id);
  },
});

const botRoutineModal = require("./bot-routine-modal")({
  invoke,
  onSaved(botId) {
    if (botId) fetchBotDetail(botId);
  },
  onDeleted(botId) {
    if (botId) fetchBotDetail(botId);
  },
  onOpenThread(threadId) {
    if (threadId) activateThread(threadId);
  },
});

const botMemoryModal = require("./bot-memory-modal")({
  invoke,
  onRefreshBot: fetchBotDetail,
});

const botInspectorView = require("./bot-inspector")({
  invoke,
  onBotUpdated: updateBotLocal,
  onRefreshBot: fetchBotDetail,
  onAddRoutine(bot) {
    bots.menu = false;
    bots.confirmDelete = null;
    botRoutineModal.showCreate(bot);
  },
  onEditRoutine(bot, automation, initialTab) {
    bots.menu = false;
    bots.confirmDelete = null;
    botRoutineModal.showEdit(bot, automation, initialTab);
  },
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
  bots.pairChat = null;
  bots.pairKey = null;
  bots.confirmDelete = null;
  bots.error = null;
  fetchBotDetail(id);
}

function newBot() {
  bots.confirmDelete = null;
  bots.menu = false;
  newBotModal.show(ctx.preferences["bots.defaultModel"] ?? pickModel(null), providers);
}

function selectedBot() {
  return currentPage === "bots" ? bots.items.find((b) => b.id === bots.selectedId) : null;
}

function botInspector() {
  const selected = selectedBot();
  if (!selected) return null;
  const current = ctx.threads.get(selected.threadId);
  return botInspectorView.render({
    bot: selected,
    detail: bots.details.get(selected.id),
    machine: ctx.localMachine,
    working: !!current?.working,
    connected: ctx.connected,
    automationsEnabled: enabled("automations"),
  });
}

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

function buildMentionTargets(selected) {
  if (!selected) return null;
  const botThreadIds = new Set(bots.items.map((b) => b.threadId).filter(Boolean));
  const otherBots = bots.items
    .filter((b) => b.id !== selected.id)
    .map((b) => ({
      id: b.id,
      name: b.name,
      color: b.avatar?.color ?? "blue",
    }));
  const routines = botInspectorView.routinesFor(selected.id);
  const threads = [];
  for (const t of ctx.threads.values()) {
    if (!t?.threadId || botThreadIds.has(t.threadId)) continue;
    const project = t.projectId ? ctx.projects.get(t.projectId) : null;
    threads.push({
      threadId: t.threadId,
      title: t.title || "Untitled thread",
      projectName: project?.title || "",
      updatedAt: t.updatedAt ?? 0,
    });
  }
  threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return {
    bots: otherBots,
    routines,
    threads: threads.slice(0, 25),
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
        avatar(msg.fromBotName, senderColor, 24),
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
                            activateThread(m.threadId);
                          },
                        },
                        [
                          icon("comment", "text-interactive", 13),
                          label(m.title || m.threadId, "control", {
                            color: "text-interactive",
                            weight: 500,
                          }),
                        ],
                      ),
                    ),
                  )
                : null,
              label(msg.text, "body", { color: "text-strong", wrap: true }),
            ],
          ),
        ]),
      ]),
    );
  }

  return col({ key: "page-bots-pair", grow: 1, minH: 0, w: "full", exit: "none" }, [
    windowDrag([
      row(
        {
          key: "pair-header",
          w: "full",
          h: 52,
          shrink: false,
          align: "center",
          justify: "center",
          pl: chrome.headerInset,
          pr: 16,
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
              avatar(botA.name, botA.avatar?.color ?? "green", 18),
              label(botA.name, "control", { color: "text-strong", weight: 500 }),
              label("⇄", "meta", { color: "text-weaker" }),
              avatar(botB.name, botB.avatar?.color ?? "blue", 18),
              label(botB.name, "control", { color: "text-strong", weight: 500 }),
            ],
          ),
        ],
      ),
    ]),
    box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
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
            : row({ w: "full", justify: "center", py: 24 }, [
                label("No messages between these bots yet.", "meta", { color: "text-weaker" }),
              ]),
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
    bots.confirmDelete = null;
  };
  const current = ctx.threads.get(selected?.threadId);
  return col({ key: "page-bots", grow: 1, minH: 0, w: "full", exit: "none" }, [
    windowDrag([
      row(
        {
          key: "page-header",
          w: "full",
          h: 48,
          shrink: false,
          align: "center",
          gap: 10,
          pl: chrome.headerInset,
          pr: 12,
        },
        [
          selected ? avatar(selected.name, selected.avatar?.color ?? "blue", 20) : null,
          label(selected?.name ?? "Bots", "card", { truncate: true, minW: 0 }),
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
                  onDismiss: () => {
                    bots.menu = false;
                  },
                  focusReturn: "bot-options",
                },
                [
                  menu({ key: "bot-options-menu", width: 220, label: "Bot options" }, [
                    selected.threadId
                      ? menuItem({
                          key: "bot-open-thread",
                          title: "Open thread",
                          symbol: "open-file",
                          onPress: () => {
                            dismissMenu();
                            activateThread(selected.threadId);
                          },
                        })
                      : null,
                    menuItem({
                      key: "bot-delete",
                      title: "Delete bot",
                      symbol: "delete",
                      danger: true,
                      disabled: !ctx.connected || !!bots.deleteKey,
                      onPress: () => {
                        bots.menu = false;
                        bots.confirmDelete = selected.id;
                      },
                    }),
                  ]),
                ],
              )
            : null,
          selected && bots.confirmDelete === selected.id
            ? confirmDialog({
                key: "bot-delete-dialog",
                title: "Delete “" + selected.name + "”?",
                message:
                  "This permanently deletes the bot, its chat history, routines, and memory notes.",
                cancelKey: "bot-delete-cancel",
                confirmKey: "bot-delete-confirm",
                confirmTitle: "Delete",
                confirmSymbol: "delete",
                disabled: !ctx.connected || !!bots.deleteKey,
                focusReturn: "bot-options",
                onCancel: dismissMenu,
                onConfirm: () => {
                  bots.deleteBotId = selected.id;
                  bots.deleteKey = invoke("bots.remove", { bot: selected.id });
                  dismissMenu();
                },
              })
            : null,
        ],
      ),
    ]),
    box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
    bots.error
      ? feedback("bot-error", bots.error, {
          dismiss: () => {
            bots.error = null;
          },
        })
      : null,
    selected
      ? slot({
          name: "thread.content",
          id: "bot-" + selected.id,
          input: {
            bot: {
              id: selected.id,
              name: selected.name,
              instructions: selected.instructions,
              modelSelection: selected.modelSelection,
              index: bots.details.get(selected.id)?.index,
            },
            thread: selected.threadId
              ? { threadId: selected.threadId, modelSelection: selected.modelSelection }
              : null,
            mentionTargets: buildMentionTargets(selected),
            activities: bots.activityByBot.get(selected.id) ?? [],
            hiddenModels: settings.local["threads.hiddenModels"],
            connected: ctx.connected,
          },
        })
      : row({ w: "full", grow: 1, center: true }, [
          bots.loaded
            ? button({ key: "create-bot", title: "New bot", compact: true, onPress: newBot })
            : null,
        ]),
  ]);
}

const settingsView = require("./settings")({
  spaceManager,
  open,
  settings,
  ctx,
  invoke: invokeSetting,
  kernelStatus() {
    const id = "pages:" + ++serial;
    outgoing.push({ id, method: "kernel.status" });
    return id;
  },
  subscribe,
  unsubscribe,
  updates: () => updates.state,
  quit: () => {
    updates.quit = true;
  },
  unwrap: (frame) => settingResult(frame),
  selectMachine,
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
      col({ w: "full", px: menuLayout.rowPad, pt: 6 }, [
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
            symbol: "machines",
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
    activeMove
      ? button({
          key: "handoff-cancel-move",
          title: "Cancel move",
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
          title: "Force keep here",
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
      title: departed ? "Close" : "Cancel",
      compact: true,
      onPress: close,
    }),
    departed
      ? null
      : button({
          key: "handoff-move",
          title: chosen ? "Move to " + (chosen.label || chosen.machine) : "Move thread",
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

  return anchored(
    {
      key: "popover-handoff",
      anchor: "options-anchor",
      focusReturn: "thread-options",
      side: "bottom",
      align: "start",
      gap: 6,
      onDismiss: close,
    },
    [
      col(
        {
          key: "page-handoff",
          role: "dialog",
          label: "Continue on another machine",
          w: 320,
          pad: menuLayout.pad,
          gap: 8,
          fill: "surface-floating",
          radius: radius.panel,
          shadow: "overlay",
        },
        [body, footer],
      ),
    ],
  );
}

function render(chrome, select, thread) {
  onSelect = select;
  activeThread = thread ?? null;
  if (!currentPage) return null;
  if (pages.has(currentPage)) return pages.get(currentPage).render(chrome);
  if (currentPage === "inbox") return renderInbox(chrome);
  if (currentPage === "bots") return renderBots(chrome);
  return null;
}

function dialog(chrome) {
  if (pages.has(currentDialog)) return pages.get(currentDialog).render(chrome);
  if (currentDialog === "search") return renderSearch(chrome);
  if (currentDialog === "palette") return renderPalette(chrome);
  if (currentDialog === "settings") return settingsView.render(chrome);
  if (currentDialog === "handoff") return renderHandoff(chrome, activeThread);
  return null;
}

function sync(snapshot) {
  const reconnecting = !ctx.connected && snapshot?.live?.connected;
  ctx.connected = !!snapshot?.live?.connected;
  if (reconnecting) {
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
      settings.requested = settings.target;
      settings.remoteKey = invokeSetting("settings.list", {});
      settings.remoteUiKey = invokeSetting("settings.ui", {});
    }
  }
  ctx.addProject = snapshot?.live?.addProjectFromSettings;
  ctx.projectsChanged = snapshot?.live?.projectsChanged;
  ctx.projects = snapshot?.live?.projects ?? snapshot?.projectById ?? new Map();
  ctx.threads = snapshot?.threads ?? new Map();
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
  initialWorkspace,
  spaceManager,
  setupNotice: () => setupNotice?.(),
  render,
  overlay: (chrome) =>
    botRoutineModal.render(ctx.connected) ??
    botMemoryModal.render(ctx.connected) ??
    newBotModal.render(chrome, ctx.connected),
  receive,
  disconnect,
  drain: () => outgoing.splice(0),
  select: activateThread,
  open,
  toggle,
  togglePalette,
  showThread,
  sync,
  active,
  dialog,
  session: () => ({ page: currentPage, bot: currentPage === "bots" ? bots.selectedId : null }),
  restore(saved) {
    ctx.persistent = true;
    if (["inbox", "bots", "extensions", "machines"].includes(saved?.page)) {
      if (saved.page === "bots" && typeof saved.bot === "string") bots.selectedId = saved.bot;
      currentPage = saved.page;
    }
  },
  inline: () => !!currentPage,
  inboxUnread: () => inbox.unread,
  updateReady: () => updates.state?.phase === "ready",
  openUpdates() {
    open("settings");
    settings.group = "about";
  },
  takeQuit() {
    const quit = updates.quit;
    updates.quit = false;
    return quit;
  },
  chooseBot,
  newBot,
  botInspector,
  fetchBots,
  watchSettings,
  preferences: () => settings.local,
  botRoster: () => bots.items,
  selectedBot,
  botThread(id, threadId) {
    const bot = bots.items.find((entry) => entry.id === id);
    if (bot) bot.threadId = threadId;
  },
  openPairChat(peerBotId) {
    const selected = selectedBot();
    if (selected && peerBotId) openPairChat(selected.id, peerBotId);
  },
  openRoutine: openRoutineById,
  refreshBotActivity: fetchBotActivity,
  updateBot: updateBotLocal,
};
