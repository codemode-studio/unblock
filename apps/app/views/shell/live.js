const nativeBrowser = require("@unblock/browser");
const remote = require("./remote");
const rpc = require("./rpc");
const { linkTarget } = require("./review-items");
const { windowOverlay } = require("@rune/ui");
const {
  divider,
  label,
  feedback,
  keymap,
  toastAction,
  toaster,
  undoToast,
  openFolder,
  motion,
  noProject,
  pageHeader,
  slot,
  windowDrag,
  emptyState,
  box,
  col,
} = require("./view");
const picker = require("./add-project");
const developer = require("./developer");
const pages = require("./workspace-pages");
const sidebar = require("./sidebar");
const snooze = require("./snooze");
const panels = require("./panel");
const drafts = require("./drafts");
const icons = require("./project-icons");

const lostGroupEdit = "Connection lost. Check the group before trying again.";
const lostProjectEdit = "Connection lost. Check the project before trying again.";
const lostThreadEdit = "Connection lost. Check the thread before trying again.";

let data = { rows: [], projects: [], olderSettled: [] };
let snapshot = sidebar.indexSidebar(data, []);
let selection;
let restoring;
let offPage;
let existenceCheck;
let last;
let connected = false;
let revealProject;
let error;
let layout = "by-status";
let preferences = {};
let groupingKey;
let groupingError;
let projects;
let listError;
let projectValidation = null;
let draftTarget;
let restoringProject;

function draftProject() {
  if (restoringProject) return snapshot.projectById.get(restoringProject) ?? null;
  return draftTarget ?? snapshot.projectById.get(last?.projectId);
}
let draftMember;
let draftDetached = false;
let draftVersion = 0;

/** Keeps the open draft's project and group with it. */
function placeDraft() {
  if (selection !== "new") return;
  drafts.place({
    projectId: restoringProject ?? draftProject()?.id ?? null,
    groupId: draftMember?.group?.id ?? null,
    detached: draftDetached,
  });
}

function startDraft(project, member) {
  placeDraft();
  const kept = selection === "new" ? draftProject() : undefined;
  draftTarget = member ? snapshot.projectById.get(member.projectId) : (project ?? kept);
  restoringProject = null;
  draftMember = member;
  draftDetached = false;
  selection = "new";
  drafts.start({
    projectId: draftProject()?.id ?? null,
    groupId: member?.group?.id ?? null,
    detached: false,
  });
  draftVersion++;
}

function openDraft(id) {
  placeDraft();
  const { projectId, groupId, detached } = drafts.get(id);
  restoringProject = projects ? null : projectId;
  draftTarget = projects?.get(projectId) ?? noProject;
  draftMember = groupId
    ? data.rows.find(
        (item) =>
          item.group?.id === groupId && (item.noProject ? null : item.projectId) === projectId,
      )
    : undefined;
  draftDetached = detached;
  selection = "new";
  drafts.show(id);
  draftVersion++;
}

function discardDraft(id) {
  const isOpen = selection === "new" && drafts.current() === id;
  drafts.discard(id);
  if (isOpen) startDraft();
}
const deleteErrors = new Map();
const deleting = new Set();
const linkedSurfaces = new Map();
/** This machine's projects, by the repository each is the only one of here. */
let projectsByRepository = new Map();
let stream = "1";
let settledLimit = 0;
let paging;
let settledError;

const outgoing = [];
let serial = 0;
let connection = 0;
let projectsList;
let projectsRefresh;
let projectsReady = false;
/** Each machine's browser tabs, by its link's name: "" for this one. */
const browserWatches = new Map();
/** What the window was last told of the machines whose pages it shows. */
let browserMachines = "";
/** The streams that say which device agents opened: this machine's under "", and the open thread's. */
const deviceWatches = new Map();
const DEVICES_AGAIN_MS = 10_000;
let notificationsWatch = null;
let linkedWatch = null;
/** The linked machines, by name, each with the threads its own sidebar lists. */
const machines = new Map();
/** The machine of a thread its sidebar has not listed yet. */
const placed = new Map();
/** The worktree of each subagent shown beside its thread. */
const worktrees = new Map();
let windowWatched = true;
const notificationQueue = [];
const ALERTS = {
  approval: "threads.notifyApprovals",
  completed: "threads.notifyCompleted",
  failed: "threads.notifyFailed",
};
pages.setSoundPlayer((sound) => notificationQueue.push({ kind: "sound", sound }));
let addingFrom = null;
const projectEdits = new Map();
/** What the kernel is asked before a terminal's tab closes, by request. */
const endings = new Map();
const groupEdits = new Map();
const threadEdits = new Map();
/** The thread just dragged, listed at `orderKey` until its machine moves it from `over`. */
let placing = null;
/** The failure each thread already had when a new title was asked for, by thread. */
const titlesAsked = new Map();

function invoke(id, input, machine = machineOf(input.threadId)) {
  const key = "shell:" + ++serial;
  outgoing.push(remote.to(machine, { id: key, method: "command.invoke", params: { id, input } }));
  return key;
}

function machineOf(threadId) {
  return snapshot.threads.get(threadId)?.machine ?? placed.get(threadId) ?? pages.botHome(threadId);
}

/** `size` in steps, so resizing the window only redraws the conversation now and then. */
const stepped = (size) => Math.floor(size / 80) * 80;

/** `list` by repository, leaving out one that several share, as Settings groups them. */
function byRepository(list) {
  const known = new Map();
  for (const project of list) {
    const repository = project.repositoryIdentity?.canonicalKey;
    if (repository) known.set(repository, known.has(repository) ? null : project);
  }
  return new Map([...known].filter(([, project]) => project));
}

function keepProjects(list) {
  projects = new Map();
  for (const project of list) {
    projects.set(project.id, {
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      faviconPath: project.faviconPath,
      projectIcon: project.projectIcon,
      pinnedAt: project.pinnedAt,
      defaultThreadEnvMode: project.defaultThreadEnvMode,
      defaultModelSelection: project.defaultModelSelection,
      scripts: project.scripts,
      repositoryIdentity: project.repositoryIdentity,
    });
  }
  projectsByRepository = byRepository(projects.values());
}

function listedProjects(frame) {
  if (frame.error) {
    revealProject = null;
    listError = rpc.reason(frame.error, "Unable to load projects. Reopen New thread to try again.");
    return;
  }
  projectsReady = true;
  icons.listed(frame.result.projects);
  keepProjects(frame.result.projects);
  if (restoringProject) {
    draftTarget = projects.get(restoringProject) ?? noProject;
    restoringProject = null;
  } else if (draftTarget?.id) {
    draftTarget = projects.get(draftTarget.id) ?? noProject;
  }
  if (draftMember && !draftMember.noProject && !projects.has(draftMember.projectId)) {
    draftMember = null;
    draftDetached = false;
  }
  reindex();
}

function initialWorkspace() {
  if (!projects || listError) return;
  const empty =
    !selection && !projects.size && !data.rows.length && !data.olderSettled.some((o) => o.count);
  if (pages.initialWorkspace(empty)) {
    startDraft();
  }
}

/** The project here whose checkout has the repository of `link`, the thread's own first. */
function projectWith(threadId, { host, repository }) {
  const thread = snapshot.threads.get(threadId);
  const key = (host + "/" + repository).toLowerCase();
  const machine = machineOf(threadId);
  if (machine) {
    const own = machines.get(machine)?.repositories?.get(thread?.projectId);
    return own?.toLowerCase() === key ? {} : null;
  }
  const has = (project) => project?.repositoryIdentity?.canonicalKey?.toLowerCase() === key;
  const own = projects?.get(thread?.projectId);
  return has(own) ? own : projects?.values().find(has);
}

/** What a pressed link opens here, or nothing when it went to the person's default browser. */
function followed(threadId, { follows: _, here, ...tab }) {
  const isPage = tab.kind === "browser";
  const inUnblock = isPage
    ? preferences["browser.openLinksIn"] === "unblock"
    : preferences["browser.openItemsIn"] !== "default-browser";
  if (!here && !inUnblock) {
    pages.openExternal(tab.url);
    return null;
  }
  if (isPage || tab.link.projectId) return tab;
  const project = pages.enabled("source-control") && projectWith(threadId, tab.link);
  if (!project) return { kind: "browser", url: tab.url };
  return { ...tab, link: { ...tab.link, projectId: project.id } };
}

