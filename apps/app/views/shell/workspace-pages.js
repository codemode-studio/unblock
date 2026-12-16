const { modal } = require("@rune/ui");
const rpc = require("./rpc");
const {
  accessLevels,
  anchored,
  menuLayout,
  avatar,
  box,
  button,
  col,
  slot,
  windowDrag,
  menu,
  dialogActions,
  feedback,
  icon,
  iconButton,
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

const accessLabels = {
  "approval-required": "Ask for approval",
  "auto-accept-edits": "Accept edits",
  auto: "Approve for me",
  "full-access": "Full access",
};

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
  workspace: "folder",
  accessMode: "approval-required",
  error: null,
};

const bots = {
  items: [],
  selectedId: null,
  loaded: false,
  listKey: null,
  getKey: null,
  getBotId: null,
  details: new Map(),
  noteKey: null,
  notePath: null,
  noteContent: null,
  memory: false,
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
const unavailable = new Set();
const enabled = (id) => !unavailable.has(id);

function trackAvailability(status) {
  if (status.state === "active") unavailable.delete(status.id);
  else unavailable.add(status.id);
}

function extensionChanges(events) {
  const hadBots = enabled("bots");
  const hadMachines = enabled("machines");
  for (const event of events) {
    if (event._tag === "Snapshot") {
      unavailable.clear();
      for (const status of event.extensions) trackAvailability(status);
    } else if (event._tag === "Updated") trackAvailability(event.status);
    else if (event._tag === "Removed") unavailable.add(event.id);
  }
  if (hadMachines && !enabled("machines")) {
    ctx.localMachine = ctx.machineKey = settings.linksKey = null;
    settings.links = [];
    if (settings.target || settings.requested) selectMachine(null);
  }
  pages.get("extensions")?.updateStatuses(events);
  if (!enabled(currentPage)) close();
  if (!hadBots && enabled("bots")) fetchBots();
}
let setupCheck;
let setupSave;
let setupNotice;
let initial = true;

function initialWorkspace(empty) {
  if (!initial || !settings.subscribed) return false;
  initial = false;
  if (!empty) return false;
  if (!currentPage && !ctx.preferences["threads.defaultModel"])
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

function invoke(id, input) {
  const key = "pages:" + ++serial;
  outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
  return key;
}

function close(result) {
  if (currentPage === "setup" && result?.completed) completeSetup();
  setupCheck = null;
  inbox.follow = false;
  currentPage = null;
}

function activateThread(threadId) {
  if (!threadId) return;
  close();
  onSelect?.(threadId);
}

function pickModel(projectId) {
  const projectModel = projectId ? ctx.projects.get(projectId)?.defaultModelSelection : null;
  if (projectModel?.instanceId && projectModel?.model) return projectModel;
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

function fetchBotDetail(botId) {
  if (!ctx.connected || !botId) return;
  bots.noteKey = null;
  bots.notePath = null;
  bots.noteContent = null;
  bots.memory = false;
  bots.menu = false;
  bots.getBotId = botId;
  bots.getKey = invoke("bots.get", { bot: botId });
  fetchMachine();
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

function open(page) {
  if (!enabled(page)) return;
  setupCheck = null;
  currentPage = page;
  if (page === "spaces" || page === "new-space") {
    currentPage = "settings";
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
          enabled,
          ctx,
          open,
          close: (result) => {
            if (currentPage === page) close(result);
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
    currentPage = "settings";
    settings.editingId = null;
    settings.group = page === "providers" ? page : "general";
    settingsView.onOpen();
    selectMachine(null);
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
  if (currentPage === page) close();
  else open(page);
}

function receive(frame) {
  if (!frame?.id?.startsWith("pages:")) return false;

  if (frame.id === extensionWatch) {
    if (frame.chunk) extensionChanges(frame.result);
    else extensionWatch = null;
    return true;
  }
  if (frame.id === setupCheck) {
    setupCheck = null;
    if (
      !frame.error &&
      frame.result?.completed === false &&
      !currentPage &&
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
        if (inbox.follow && currentPage === "inbox" && inbox.selectedId === started?.id)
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
      if (inbox.follow && currentPage === "inbox" && inbox.selectedId === itemId)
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
    } else if (targetBotId) {
      bots.details.delete(targetBotId);
    }
    return true;
  }

  if (frame.id === bots.noteKey) {
    bots.noteKey = null;
    if (frame.error) {
      bots.error = rpc.reason(frame.error, "Unable to read memory note.");
    } else {
      bots.error = null;
      bots.notePath = frame.result?.path ?? bots.notePath;
      bots.noteContent = frame.result?.content ?? "";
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
      bots.items = bots.items.filter((entry) => entry.id !== botId);
      bots.details.delete(botId);

      if (bots.selectedId === botId) {
        bots.selectedId = bots.items[0]?.id ?? null;
        bots.notePath = null;
        bots.noteContent = null;
        if (currentPage === "bots" && bots.selectedId) fetchBotDetail(bots.selectedId);
      }
    }
    return true;
  }

  if (frame.id === settings.stream) {
    settings.subscribed = !!frame.chunk;
    if (!frame.chunk) {
      settings.stream = null;
      if (currentPage === "settings" && !settings.listKey) fetchSettings();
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
    }
    return true;
  }

  if (settingsView.receive(frame)) return true;
  if (newBotModal.receive(frame)) return true;

  if (frame.id === settings.writeKey) {
    const id = settings.writeId;
    const result = settingResult(frame);
    settings.writeKey = null;
    settings.writeId = null;
    if (frame.error || result?.id !== id) {
      settings.error = rpc.interrupted(frame.error)
        ? lostSetting
        : rpc.reason(frame.error, "Unable to update setting.");
    } else {
      settings.error = null;
      const scope = settings.target?.remote ? "remote" : "local";
      settings[scope] = settings[scope].map((entry) => (entry.id === id ? result : entry));
      if (id === "machines.name" && !settings.target?.remote) {
        if (settings.target) settings.target = { ...settings.target, name: result.value };
        ctx.localMachine = null;
        fetchMachine();
      }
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
  extensionWatch = null;
  setupCheck = null;
  if (setupSave) setupFailure();
  setupSave = null;
  spaceManager.disconnect();
  for (const page of pages.values()) page.disconnect();
  ctx.connected = false;
  outgoing.length = 0;
  providersKey = null;

  search.pendingKey = null;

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
  bots.noteKey = null;
  newBotModal.disconnect();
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
    col(
      {
        key: pageKey,
        role: "dialog",
        label: title,
        w: Math.min(width, chrome.width - 48),
        h: Math.min(height, chrome.height - 48),
        fill: "surface-floating",
        radius: radius.panel,
        shadow: "overlay",
        clip: true,
      },
      [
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
    body,
  });
}

const renderInbox = require("./inbox")({
  inbox,
  ctx,
  invoke,
  fetchInbox,
  pickModel,
  accessOptions,
  reasonLabels,
  activateThread,
  close,
});

const newBotModal = require("./new-bot")({
  invoke,
  onCreated(bot) {
    bots.error = null;
    bots.items = [...bots.items, bot];
    chooseBot(bot.id);
  },
});

function chooseBot(id) {
  currentPage = "bots";
  bots.selectedId = id;
  bots.confirmDelete = null;
  bots.error = null;
  fetchBotDetail(id);
}

function newBot() {
  bots.confirmDelete = null;
  bots.menu = false;
  newBotModal.show(pickModel(null) ?? ctx.preferences["threads.defaultModel"] ?? null, providers);
}

function selectedBot() {
  return currentPage === "bots" ? bots.items.find((b) => b.id === bots.selectedId) : null;
}

function botInspector() {
  const selected = selectedBot();
  if (!selected) return null;
  const detail = bots.details.get(selected.id);
  const notes = detail?.notes ?? [];
  const machine = ctx.localMachine;
  const computer =
    machine?.machine === selected.machine ? machine.name : machine ? "Linked machine" : null;
  const card = { w: "full", fill: "surface-1", radius: radius.lg, shadow: "raised", shrink: false };
  return col(
    {
      key: "bot-inspector",
      w: 320,
      h: "full",
      ml: 8,
      shrink: false,
      px: 18,
      pt: 30,
      pb: 18,
      align: "center",
      gap: 20,
      scrollY: true,
      radius: radius.panel,
      fill: "bg-base",
      shadow: "raised",
    },
    [
      col({ align: "center", gap: 10, w: "full", shrink: false }, [
        avatar(selected.name, selected.avatar?.color ?? "blue", 60),
        label(selected.name, "title", { color: "text-strong", wrap: true }),
      ]),
      selected.instructions
        ? col({ w: "full", gap: 8, shrink: false }, [
            label("Instructions", "section"),
            col({ w: "full", pad: 12, radius: radius.lg, border: "border-weak", borderWidth: 1 }, [
              label(selected.instructions, "body", { wrap: true, color: "text-strong" }),
            ]),
          ])
        : null,
      selected.routines?.length
        ? row({ w: "full", align: "center" }, [
            label("Routines", "section", { grow: 1 }),
            label(String(selected.routines.length), "meta"),
          ])
        : null,
      computer
        ? col({ key: "bot-machine", w: "full", gap: 8, shrink: false }, [
            label("Computer", "section"),
            row({ ...card, pad: 12, gap: 10, align: "center" }, [
              icon("machines"),
              col({ grow: 1, minW: 0, gap: 2 }, [
                label(computer, "control", { truncate: true, color: "text-strong" }),
                (() => {
                  const accessMeta = accessLevels[selected.accessMode];
                  return row({ align: "center", gap: 5 }, [
                    accessMeta
                      ? icon(
                          accessMeta.symbol,
                          accessMeta.warning ? "status-warning" : "icon-weak",
                          12,
                        )
                      : null,
                    label(accessLabels[selected.accessMode] ?? selected.accessMode, "meta", {
                      color: accessMeta?.warning ? "status-warning" : "text-weaker",
                    }),
                  ]);
                })(),
              ]),
            ]),
          ])
        : null,
      col(card, [
        menuItem({
          key: "bot-memory",
          title: "Memory",
          symbol: "book",
          trailing: [
            label(notes.length === 1 ? "1 note" : notes.length + " notes", "meta"),
            icon(bots.memory ? "down" : "right", "icon-weak", 12),
          ],
          onPress: () => {
            bots.memory = !bots.memory;
          },
        }),
        bots.memory
          ? col({ px: 10, pb: 10, gap: 6, w: "full" }, [
              detail?.index
                ? label(detail.index, "meta", { wrap: true, color: "text-weak" })
                : detail && !detail.notes.length
                  ? label("No memory notes yet.", "meta")
                  : null,
              ...(detail?.notes ?? []).map((notePath, idx) =>
                menuItem({
                  key: "bot-note-" + idx,
                  symbol: "book",
                  title: notePath,
                  marked: bots.notePath === notePath,
                  onPress: () => {
                    bots.notePath = notePath;
                    bots.noteContent = null;
                    bots.noteKey = invoke("bots.memoryRead", { bot: selected.id, path: notePath });
                  },
                }),
              ),
              bots.notePath && bots.noteContent !== null
                ? col(
                    {
                      key: "bot-note-viewer",
                      w: "full",
                      pad: 10,
                      gap: 4,
                      radius: radius.lg,
                      fill: "bg-base",
                    },
                    [
                      label(bots.notePath, "reference"),
                      label(bots.noteContent || "Empty note.", "meta", {
                        wrap: true,
                        color: "text-weak",
                      }),
                    ],
                  )
                : null,
            ])
          : null,
      ]),
    ],
  );
}

function renderBots(chrome) {
  const selected = selectedBot();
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
                  onDismiss: dismissMenu,
                  focusReturn: "bot-options",
                },
                [
                  bots.confirmDelete
                    ? col(
                        {
                          w: 276,
                          pad: 12,
                          gap: 12,
                          fill: "surface-floating",
                          shadow: "overlay",
                          radius: radius.panel,
                        },
                        [
                          label("Delete “" + selected.name + "”?", "control", {
                            wrap: true,
                            color: "text-strong",
                          }),
                          dialogActions([
                            button({
                              key: "bot-delete-cancel",
                              title: "Cancel",
                              compact: true,
                              onPress: dismissMenu,
                            }),
                            button({
                              key: "bot-delete-confirm",
                              title: "Delete",
                              compact: true,
                              danger: true,
                              disabled: !ctx.connected || !!bots.deleteKey,
                              onPress: () => {
                                bots.deleteBotId = selected.id;
                                bots.deleteKey = invoke("bots.remove", { bot: selected.id });
                                dismissMenu();
                              },
                            }),
                          ]),
                        ],
                      )
                    : menu({ key: "bot-options-menu", width: 220, label: "Bot options" }, [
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
                            bots.confirmDelete = selected.id;
                          },
                        }),
                      ]),
                ],
              )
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
              index: bots.details.get(selected.id)?.index,
            },
            thread: selected.threadId
              ? { threadId: selected.threadId, modelSelection: selected.modelSelection }
              : null,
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
  if (currentPage === "search") return renderSearch(chrome);
  if (currentPage === "inbox") return renderInbox(chrome);
  if (currentPage === "bots") return renderBots(chrome);
  if (currentPage === "settings") return settingsView.render(chrome);
  if (currentPage === "handoff") return renderHandoff(chrome, thread);
  return null;
}

function sync(snapshot) {
  const reconnecting = !ctx.connected && snapshot?.live?.connected;
  ctx.connected = !!snapshot?.live?.connected;
  if (reconnecting) pages.get(currentPage)?.start();
  if (reconnecting && currentPage === "settings" && settings.group === "spaces") {
    spaceManager.refresh();
    fetchSettings();
  } else if (reconnecting && currentPage === "settings") {
    fetchSettings();
    if (settings.target?.remote) {
      settings.requested = settings.target;
      settings.remoteKey = invokeSetting("settings.list", {});
      settings.remoteUiKey = invokeSetting("settings.ui", {});
    }
  }
  ctx.projects = snapshot?.live?.projects ?? snapshot?.projectById ?? new Map();
  ctx.threads = snapshot?.threads ?? new Map();
}

module.exports = {
  enabled,
  initialWorkspace,
  spaceManager,
  setupNotice: () => setupNotice?.(),
  render,
  overlay: (chrome) => newBotModal.render(chrome, ctx.connected),
  receive,
  disconnect,
  drain: () => outgoing.splice(0),
  select: activateThread,
  open,
  toggle,
  close,
  sync,
  active: () => currentPage,
  inboxUnread: () => inbox.unread,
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
};