/** Opens a surface in the panel of `threadId`, on the worktree of the subagent `from` if it has one. */
function openPanel(threadId, asked, from) {
  if (asked.endTerminal) return endTerminal(threadId, asked.endTerminal);
  if (asked.kind === "link") asked = { ...linkTarget(asked.url), here: asked.here };
  if (asked.follows) asked = followed(threadId, asked);
  if (!asked) return;
  const checkout = worktrees.get(from);
  const request =
    checkout && checkout.cwd !== snapshot.threads.get(threadId)?.worktreePath
      ? { ...(typeof asked === "string" ? { kind: asked } : asked), checkout }
      : asked;
  if (request.kind !== "browser" || pages.enabled("browser")) panels.open(threadId, request, from);
  else if (request.url) pages.openExternal(request.url);
}

/** A command or stream of the browser at `machine`, as the window asks for it itself. */
function browserAt(machine, name, relay = "machines.call", kind = "command") {
  const id = "browser." + name;
  return machine ? { id: relay, input: { machine, [kind]: id, input: {} } } : { id, input: {} };
}

/** Says which machines' pages this window shows: those of this one and of each it links to. */
function showBrowsers(names) {
  const list = names.map((machine) => ({
    machine,
    work: browserAt(machine, "window", "machines.watch", "stream"),
    answer: browserAt(machine, "answer"),
    report: browserAt(machine, "reportStatus"),
    hold: browserAt(machine, "hold"),
    attend: browserAt(machine, "attend"),
    open: browserAt(machine, "open"),
    ...(machine && {
      tunnel: browserAt(machine, "tunnel", "machines.watch", "stream"),
      tunnelWrite: browserAt(machine, "tunnelWrite"),
    }),
  }));
  const said = JSON.stringify(list);
  if (said === browserMachines) return;
  browserMachines = said;
  nativeBrowser("", "machines", list);
}

function watchBrowser() {
  if (!connected) return;
  const names = pages.running("browser") ? ["", ...machines.keys()] : [];
  showBrowsers(names);
  for (const [name, { key }] of browserWatches) {
    if (names.includes(name)) continue;
    browserWatches.delete(name);
    if (key) outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: key } });
  }
  for (const name of names) {
    if (browserWatches.has(name)) continue;
    const key = "shell:" + ++serial;
    browserWatches.set(name, { key, reveals: new Map() });
    outgoing.push(
      remote.to(name, {
        id: key,
        method: "stream.subscribe",
        params: { id: "browser.tabs", input: {} },
      }),
    );
  }
}

function browserChanged(name, watch, frame) {
  if (!frame.chunk) {
    watch.key = null;
    // A linked machine without a browser is not asked again until it links again.
    if (!name) browserWatches.delete(name);
    return;
  }
  const { reveals } = watch;
  for (const { item } of frame.result) {
    if (item.type === "snapshot") {
      reveals.clear();
      for (const tab of item.tabs) reveals.set(tab.tabId, tab.revealSeq);
    } else if (item.type === "updated") {
      const { tab } = item;
      const before = reveals.get(tab.tabId) ?? 0;
      reveals.set(tab.tabId, tab.revealSeq);
      if (!tab.reveal || tab.revealSeq <= before) continue;
      const where = tab.openedBy === "agent" ? preferences["browser.agentPages"] : "panel";
      if (where === "hidden") continue;
      panels[where === "floating" ? "float" : "open"](tab.threadId, {
        kind: "browser",
        id: "browser-" + tab.tabId,
        browserTabId: tab.tabId,
        url: tab.url,
        title: tab.title || "Browser",
      });
    } else if (item.type === "closed") {
      reveals.delete(item.tabId);
      panels.open(item.threadId, { closeBrowserTab: item.tabId });
    }
  }
}

function watchDevices() {
  const { machine } = snapshot.threads.get(selection) ?? offPage?.thread ?? {};
  const generation = pages.generation("device");
  for (const [name, { key, from }] of deviceWatches) {
    if (from === generation && (name === "" || name === machine)) continue;
    deviceWatches.delete(name);
    if (key) outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: key } });
  }
  if (!connected || !pages.running("device")) return;
  for (const name of machine ? ["", machine] : [""]) {
    if (deviceWatches.has(name)) continue;
    const key = "shell:" + ++serial;
    deviceWatches.set(name, { machine: name, key, from: generation });
    const request = {
      id: key,
      method: "stream.subscribe",
      params: { id: "device.opened", input: {} },
    };
    outgoing.push(name ? remote.to(name, request) : request);
  }
}

function devicesOpened(watch, frame) {
  if (!frame.chunk) {
    watch.key = null;
    setTimeout(() => {
      if (deviceWatches.get(watch.machine) === watch) deviceWatches.delete(watch.machine);
    }, DEVICES_AGAIN_MS);
    return;
  }
  for (const { item } of frame.result) {
    for (const { threadId, order } of item.opened)
      if (order > watch.order) panels.open(sideChatHost(threadId) ?? threadId, "device");
    watch.order = Math.max(watch.order ?? 0, ...item.opened.map(({ order }) => order));
  }
}

function watchNotifications() {
  if (!connected || notificationsWatch || !pages.running("threads")) return;
  notificationsWatch = "shell:" + ++serial;
  outgoing.push({
    id: notificationsWatch,
    method: "stream.subscribe",
    params: { id: "threads.notifications", input: {} },
  });
}

const valuesOf = (settings) => Object.fromEntries(settings.map(({ id, value }) => [id, value]));
const wants = (id) => preferences[id] !== false;

/** An alert of the linked machine `name`, as this computer's own settings want it, or null. */
function alertFrom(name, item) {
  if (!wants("threads.notifyEnabled") || !wants(ALERTS[item.category])) return null;
  if (!snapshot.threads.has(item.threadId)) placed.set(item.threadId, name);
  const tone = preferences[ALERTS[item.category] + "Sound"];
  return {
    ...item,
    tone,
    body: item.body + " · " + machines.get(name).label,
    sound: wants("threads.notifySound") && tone !== "none",
    onlyWhenUnfocused: wants("threads.notifyOnlyWhenUnfocused"),
  };
}

function notified(frame, name) {
  for (const { item } of frame.result) {
    if (item.kind === "dismiss") notificationQueue.push({ kind: "dismiss", id: item.id });
    const alert = item.kind === "notify" && (name ? alertFrom(name, item) : item);
    if (!alert) continue;
    const { id, threadId, title, body, urgency, onlyWhenUnfocused } = alert;
    const sound = alert.sound ? (alert.tone ?? "felt") : null;
    if (windowWatched && (onlyWhenUnfocused || selection === threadId)) continue;
    notificationQueue.push({ kind: "post", id, threadId, title, body, urgency, sound });
  }
}

function watchLinked() {
  if (!connected || linkedWatch || !pages.running("machines")) return;
  pages.fetchMachine();
  linkedWatch = "shell:" + ++serial;
  outgoing.push({
    id: linkedWatch,
    method: "stream.subscribe",
    params: { id: "machines.linked", input: {} },
  });
}

/** The thread `chat` is a side chat of, also while no tab shows it. */
function sideChatHost(chat) {
  return (
    panels.hostOf(chat, selection) ??
    snapshot.threads
      .values()
      .find(({ sideChats }) => sideChats?.some(({ threadId }) => threadId === chat))?.threadId
  );
}

/** The thread a subagent works for, by its latest title. */
function parentOf({ parents }) {
  const parent = parents?.at(-1);
  if (!parent) return null;
  const { threadId } = parent;
  return { threadId, title: snapshot.threads.get(threadId)?.title ?? parent.title };
}

/** The kernel deletes a side chat that closes before anyone wrote in it. */
function closeSideChat(threadId, chat) {
  if (connected) invoke("threads.closeSideChat", { threadId: chat }, machineOf(threadId));
}

/** Closes a terminal's tab and its shell, asking first when a command may still run in it. */
function endTerminal(threadId, { id: tabId, terminalId }) {
  if (!connected || terminalId == null) return panels.open(threadId, { close: tabId });
  if (endings.values().some((each) => each.threadId === threadId && each.tabId === tabId)) return;
  const key = invoke("terminal.list", { threadId });
  endings.set(key, { threadId, tabId, terminalId });
}

function terminalEnding(key, ending, { error: failed, result }) {
  endings.delete(key);
  const { threadId, tabId, terminalId, closing } = ending;
  const close = () => panels.open(threadId, { close: tabId });
  const ask = () => panels.askToEnd(threadId, tabId);
  if (closing) return failed ? ask() : close();
  const shell = result?.terminals.find((each) => each.terminalId === terminalId);
  if (shell?.status !== "running") return close();
  if (shell.busy !== false || preferences["terminal.confirmEnd"]) return ask();
  const closes = invoke("terminal.close", { threadId, terminalId });
  endings.set(closes, { ...ending, closing: true });
}

function watchThere(name, streamId, input = {}) {
  const id = "shell:" + ++serial;
  const params = { id: streamId, input };
  outgoing.push(remote.to(name, { id, method: "stream.subscribe", params }));
  return id;
}

function watchSidebar(name, machine, limit) {
  return watchThere(name, "threads.sidebar", sidebarInput(limit, machine.rows));
}

function follow(name) {
  const machine = {
    rows: [],
    projects: [],
    olderSettled: [],
    settledLimit: 0,
    images: new Map(),
    ...machines.get(name),
  };
  machine.key = watchSidebar(name, machine, machine.settledLimit);
  machine.alerts ??= watchThere(name, "threads.notifications");
  machines.set(name, machine);
}

function unfollow(name) {
  const { key, alerts, paging: next } = machines.get(name);
  machines.delete(name);
  icons.forget(name);
  for (const requestId of [key, alerts, next?.id])
    if (requestId) outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId } });
}

function linksChanged(frame) {
  if (!frame.chunk) {
    linkedWatch = null;
    return true;
  }
  const { links } = frame.result.at(-1).item;
  const labels = new Map(
    links.flatMap(({ ended, name, label: called }) => (ended ? [] : [[name, called || name]])),
  );
  for (const name of machines.keys()) if (!labels.has(name)) unfollow(name);
  for (const [name, machineLabel] of labels) {
    if (!machines.get(name)?.key) follow(name);
    const machine = machines.get(name);
    if (machine.label === machineLabel) continue;
    machine.label = machineLabel;
    mark(machine, { machineLabel });
  }
  pages.linksChanged(links);
  pages.machineIcons.readLinks();
  watchBrowser();
  reindex();
  return true;
}

/** Puts what a machine is now `shown` as on its rows and projects. */
function mark(machine, shown) {
  for (const kind of ["rows", "projects"])
    machine[kind] = machine[kind].map((each) => Object.assign({}, each, shown));
}

/** Gives the rows of linked machines their icons, and says whether any changed. */
function iconsChanged() {
  let changed = false;
  for (const [name, machine] of machines) {
    const machineIcon = pages.machineIcons.linked(name);
    if (machine.icon === machineIcon) continue;
    machine.icon = machineIcon;
    mark(machine, { machineIcon });
    changed = true;
  }
  return changed;
}

/** A row or project of the machine `name`, told apart from this machine's own. */
function fromMachine(name, { projectId, ...thread }) {
  return {
    ...thread,
    projectId: name + "/" + projectId,
    machine: name,
    machineLabel: machines.get(name)?.label,
    machineIcon: machines.get(name)?.icon,
  };
}

function projectFrom(name, project) {
  return {
    ...project,
    id: name + "/" + project.id,
    machine: name,
    machineLabel: machines.get(name)?.label,
    machineIcon: machines.get(name)?.icon,
  };
}

/** Asks `machine` again which repositories its projects are of, and for their images. */
function rereadProjectsOf(name, machine) {
  machine.listing = invoke("projects.list", {}, name);
  machine.images = new Map();
}

function linkedProjectsListed(name, machine, frame) {
  machine.listing = null;
  if (frame.error) return false;
  icons.listed(frame.result.projects, name);
  machine.repositories = new Map(
    byRepository(frame.result.projects)
      .entries()
      .map(([repository, { id }]) => [name + "/" + id, repository]),
  );
  reindex();
  return true;
}

/** The projects of each one's repository, by project, with this machine's first. */
function projectsTogether() {
  const groups = new Map([...projectsByRepository].map(([key, project]) => [key, [project]]));
  for (const machine of machines.values()) {
    for (const project of machine.projects) {
      const repository = machine.repositories?.get(project.id);
      if (!repository) continue;
      if (!groups.has(repository)) groups.set(repository, []);
      groups.get(repository).push(project);
    }
  }
  return new Map([...groups.values()].flatMap((group) => group.map(({ id }) => [id, group])));
}

/** Gives each project the look its tile draws, which those of one repository share. */
function dressProjects(together) {
  const everyProject = [...data.projects, ...(projects?.values() ?? [])];
  for (const machine of machines.values()) {
    for (const project of machine.projects) {
      icons.ask(project, machine.rows, machine.images, invoke);
      everyProject.push(project);
    }
  }
  for (const project of everyProject)
    project.look = icons.lookOf(project, together.get(project.id) ?? []);
}

/** Goes on with the stream that lists more settled threads once it has sent them. */
function linkedPage(name, machine, frame) {
  if (!frame.chunk) {
    machine.paging = null;
    settledError = rpc.reason(frame.error, "Couldn’t load older threads.");
    return true;
  }
  if (frame.result[0]?.item.kind !== "snapshot") return true;
  outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: machine.key } });
  machine.key = machine.paging.id;
  machine.settledLimit = machine.paging.limit;
  machine.paging = null;
  return linkedSidebar(name, machine, frame);
}

function linkedSidebar(name, machine, frame) {
  if (!frame.chunk) {
    machine.key = null;
    machine.paging = null;
    machine.olderSettled = [];
    machine.away = undefined;
    machine.rows = [];
    machine.projects = [];
    reindex();
    return true;
  }
  if (machine.away && !frame.away) rereadProjectsOf(name, machine);
  machine.away = frame.away;
  for (const { item } of frame.result) {
    switch (item.kind) {
      case "snapshot":
        machine.rows = item.rows.map((each) => fromMachine(name, each));
        machine.projects = item.projects.map((each) => projectFrom(name, each));
        machine.olderSettled = item.olderSettled;
        for (const each of machine.rows) placed.delete(each.threadId);
        rereadProjectsOf(name, machine);
        pages.machineIcons.answers(name);
        pages.botActivity(name, item.activity);
        break;
      case "olderSettled":
        machine.olderSettled = item.olderSettled;
        break;
      case "activity":
        pages.botActivity(name, item.activity);
        break;
      case "row.updated":
        placed.delete(item.row.threadId);
        update(machine.rows, "threadId", item.row.threadId, fromMachine(name, item.row));
        break;
      case "row.removed":
        deleting.delete(item.threadId);
        update(machine.rows, "threadId", item.threadId);
        if (selection !== item.threadId) panels.remove(item.threadId);
        break;
      case "project.updated":
        update(
          machine.projects,
          "id",
          name + "/" + item.project.id,
          projectFrom(name, item.project),
        );
        rereadProjectsOf(name, machine);
        break;
      case "project.removed":
        update(machine.projects, "id", name + "/" + item.projectId);
        break;
    }
  }
  const previous = snapshot.threads.get(selection);
  const previousProject = snapshot.projectById.get(previous?.projectId);
  reindex();
  if (snapshot.threads.has(selection)) offPage = null;
  else if (previous?.machine === name) {
    offPage = { thread: previous, project: previousProject };
    existenceCheck ??= invoke("threads.exists", { threadId: selection }, name);
  }
  return true;
}

function receive(answer) {
  const frame = remote.from(answer);
  if (linkedWatch && frame.id === linkedWatch) return linksChanged(frame);
  for (const [name, machine] of machines)
    if (machine.key === frame.id) return linkedSidebar(name, machine, frame);
    else if (machine.paging?.id === frame.id) return linkedPage(name, machine, frame);
    else if (machine.alerts === frame.id) {
      if (frame.chunk) notified(frame, name);
      else machine.alerts = null;
      return true;
    } else if (machine.listing === frame.id) return linkedProjectsListed(name, machine, frame);
    else if (icons.receive(machine.images, frame)) {
      reindex();
      return true;
    }
  const ending = endings.get(frame.id);
  if (ending) {
    terminalEnding(frame.id, ending, frame);
    return true;
  }
  if (frame.id.startsWith("devtools:")) return developer?.receive?.(frame) ?? false;
  if (frame.id.startsWith("project-picker:")) return picker.receive(frame);
  if (notificationsWatch && frame.id === notificationsWatch) {
    if (!frame.chunk) {
      notificationsWatch = null;
      return true;
    }
    notified(frame);
    return true;
  }
  for (const [name, watch] of browserWatches) {
    if (!watch.key || frame.id !== watch.key) continue;
    browserChanged(name, watch, frame);
    return true;
  }
  for (const watch of deviceWatches.values()) {
    if (!watch.key || frame.id !== watch.key) continue;
    devicesOpened(watch, frame);
    return true;
  }
  if (frame.id.startsWith("pages:")) {
    const before = pages.preferences();
    let result = pages.receive(frame);
    for (const { threadId } of result?.movedBots ?? []) placed.delete(threadId);
    if (!pages.inline()) openBotOfChat(selection);
    watchBrowser();
    watchNotifications();
    watchLinked();
    if (before !== pages.preferences()) {
      const next = valuesOf(pages.preferences());
      const grouping = next["threads.sidebarGrouping"];
      const changed = grouping && grouping !== preferences["threads.sidebarGrouping"];
      const reflow =
        next["threads.projectOrder"] !== preferences["threads.projectOrder"] ||
        next["threads.separateWorking"] !== preferences["threads.separateWorking"];
      const developerTools = next["settings.developerTools"];
      if (
        typeof developerTools === "boolean" &&
        preferences["settings.developerTools"] !== developerTools
      ) {
        if (!developerTools) developer.disable();
        result = { ...result, developerTools };
      }
      preferences = next;
      if (changed && layout !== grouping) setLayout(grouping, false);
      else if (reflow) reindex();
    }
    if (iconsChanged()) reindex();
    initialWorkspace();
    if (pages.updates.takeQuit())
      return { ...(typeof result === "object" ? result : {}), quit: true };
    return result;
  }
  if (groupingKey && frame.id === groupingKey) {
    groupingKey = null;
    if (frame.error) {
      groupingError = rpc.reason(frame.error, "Couldn’t save sidebar grouping.");
      setLayout(preferences["threads.sidebarGrouping"], false);
    }
    return true;
  }
  if (existenceCheck && frame.id === existenceCheck) {
    existenceCheck = null;
    if (!frame.error && frame.result?.exists === false) return { deletedThread: selection };
    return;
  }
  if (projectsRefresh && frame.id === projectsRefresh) {
    projectsRefresh = null;
    if (!frame.error && !projectsList) listedProjects(frame);
    return true;
  }
  if (projectsList && frame.id === projectsList) {
    projectsList = null;
    listedProjects(frame);
    initialWorkspace();
    return true;
  }
  for (const edits of [projectEdits, groupEdits, threadEdits]) {
    for (const [id, edit] of edits) {
      if (!edit.key || edit.key !== frame.id) continue;
      const project = edits === projectEdits;
      const thread = edits === threadEdits;
      if (frame.error) {
        const message = rpc.interrupted(frame.error)
          ? project
            ? lostProjectEdit
            : thread
              ? lostThreadEdit
              : lostGroupEdit
          : rpc.reason(
              frame.error,
              project
                ? "Unable to change the project."
                : thread
                  ? "Unable to update the thread."
                  : "Unable to change the group.",
            );
        if (edit.from === "settings" && pages.projectAddError(message)) edits.delete(id);
        else edits.set(id, { title: edit.title, error: message });
        if (thread && placing?.threadId === id) {
          placing = null;
          reindex();
        }
      } else {
        edits.delete(id);
        if (project) {
          if (id === null) projectAdded(edit.from, frame.result.project);
          refreshProjects(true);
        }
      }
      return true;
    }
  }
  return false;
}

function sidebarInput(limit, rows) {
  const input = { activityFor: "bots" };
  if (limit) {
    input.olderSettledLimit = limit;
    for (const { section, settledAt } of rows) {
      if (section !== "settled" || !settledAt) continue;
      if (!input.settledSince || settledAt < input.settledSince) input.settledSince = settledAt;
    }
  }
  return input;
}

function subscribe(id = "1", limit = settledLimit) {
  const input = sidebarInput(limit, data.rows);
  return { id, method: "stream.subscribe", params: { id: "threads.sidebar", input } };
}

const hasOlder = ({ olderSettled }) => olderSettled.some((entry) => entry.count > 0);
const reachable = () => [...machines].filter(([, machine]) => !machine.away);

function moreSettled() {
  if (!connected) return;
  settledError = null;
  if (!paging && hasOlder(data)) {
    paging = subscribe("sidebar:" + ++serial, settledLimit + 25);
    outgoing.push(paging);
  }
  for (const [name, machine] of reachable()) {
    if (!machine.key || machine.paging || !hasOlder(machine)) continue;
    const limit = machine.settledLimit + 25;
    machine.paging = { id: watchSidebar(name, machine, limit), limit };
  }
}

function everyRow() {
  if (!machines.size) return data.rows;
  const here = new Set(data.rows.map((item) => item.threadId));
  return data.rows.concat(
    ...machines.values().map(({ rows }) => rows.filter((item) => !here.has(item.threadId))),
  );
}

function arranged(rows) {
  if (!placing) return rows;
  const at = rows.findIndex(({ threadId }) => threadId === placing.threadId);
  if (rows[at]?.orderKey !== placing.over) {
    placing = null;
    return rows;
  }
  return rows.toSpliced(at, 1, { ...rows[at], orderKey: placing.orderKey });
}

function reindex() {
  const together = projectsTogether();
  dressProjects(together);
  const listedRows = arranged(everyRow());
  const visibleRows =
    preferences["threads.separateWorking"] === false && layout === "by-status"
      ? listedRows.map((item) =>
          item.section === "working" ? { ...item, section: "active" } : item,
        )
      : listedRows;
  const [leaving, staying] = [true, false].map((left) =>
    visibleRows.filter((item) => deleting.has(item.threadId) === left),
  );
  snapshot = sidebar.indexSidebar(
    {
      ...data,
      rows: staying,
      projects: data.projects.concat(...machines.values().map((machine) => machine.projects)),
      olderSettled: data.olderSettled.concat(
        ...machines.values().map((machine) => machine.olderSettled),
      ),
      listedAs: new Map([...together].map(([id, [first]]) => [id, first.id])),
    },
    [],
    null,
    null,
    new Date().toISOString(),
  );
  for (const item of leaving) snapshot.threads.set(item.threadId, item);
  tellTitleFailures();
  if (layout !== "by-project" || !projects) return;
  const rows = new Map();
  for (const project of projects.values()) {
    snapshot.projectById.set(project.id, project);
    rows.set(project.id, []);
  }
  for (const [id, members] of snapshot.projectRows) rows.set(id, members);
  const order = preferences["threads.projectOrder"];
  if (!order) {
    snapshot.projectRows = rows;
    return;
  }
  const activity = new Map();
  if (order === "activity") {
    for (const item of listedRows) {
      const id = sidebar.projectOf(snapshot, item);
      if (item.updatedAt > (activity.get(id) ?? "")) activity.set(id, item.updatedAt);
    }
  }
  snapshot.projectRows = new Map(
    [...rows].toSorted(([a], [b]) => {
      const left = snapshot.projectById.get(a);
      const right = snapshot.projectById.get(b);
      if (left?.pinnedAt || right?.pinnedAt)
        return Number(!!right?.pinnedAt) - Number(!!left?.pinnedAt);
      if (order === "activity") {
        const x = activity.get(a) ?? "";
        const y = activity.get(b) ?? "";
        if (x !== y) return x > y ? -1 : 1;
      }
      const x = left?.title?.toLowerCase() ?? "";
      const y = right?.title?.toLowerCase() ?? "";
      return x === y ? 0 : x < y ? -1 : 1;
    }),
  );
}

function refreshProjects(invalidate = false) {
  if (!connected || (projectsList && !invalidate)) return;
  listError = null;
  projectsList = invoke("projects.list", {});
}

/** Lists the projects again while the ones known stay in use, for those an agent added. */
function rereadProjects() {
  if (connected && !projectsList) projectsRefresh = invoke("projects.list", {});
}

function setLayout(next, fromMenu = true) {
  if (layout === next) return;
  sidebar.closeGroup();
  layout = next;
  if (fromMenu && connected && preferences["threads.sidebarGrouping"]) {
    groupingError = null;
    groupingKey = invoke("settings.set", {
      id: "threads.sidebarGrouping",
      value: next,
      layer: "user",
    });
  }
  if (layout === "by-project" && fromMenu) refreshProjects();
  else revealProject = null;
  reindex();
  const current = snapshot.threads.get(selection);
  if (current) sidebar.revealThread(snapshot, current, layout);
}

function listed(project) {
  return projects?.get(project.id) === project;
}

function canPin(project) {
  return (
    connected &&
    listed(project) &&
    !projectsList &&
    !listError &&
    !projectEdits.get(project.id)?.key
  );
}

function canAddProject() {
  return connected && layout === "by-project" && !projectEdits.get(null)?.key && !revealProject;
}

function addProjectToDraft(trigger) {
  if (!connected || projectEdits.get(null)?.key) return;
  addingFrom = "draft";
  picker.open(trigger);
}

function projectAdded(from, project) {
  if (from === "settings") pages.projectAdded(project.id);
  else if (from === "sidebar") revealProject = project.id;
  else if (from === "draft") {
    projects?.set(project.id, project);
    select("new", project);
  }
}

function addProject(
  { folder, repository, project: created, commitError, error: pickerError },
  source,
) {
  const from = addingFrom;
  if (source !== connection || !connected || (from === "sidebar" && !canAddProject())) return;
  const title = "Add project";
  if (created) {
    projectEdits.delete(null);
    projectValidation = commitError ?? null;
    projectAdded(from, created);
    refreshProjects(true);
    return;
  }
  if (pickerError || !folder || folder !== folder.trim()) {
    projectEdits.delete(null);
    projectValidation = pickerError ?? "Choose a folder whose name doesn’t end in whitespace.";
    return;
  }
  projectValidation = null;
  projectEdits.delete(null);
  for (const project of projects?.values() ?? []) {
    if (project.workspaceRoot === folder && !repository) {
      projectAdded(from, project);
      return;
    }
  }
  const input = { folder, ...(repository ? { repository } : {}) };
  projectEdits.set(null, { title, from, key: invoke("projects.add", input) });
}

function pinProject(project, pinned) {
  if (!canPin(project)) return;
  projectEdits.set(project.id, {
    title: (pinned ? "Pin" : "Unpin") + " “" + project.title + "”",
    key: invoke("projects.update", { projectId: project.id, pinned }),
  });
}

function editGroup(group, name) {
  if (!connected || groupEdits.get(group.id)?.key || group.name === name) return;
  const title = (name === null ? "Ungroup" : "Rename") + " “" + group.name + "”";
  groupEdits.set(group.id, {
    title,
    key: invoke(
      "threads.editGroup",
      { groupId: group.id, name },
      everyRow().find((item) => item.group?.id === group.id)?.machine,
    ),
  });
}

function threadName(threadId) {
  const thread = snapshot.threads.get(threadId);
  return thread?.title ? "“" + thread.title + "”" : "Thread";
}

function tellTitleFailures() {
  for (const [threadId, before] of titlesAsked) {
    const failure = snapshot.threads.get(threadId)?.titleFailure;
    if (!failure || failure.requestId === before) continue;
    titlesAsked.delete(threadId);
    threadEdits.set(threadId, { title: threadName(threadId), error: failure.reason });
  }
}

function invokeThread(threadId, command, fields) {
  if (!connected || threadEdits.get(threadId)?.key) return;
  threadEdits.set(threadId, {
    title: threadName(threadId),
    key: invoke(command, { threadId, ...fields }),
  });
}

/** Moves a thread between the rows keyed `above` and `below`, listing it there at once. */
function placeThread(threadId, section, { above, below }) {
  if (placing || !connected || threadEdits.get(threadId)?.key) return;
  invokeThread(threadId, "threads.reorder", {
    section: section === "working" ? "active" : section,
    above,
    below,
  });
  placing = {
    threadId,
    over: snapshot.threads.get(threadId).orderKey,
    orderKey: (above ?? "").split(" ")[0] + "!",
  };
  reindex();
}

function disconnect() {
  connection++;
  if (groupingKey) {
    groupingKey = null;
    setLayout(preferences["threads.sidebarGrouping"], false);
  }
  existenceCheck = null;
  developer?.disconnect?.();
  picker.disconnect();
  pages.disconnect();
  outgoing.length = 0;
  projectsList = null;
  projectsRefresh = null;
  projectsReady = false;
  browserWatches.clear();
  deviceWatches.clear();
  notificationsWatch = null;
  linkedWatch = null;
  endings.clear();
  for (const machine of machines.values()) machine.key = machine.alerts = machine.paging = null;
  remote.clear();
  linkedSurfaces.clear();
  for (const edits of [projectEdits, groupEdits, threadEdits]) {
    const message =
      edits === projectEdits
        ? lostProjectEdit
        : edits === threadEdits
          ? lostThreadEdit
          : lostGroupEdit;
    for (const [id, edit] of edits)
      if (edit.key) edits.set(id, { title: edit.title, error: message });
  }
  revealProject = null;
  stream = "1";
  paging = null;
  settledError = null;
  connected = false;
  listError = null;
  projectValidation = null;
  sidebar.closeGroup();
  if (deleting.size || placing) {
    deleting.clear();
    placing = null;
    reindex();
  }
  for (const [id, entry] of deleteErrors) {
    if (!entry.active && !entry.folder) deleteErrors.delete(id);
  }
}

/** Opens what the last window had open. */
function reopen(saved) {
  if (typeof saved.selection === "string" && saved.selection) {
    if (typeof saved.machine === "string") placed.set(saved.selection, saved.machine);
    if (saved.selection === "new") {
      const projectId = saved.project ?? null;
      const groupId = saved.group ?? null;
      const left = drafts.get(saved.draft) ? saved.draft : drafts.left(projectId, groupId);
      openDraft(
        left ?? drafts.start({ projectId, groupId, detached: saved.draftDetached === true }),
      );
    } else selection = saved.selection;
  }
  pages.restore(saved);
}

function select(id, project, member, machine) {
  if (windowWatched && id && id !== "new" && !id.startsWith("draft:")) {
    notificationQueue.push({ kind: "dismissGroup", threadId: id });
  }
  if (openBotOfChat(id)) return;
  if (machine && !snapshot.threads.has(id)) placed.set(id, machine);
  pages.showThread();
  selectThread(id, project, member);
}

/** A bot's chat opens as the bot, wherever it was picked. */
function openBotOfChat(threadId) {
  const bot = pages.botOfChat(threadId);
  if (!bot) return false;
  if (selection === threadId) selectThread("new");
  pages.chooseBot(bot.id);
  return true;
}

function selectThread(id, project, member) {
  const draft = id.startsWith("draft:") ? id.slice(6) : null;
  const next = draft ? "new" : id;
  if (selection !== next) {
    offPage = null;
    existenceCheck = null;
  }
  if (draft) {
    if (selection !== "new" || drafts.current() !== draft) openDraft(draft);
  } else if (id === "new") {
    if (selection !== id || project || member || draftMember || !drafts.isEmpty(drafts.current()))
      startDraft(project, member);
  } else {
    placeDraft();
    drafts.leave();
    restoringProject = null;
    selection = id;
  }
  if (next === "new") refreshProjects();
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameValue(a[key], b[key])) return false;
  }
  return true;
}

function sameRowExceptUpdatedAt(a, b) {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key === "updatedAt") continue;
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

function update(entries, key, id, item) {
  const at = entries.findIndex((entry) => entry[key] === id);
  if (at < 0) {
    if (item) entries.push(item);
  } else if (item) entries[at] = item;
  else entries.splice(at, 1);
}

function toasts(draft, chrome, panel) {
  const items = [];
  items.push(...pages.toasts());
  if (error) {
    items.push({
      key: "kernel-error",
      tone: "error",
      title: "Connection error",
      message: error,
      dismiss: () => {
        error = null;
      },
    });
  }
  if (groupingError) {
    items.push({
      key: "grouping-error",
      tone: "error",
      title: "Sidebar grouping",
      message: groupingError,
      dismiss: () => {
        groupingError = null;
      },
    });
  }
  for (const id of drafts.discarded()) {
    items.push(
      undoToast({
        key: "discarded-" + id,
        title: "Draft discarded",
        undo: { key: "undo-" + id, draft: id, onPress: () => drafts.undo(id) },
        dismiss: () => drafts.forget(id),
      }),
    );
  }
  for (const [id, failure] of deleteErrors) {
    if (!failure.active || (!failure.folder && !failure.refused && snapshot.threads.has(id)))
      continue;
    const { branch, folder } = failure;
    items.push({
      key: "delete-error-" + id,
      tone: "error",
      title: folder ? "Thread deleted" : "Delete “" + failure.title + "”",
      message: folder ? "Couldn’t remove worktree " + (branch || folder) + "." : failure.error,
      action: folder
        ? openFolder({ folder }, [
            toastAction({ key: "delete-open-folder-" + id, title: "Open folder", onPress() {} }),
          ])
        : null,
      dismiss: () => deleteErrors.delete(id),
    });
  }
  function appendErrors(edits, prefix) {
    for (const [id, failure] of edits) {
      if (!failure.error) continue;
      items.push({
        key: prefix + "-" + (id ?? "add"),
        tone: "error",
        title: failure.title,
        message: failure.error,
        dismiss: () => edits.delete(id),
      });
    }
  }
  appendErrors(threadEdits, "thread-error");
  appendErrors(groupEdits, "group-error");
  appendErrors(projectEdits, "project-error");
  if (!draft && layout === "by-project" && listError) {
    items.push({
      key: "projects-error",
      tone: "error",
      title: "Projects",
      message: listError,
      action: {
        key: "projects-error-action",
        title: "Retry",
        disabled: !connected || projectsList,
        onPress: () => refreshProjects(true),
      },
      dismiss: () => {
        listError = null;
      },
    });
  }
  return windowOverlay({}, [
    toaster(items, {
      position: preferences["threads.toastPosition"],
      page: { x: panel.sidebarSize, width: chrome.width - panel.sidebarSize - 8 },
      above: ["composer", "island"],
    }),
  ]);
}

module.exports = {
  discardedDrafts: drafts.discarded,
  setRadius: require("./view").setRadius,
  setTypography: require("./view").setTypography,
  systemAppearance: pages.systemAppearance,
  /** Opens what an `unblock://` link the system handed the app names. */
  openLink(url) {
    const thread = /^unblock:\/\/thread\/([^#?/\s]+)/.exec(url)?.[1];
    if (thread) {
      pages.openInvitation(null);
      select(decodeURIComponent(thread));
    } else if (url.startsWith("unblock://pair?")) pages.openInvitation(url);
  },
  windowWatched(watched) {
    windowWatched = Boolean(watched);
    if (windowWatched && selection && selection !== "new") {
      notificationQueue.push({ kind: "dismissGroup", threadId: selection });
    }
  },
  drainNotifications() {
    return notificationQueue.splice(0);
  },
  restore(saved) {
    restoring = saved ?? {};
    drafts.restore(saved?.drafts);
    icons.restore(saved?.projectImages);
    panels.restore(saved);
  },
  session() {
    if (!connected || (!selection && !pages.inline())) return null;
    placeDraft();
    const project =
      selection === "new" ? (restoringProject ?? draftProject()?.id ?? null) : undefined;
    const group = selection === "new" ? draftMember?.group?.id : undefined;
    return JSON.stringify({
      selection,
      machine: machineOf(selection),
      project,
      group,
      draftDetached: (group && draftDetached) || undefined,
      draft: selection === "new" ? drafts.current() : undefined,
      drafts: drafts.snapshot(),
      projectImages: icons.snapshot(),
      ...panels.session(),
      ...pages.session(),
    });
  },
  /** What this window shows, for the next one to draw before the kernel answers. */
  remember() {
    if (!projectsReady || !pages.preferences().length) return null;
    return JSON.stringify({
      ...data,
      layout,
      offPage,
      listed: projects && [...projects.values()],
      machines: [...machines].map(
        ([name, { label: called, icon, rows, projects: theirs, repositories, olderSettled }]) => ({
          name,
          label: called,
          icon,
          rows,
          projects: theirs,
          repositories: [...(repositories ?? [])],
          olderSettled,
        }),
      ),
      pages: pages.remember(),
    });
  },
  /** Draws what the last window `saved`, and what it had open, until the kernel answers. */
  recall({
    layout: grouped,
    offPage: unlisted,
    listed: known,
    machines: linked,
    pages: around,
    ...rest
  }) {
    data = rest;
    layout = grouped;
    for (const { name, repositories, ...machine } of linked)
      machines.set(name, {
        olderSettled: [],
        settledLimit: 0,
        ...machine,
        repositories: new Map(repositories),
        images: new Map(),
      });
    pages.recall(around);
    preferences = valuesOf(pages.preferences());
    if (known) keepProjects(known);
    reindex();
    reopen(restoring);
    restoring = null;
    offPage = unlisted;
    return around.theme;
  },
  select,
  shortcuts: keymap.receive,
  takeCommand: keymap.take,
  deleted(id) {
    panels.remove(id);
    panels.closeSideChat(id);
    if (snapshot.threads.has(id)) {
      update(data.rows, "threadId", id);
      for (const { rows } of machines.values()) update(rows, "threadId", id);
      reindex();
    }
    if (selection !== id) return;
    selectThread("new", noProject);
    return drafts.current();
  },
  subscribe,
  drain: () =>
    (watchDevices(), pages.drain()).concat(
      outgoing.splice(0),
      picker.drain(),
      developer?.drain?.() ?? [],
    ),
  receive,
  patch(patches) {
    for (const [id, patch] of Object.entries(patches)) {
      if (patch.held !== undefined) {
        drafts.hold(id, patch.held);
        pages.followBotDrafts();
      }
      if (patch.sideChat && !panels.sideChatStarted(id, patch.sideChat))
        closeSideChat(id, patch.sideChat.chat);
      if (patch.opened?.parents && patch.opened.worktreePath)
        worktrees.set(id, { cwd: patch.opened.worktreePath, branch: patch.opened.branch });
      const host = patch.openPanel && id !== selection && panels.hostOf(id, selection);
      if (host) for (const request of [patch.openPanel].flat()) openPanel(host, request, id);
      if (patch.botThread) pages.botThread(id, patch.botThread);
      if (patch.botSent) pages.refreshBotActivity(id);
      if (patch.placed) placed.set(id, patch.placed);
      const machine = machineOf(id);
      if (patch.openThread) {
        const on = patch.openThreadOn;
        const { isHere, linkTo } = pages.machineIcons;
        const at = !on ? machine : isHere(on) ? undefined : linkTo(on);
        if (!on || at || isHere(on)) select(patch.openThread, undefined, undefined, at);
      }
      if (patch.openChange) pages.open("extensions", { change: patch.openChange });
      if (patch.openBot) pages.chooseBot(machine ? machine + "/" + patch.openBot : patch.openBot);
      if (patch.openPairChat) pages.openPairChat(patch.openPairChat);
      if (patch.openMachineSetup) pages.open("machines", { setup: true });
      if (patch.openSettings) pages.openSettings(patch.openSettings);
      if (patch.openProjectScripts) pages.openProjectScripts(patch.openProjectScripts);
      if (patch.openRoutine) pages.openRoutine(patch.openRoutine);
      if (patch.selectThread) select(id);
      if (patch.closeThreadMenu !== undefined) sidebar.closeThreadMenu(patch.closeThreadMenu);
      if (patch.renameThread) sidebar.startRenameThread(id);
      if (patch.customSnooze)
        snooze.ask({
          ...patch.customSnooze,
          snooze: (until) => invokeThread(id, "threads.snooze", { until }),
        });
      if (patch.renameGroup) {
        panels.setSidebar(true);
        sidebar.startRenameGroup(id, patch.renameGroup);
      }
      if (patch.titleAsked)
        titlesAsked.set(id, snapshot.threads.get(id)?.titleFailure?.requestId ?? null);
      if (patch.editError) threadEdits.set(id, { title: threadName(id), error: patch.editError });
      if (patch.linkedSurfaces) linkedSurfaces.set(id, patch.linkedSurfaces);
      if (patch.deleting !== undefined) {
        if (patch.deleting) deleting.add(id);
        else deleting.delete(id);
        reindex();
      }
      if (patch.deleteError) {
        const active = patch.deleteError.refused || !snapshot.threads.has(id);
        deleteErrors.set(id, { ...patch.deleteError, active });
      } else if (patch.deleteError === null && !deleteErrors.get(id)?.active) {
        deleteErrors.delete(id);
      }
    }
    if (selection === "new" && patches.new?.draftDetached !== undefined)
      draftDetached = patches.new.draftDetached;
    if (selection === "new" && patches.new?.draftProject !== undefined) {
      restoringProject = null;
      draftTarget = projects?.get(patches.new.draftProject) ?? noProject;
    }
    if (patches.new?.projectsOpened) rereadProjects();
    if (patches.new?.addProject) addProjectToDraft("draft-project");
    const opened = patches[selection]?.opened;
    if (opened && !snapshot.threads.has(selection)) {
      const machine = placed.get(selection);
      const thread = machine ? fromMachine(machine, opened) : opened;
      const project = snapshot.projectById.get(thread.projectId) ?? projects?.get(thread.projectId);
      offPage = {
        thread: { ...offPage?.thread, ...thread },
        project: project ?? offPage?.project,
      };
    }
    if (patches[selection]?.openHandoff && connected) pages.open("handoff");
    if (patches[selection]?.panelTitle) panels.title(selection, patches[selection].panelTitle);
    const target = patches[selection]?.openPanel;
    if (target && connected && (snapshot.threads.has(selection) || offPage)) {
      const requests = Array.isArray(target) ? target : [target];
      for (const request of requests) openPanel(selection, request);
    }
  },
  spaceOpenFailed() {
    pages.spaceManager.openFailed();
  },
  rejected(reason) {
    disconnect();
    error = reason;
  },
  offline() {
    disconnect();
    error = null;
  },
  sidebar(frame) {
    if (paging && frame.id === paging.id) {
      if (!frame.chunk) {
        paging = null;
        settledError = rpc.reason(frame.error, "Couldn’t load older threads.");
        return;
      }
      if (frame.result[0]?.item.kind !== "snapshot") return;
      outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: stream } });
      stream = paging.id;
      settledLimit = paging.params.input.olderSettledLimit;
      paging = null;
    } else if (frame.id != null && frame.id !== stream) return;
    if (!frame.chunk) {
      disconnect();
      error = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Thread list unavailable. Reopen the app to reconnect.");
      return;
    }
    let changedProjects = false;
    let checkSelection = false;
    let visibleChange = false;
    for (const { item } of frame.result) {
      switch (item.kind) {
        case "snapshot": {
          visibleChange = true;
          data = item;
          pages.botActivity(undefined, item.activity);
          checkSelection = true;
          error = null;
          const present = new Set(data.rows.map((t) => t.threadId));
          for (const [id, entry] of deleteErrors) {
            if (entry.active) continue;
            if (!present.has(id)) {
              if (entry.folder) entry.active = true;
              else deleteErrors.delete(id);
            }
          }
          if (!connected) {
            connected = true;
            pages.followBots();
            outgoing.push(pages.watchSettings());
            refreshProjects();
          }
          break;
        }
        case "activity":
          pages.botActivity(undefined, item.activity);
          visibleChange = true;
          break;
        case "row.updated": {
          const prev = data.rows.find((entry) => entry.threadId === item.row.threadId);
          if (
            prev &&
            prev.working &&
            item.row.working &&
            sameRowExceptUpdatedAt(prev, item.row) &&
            !deleteErrors.has(item.row.threadId) &&
            !restoring
          ) {
            prev.updatedAt = item.row.updatedAt;
            break;
          }
          visibleChange = true;
          if (selection !== item.row.threadId) linkedSurfaces.delete(item.row.threadId);
          update(data.rows, "threadId", item.row.threadId, item.row);
          const failure = deleteErrors.get(item.row.threadId);
          if (failure && !failure.active && !failure.folder) deleteErrors.delete(item.row.threadId);
          break;
        }
        case "row.removed":
          visibleChange = true;
          deleting.delete(item.threadId);
          linkedSurfaces.delete(item.threadId);
          update(data.rows, "threadId", item.threadId);
          if (selection !== item.threadId) panels.remove(item.threadId);
          if (deleteErrors.has(item.threadId)) deleteErrors.get(item.threadId).active = true;
          if (selection === item.threadId) checkSelection = true;
          break;
        case "project.updated":
          visibleChange = true;
          changedProjects = true;
          update(data.projects, "id", item.project.id, item.project);
          break;
        case "project.removed":
          visibleChange = true;
          changedProjects = true;
          update(data.projects, "id", item.projectId);
          break;
        case "olderSettled":
          visibleChange = true;
          data.olderSettled = item.olderSettled;
          break;
      }
    }
    if (!visibleChange && !restoring) return { sameStructure: true };
    if (selection === "new" && draftMember) {
      const member = data.rows.find((item) => item.group?.id === draftMember.group.id);
      if (member && member.group.name !== draftMember.group.name)
        draftMember = { ...draftMember, group: member.group };
    }
    const previous = snapshot.threads.get(selection);
    const previousProject = snapshot.projectById.get(previous?.projectId);
    if (changedProjects) refreshProjects(true);
    reindex();
    if (restoring && connected) {
      const saved =
        selection || pages.inline()
          ? { canStartSpaces: restoring.canStartSpaces, linkedBots: restoring.linkedBots }
          : restoring;
      restoring = null;
      reopen(saved);
    }
    selection ??= snapshot.threads.keys().next().value;
    const current = snapshot.threads.get(selection);
    if (current) {
      offPage = null;
      existenceCheck = null;
    } else if (checkSelection && selection && selection !== "new") {
      if (previous) offPage = { thread: previous, project: previousProject };
      if (!existenceCheck && !placed.has(selection))
        existenceCheck = invoke("threads.exists", { threadId: selection });
    }
    if (
      current &&
      (current.section !== previous?.section || current.group?.id !== previous?.group?.id)
    )
      sidebar.revealThread(snapshot, current, layout);
  },
  adjacentRow(id, direction) {
    return sidebar.adjacentRow(snapshot, id, direction);
  },
  popupMenu: (view, entries) => require("./view").popupMenu(entries),
  overlay(view, id) {
    return connected ? sidebar.overlay(snapshot, id) : null;
  },
  render(view, chrome) {
    const known = snapshot.threads.get(selection) ?? offPage?.thread;
    if (known && !known.machine) last = known;
    const draft = selection === "new";
    const thread =
      known ??
      (selection && !draft
        ? { threadId: selection, title: "New thread", machine: placed.get(selection) }
        : null);
    const project =
      projects?.get(thread?.projectId) ??
      snapshot.projectById.get(thread?.projectId) ??
      offPage?.project;
    const draftInput = draft
      ? {
          draftVersion,
          draftDetached,
          draftId: drafts.current(),
          draftProjectId: restoringProject ?? draftProject()?.id ?? noProject.id,
          defaultModel: preferences["threads.defaultModel"],
          fallbackModel: preferences["threads.fallbackModel"],
          defaultPermissions: preferences["threads.defaultPermissions"],
          defaultWorkspace: preferences["threads.defaultWorkspace"],
          project: draftProject(),
          group: draftMember?.group,
          projects: projects ? [...projects.values()] : null,
          placement: preferences["threads.placement"],
          projectReady: connected && !projectsList && !listError && !!projects,
          projectError: listError,
        }
      : null;
    const source = connection;
    const inline = pages.inline();
    const linked = known ? linkedSurfaces.get(known.threadId) : null;
    const hasPullRequest = linked ? linked.hasPullRequest : Boolean(known?.pullRequest);
    const hasLinkedItems = linked ? linked.hasLinkedItems : Boolean(known?.issues?.length);
    const contentThread = thread
      ? {
          threadId: thread.threadId,
          projectId: thread.projectId,
          noProject: thread.noProject,
          empty: thread.empty,
          title: thread.title,
          machine: thread.machine,
          machineIcon: thread.machine
            ? pages.machineIcons.linked(thread.machine)
            : pages.machineIcons.here(),
          away: machines.get(thread.machine)?.away,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          modelSelection: thread.modelSelection,
          providerInstanceId: thread.providerInstanceId,
          runtimeMode: thread.runtimeMode,
          settledAt: thread.settledAt,
          move: thread.move,
        }
      : null;
    const conversation = {
      thread: contentThread,
      room: { width: stepped(chrome.width), height: stepped(chrome.height) },
      connected,
      cwd: thread?.worktreePath ?? project?.workspaceRoot,
      hiddenModels: preferences["threads.hiddenModels"],
      modelPresets: preferences["threads.modelPresets"],
      hasSpacePresets: pages.localSetting("threads.modelPresets")?.layer === "space",
      modelOrder: preferences["threads.modelOrder"],
      defaultModel: project?.defaultModelSelection ?? preferences["threads.defaultModel"],
      fallbackModel: preferences["threads.fallbackModel"],
      browser: pages.enabled("browser"),
      machines: [...machines.keys()],
      machineLabels: Object.fromEntries([...machines].map(([name, each]) => [name, each.label])),
      machineIcons: {
        here: pages.machineIcons.here(),
        ...Object.fromEntries([...machines].map(([name, each]) => [name, each.icon])),
      },
      machinesAway: [...machines].flatMap(([name, each]) => (each.away ? [name] : [])),
      computers: pages.computers([...machines]),
    };
    snapshot.drafts = drafts.list().map(({ id, projectId, title }) => ({
      key: "draft:" + id,
      id,
      title,
      project: projects?.get(projectId) ?? snapshot.projectById.get(projectId) ?? noProject,
    }));
    snapshot.unsent = drafts.unsent(snapshot.threads, selection);
    const above = known?.parents?.findLast(({ threadId }) => snapshot.threads.has(threadId));
    const selectedRow = inline
      ? null
      : draft
        ? "draft:" + drafts.current()
        : (above?.threadId ?? selection);
    pages.beginViews();
    panels.contribute(pages.viewPanels());
    if (!pages.enabled("browser")) panels.closeTabs((tab) => tab.kind === "browser");
    const panel = panels.layout(inline ? null : known, project, chrome, {
      bot: pages.selectedBot() && { draw: pages.botInspector },
      drawView: pages.drawViewPanel,
      connected,
      terminal: pages.enabled("terminal"),
      browser: pages.enabled("browser"),
      device: pages.enabled("device"),
      projects: projects ? [...projects.values()] : [],
      hasPullRequest,
      hasLinkedItems,
      sideChats: known?.sideChats,
      conversation,
      preferences,
      onEndTerminal: endTerminal,
      onCloseTab(threadId, closed) {
        if (connected && closed?.kind === "browser" && closed.browserTabId) {
          const input = { threadId, tabId: closed.browserTabId };
          invoke("browser.close", input, machineOf(threadId));
        }
        if (closed?.kind === "side-chat" && closed.side?.chat)
          closeSideChat(threadId, closed.side.chat);
      },
    });
    const headerEnd = panel.toggleButton && !panel.visible ? panels.toggleInset : 12;
    const target = !projectsList && panel.sidebar && layout === "by-project" ? revealProject : null;
    if (target) revealProject = null;
    snapshot.activePanel = panel.active;
    snapshot.hints = chrome.hints;
    snapshot.machineIcon = pages.machineIcons.here();
    snapshot.snoozePresets = preferences["threads.snoozePresets"];
    snapshot.spaces = pages.spaceManager.switcher();
    snapshot.live = {
      discardDraft,
      testKernel: chrome.testKernel,
      projects,
      projectsReady,
      currentProject: known ? (known.noProject ? null : known.projectId) : draftProject()?.id,
      openPanel: known ? (panelTarget) => openPanel(known.threadId, panelTarget) : undefined,
      hasPullRequest,
      hasLinkedItems,
      renameThread: known ? () => sidebar.startRenameThread(known.threadId) : undefined,
      notice: feedback("project-error", projectValidation, {
        title: "Add project",
        dismiss: () => {
          projectValidation = null;
        },
      }),
      pages,
      addProject: canAddProject()
        ? () => {
            addingFrom = "sidebar";
            picker.open();
          }
        : undefined,
      addProjectFromSettings: () => {
        if (!connected || projectEdits.get(null)?.key) return;
        addingFrom = "settings";
        picker.open("projects-add");
      },
      addProjectFromPalette: () => addProjectToDraft("search"),
      addProjectFromPage: (trigger) => {
        if (!connected || projectEdits.get(null)?.key) return;
        addingFrom = "page";
        picker.open(trigger);
      },
      projectsChanged: () => refreshProjects(true),
      rereadProjects,
      revealProject: target,
      connection,
      error,
      connected,
      editGroup,
      groupEdits,
      invokeThread,
      placeThread,
      placing: !!placing,
      threadEdits,
      moreSettled,
      hasOlder: [data, ...reachable().map(([, machine]) => machine)].some(hasOlder),
      paging: !!paging || reachable().some(([, machine]) => machine.paging),
      settledError,
      listed,
      canPin,
      pinProject,
    };
    if (chrome.devtools) {
      developer.beginRender();
      const allRows = data.rows ?? [];
      const currentSpaceInfo =
        snapshot.spaces?.spaces?.find((s) => s.current || s.id === snapshot.spaces?.current) ??
        null;
      const activeModel = draft
        ? (preferences["threads.defaultModel"] ?? null)
        : (thread?.modelSelection ?? null);
      snapshot.devtools = {
        telemetry: chrome.devtools ?? null,
        chrome: { width: chrome.width, height: chrome.height },
        state: {
          selection: selection ?? null,
          threadId: draft ? null : (thread?.threadId ?? null),
          title: draft ? "New thread" : (thread?.title ?? null),
          draft,
          activePage: pages.active() ?? null,
          projectId: project?.id ?? null,
          projectTitle: project?.title ?? null,
          cwd: thread?.worktreePath ?? project?.workspaceRoot ?? null,
          provider: activeModel?.instanceId ?? thread?.providerInstanceId ?? null,
          model: activeModel?.model ?? null,
          layout,
          panelActive: panel.active ?? null,
          totalThreads: allRows.length,
          workingCount: allRows.filter((item) => item.working).length,
          needsYouCount: allRows.filter((item) => item.needsYou).length,
          unreadCount: allRows.filter((item) => item.unread).length,
          sectionCounts: {
            pinned: snapshot.bySection.get("pinned")?.length ?? 0,
            active: snapshot.bySection.get("active")?.length ?? 0,
            snoozed: snapshot.bySection.get("snoozed")?.length ?? 0,
            settled: snapshot.bySection.get("settled")?.length ?? 0,
          },
          projectCount: projects ? projects.size : snapshot.projects.length,
          space: currentSpaceInfo ? { id: currentSpaceInfo.id, name: currentSpaceInfo.name } : null,
        },
      };
    } else snapshot.devtools = null;
    const left = view.Memo(
      "sidebar-around-page",
      [
        chrome.aroundPage,
        chrome.hints.join(),
        chrome.width,
        chrome.height,
        panel.sidebar,
        panel.sidebarWidth,
        pages.inboxUnread(),
        pages.workflowsWaiting(),
        pages.syncChoices(),
        pages.agentUpdates.version(),
      ],
      () =>
        col({ h: "full", shrink: false }, [
          sidebar.render(
            snapshot,
            panel.sidebar,
            layout,
            selectedRow,
            select,
            chrome.height - 16,
            view.reducedMotion,
            setLayout,
            undefined,
            panel.sidebarWidth,
          ),
        ]),
    );
    const page = pages.render(
      {
        ...chrome,
        memo: view.Memo,
        headerInset: panel.headerInset,
        headerEnd,
        panelShown: panel.visible,
        pageWidth: chrome.width - panel.sidebarSize - 8,
        room: conversation.room,
        /** Whether each linked machine answers this one, by its link, once that is known. */
        linksAnswering: new Map(
          [...machines].flatMap(([name, { away }]) =>
            away === undefined ? [] : [[name, away === null]],
          ),
        ),
      },
      select,
      known,
    );
    const headerThread = known
      ? {
          threadId: known.threadId,
          projectId: known.projectId,
          noProject: known.noProject,
          title: known.title,
          machine: known.machine,
          machineLabel: known.machineLabel,
          machineIcon: contentThread.machineIcon,
          section: known.section,
          needsYou: known.needsYou,
          unread: known.unread,
          working: known.working,
          branch: known.branch,
          worktreePath: known.worktreePath,
          move: known.move,
          sideChats: known.sideChats,
          group: known.group,
          modelSelection: known.modelSelection,
          unlisted: !snapshot.threads.has(known.threadId),
          parent: parentOf(known),
        }
      : null;
    const drawing = panels.frame(
      panel,
      left,
      inline
        ? [page]
        : [
            windowDrag([
              pageHeader(
                {
                  key: "page-header",
                  inset: panel.headerInset,
                  pr: headerEnd,
                  gap: 10,
                },
                [
                  selection
                    ? slot({
                        name: "thread.header",
                        id: "header-" + selection,
                        input: {
                          thread: headerThread,
                          groups:
                            headerThread && !headerThread.unlisted
                              ? sidebar.groupsFor(snapshot, headerThread)
                              : null,
                          selected: selection,
                          panel: panel.active,
                          project,
                          terminal: pages.enabled("terminal"),
                          browser: pages.enabled("browser"),
                          device: pages.enabled("device"),
                          snoozePresets: snapshot.snoozePresets,
                          ...draftInput,
                          ...(draft && {
                            room: {
                              width: stepped(chrome.width - panel.sidebarSize - 8),
                              height: conversation.room.height,
                            },
                            machines: conversation.machines,
                            machineLabels: conversation.machineLabels,
                            machineIcons: conversation.machineIcons,
                          }),
                          compact: panel.compact || chrome.width - panel.sidebarSize - 16 < 520,
                          connected,
                        },
                      })
                    : label("Threads", "card", {
                        exit: "none",
                        truncate: true,
                        minW: 0,
                        grow: 1,
                      }),
                ],
              ),
            ]),
            divider(),
            thread || draft
              ? motion({ key: "thread-body", w: "full", grow: 1, minH: 0 }, [
                  slot({
                    name: "thread.content",
                    id: "thread-" + selection,
                    input: {
                      ...conversation,
                      panel: panel.active,
                      floating: known && connected ? panels.floating(known.threadId) : null,
                      draft,
                      source: draft ? (draftMember ?? last) : null,
                      ...draftInput,
                    },
                  }),
                ])
              : connected
                ? emptyState({ symbol: "comment", title: "No threads yet" })
                : box({ grow: 1 }),
          ],
      pages.overlay(chrome),
      pages.dialog({ ...chrome, memo: view.Memo }),
      sidebar.navigation(snapshot, selectedRow, select),
      picker.render(chrome, (answer) => addProject(answer, source), pages.syncOffers()),
      snooze.dialog({
        connected,
        editOptions: () => pages.openSettings("threads", undefined, "threads.snoozePresets"),
      }),
      toasts(draft, chrome, panel),
    );
    pages.settleViews();
    return drawing;
  },
  perfHud(_view, devtools) {
    return developer?.hud?.(devtools) ?? null;
  },
  devtoolsLive() {
    return (developer?.hudVisible?.() ? 1 : 0) | (developer?.menuPerfVisible?.() ? 2 : 0);
  },
};
