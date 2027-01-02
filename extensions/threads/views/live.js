const remote = require("./remote");
const rpc = require("./rpc");
const {
  box,
  button,
  col,
  emptyState,
  feedback,
  fileKind,
  keymap,
  measured,
  motion,
  noProject,
} = require("./view");
const timeline = require("./thread");
const checkpoints = require("./checkpoints");
const queue = require("./queue");
const { createWaiting, linkOf, ownId } = require("./bot-waiting");
const createBotMoving = require("./bot-moving");
const queuedEdit = require("./queued-edit");
const requestCard = require("./request");
const header = require("./header");
const context = require("./context");
const threadRow = require("./line");
const threadPreview = require("./preview");
const commits = require("./commit");
const changesOf = require("./changes");
const diff = require("./diff");
const checkout = require("./checkout");
const session = require("./session");
const pullRequestSession = require("./pull-request-live");
const browserSession = require("./browser-session");
const browserFloat = require("./browser-float");
const deviceSession = require("./device-session");
const linkedView = require("./linked");
const avatars = require("./avatars");
const issueView = require("./issue");
const subagentsView = require("./subagents");
const events = require("./events");
const galleryView = require("./gallery");
const galleryLists = require("./gallery-lists");
const contextView = require("./context-tab");
const edits = new Map();
const references = require("./references");
const attachments = require("./attachments");
const pageNotes = require("./page-notes");
const secrets = require("./secrets");
const { machineSymbol, machineTitle, orderProviders, visibleProviders } = require("./pickers");
const { resolveNewThreadModelSelection } = require("./usage-limits");
let serial = 1;
const outgoing = [];
let active;
let meter;
let selectedThread;
let deletion;
let ctxDeletion;
let ctxMeta;
let pendingFind;
let details;
let find;
let older;
let machine;
let folderApps;
let comparison;
/** The comparison whose checkout is followed. */
let watched;
let reader;
let terminal;
let pullRequest;
let browser;
/** The page that floats over the thread, and how large the thread and its composer are. */
let float = null;
const around = { thread: null, composer: null };
let device;
let linked;
let media = null;
/** What the Context tab read of what fills the thread's context, while the thread is open. */
let filling = null;
let previewed = null;
let room = { width: 820, height: 480 };
let jump = null;
let issue;
let stream;
let streamRevision = 0;
let drawnThread = null;
let loaded = false;
let items = new Map();
const decisions = new Map();
const runtimeRequests = new Map();
const messages = new Map();
const providerSessions = new Map();
/** The commands and subagents each provider thread left running, by its id. */
const background = new Map();
/** The subagents of the open thread, by the task's id. */
/** The subagents under the open thread, and those the thread itself works as. */
const subagents = new Map();
const worksAs = new Map();
/** The threads above the open one, and the read that brings them with its ended subagents. */
let family = null;
const checkpointStore = checkpoints.createStore();
let rollbackDialog = null;
let rollbackNotice = null;
let rewinding = null;
let requestedTurnDiff = null;
const occupiedThreads = new Set();
const emptyThreads = new Set();
let run;
const runs = new Map();
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const LIVE_SESSION_STATUSES = new Set(["ready", "running", "waiting"]);
const STARTUP_STEPS = {
  plugins: (name) => "Loading " + name + " plugins",
  mcp: (name) => "Starting " + name + " MCP servers",
  hooks: (name) => "Loading " + name + " hooks",
  skills: (name) => "Loading " + name + " rules and skills",
  resume: (name) => "Resuming " + name + " session",
  connecting: (name) => "Connecting to " + name,
};
const QUEUE_COMMANDS = new Set([
  "threads.editQueued",
  "threads.moveQueued",
  "threads.cancelQueued",
  "threads.startQueued",
  "threads.steerQueued",
]);
const STARTS = new Set(["threads.create", "threads.place"]);
const SENDS = new Set(["threads.send", "bots.send", "bots.enqueue"]);
const pendings = new Map();
/** The side chats this view is starting, by the request of each. */
const sideStarts = new Map();
let awaitingRun;
let activeBot;
let drawnAnswered = false;
let buildingIssue = null;
let loadError;
const commandErrors = new Map();
const unknownOutcome = "Connection lost. Check the thread before trying again.";
const recoveries = new Map();
/** Lost sends still being settled, or refused, that a newer send took the recovery's place of. */
const overtaken = [];
const RESENDS_MOST = 2;
const LOCATED_MOST = 500;
const kept = new Map();
const KEPT_THREADS_MOST = 8;
/** The most of a thread's latest items, as JSON, that the next window draws before the kernel answers. */
const REMEMBERED_MOST = 200_000;
/** The thread the last window had open, until this one draws it. */
let recalled = null;
/** How many of them the kernel still sends, so each opens as it is now, and how much of one waits. */
const FOLLOWED_MOST = 4;
const MISSED_MOST = 1000;
/** How long after a thread reopens its first updates are what it missed, not something new. */
const CATCH_UP_MS = 1000;
/** How often the tab counts down to when the prompt cache expires. */
const CONTEXT_TICK_MS = 30_000;
let reopenedAt = 0;
let sequence;
const fallbackDismissed = new Set();
const ACCESS_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const draftChoices = new Map();
let draftFallbackDismissed = false;
let draftFallbackVersion;
let draftFallbackKey;
let modelChoice;
const nextModels = new Map();
let created;
const submissions = new Map();
let activeDraft;
let draftGroup;
let draftId = "new";
const discarded = new Map();
const told = new Map();
let catalog;
let catalogPending = false;
let catalogError;
let agentChanges = null;
let providers = [];
const presetCalls = new Map();
let pendingPresets = null;
let seenModelPresets = null;

/** The machine each thread that isn't on this one runs on. */
const placed = new Map();
/** What each linked machine calls itself, by its link's name. */
const linkLabels = new Map();
const labelOf = (link) => linkLabels.get(link) ?? link;
/** Threads whose machine can't be reached for now, with why. */
const away = new Map();
/** The agents of each linked machine a thread was opened on. */
const catalogs = new Map();
let placing = null;

function call(method, id, input, after, target = placed.get(input?.threadId)) {
  const key = String(++serial);
  outgoing.push(
    remote.to(target, {
      id: key,
      method,
      params: { id, input, ...(after != null && { after }) },
    }),
  );
  return key;
}

/** `call` for what belongs to `threadId` but names a folder or a file instead. */
function callFor(threadId) {
  const target = placed.get(threadId);
  return target ? (method, id, input, after) => call(method, id, input, after, target) : call;
}

/** Where `threadId` runs, for what its composer can point at. A bot's takes no commands. */
function placeOf(threadId, folder, modelSelection, commands, shown) {
  const ask = callFor(threadId);
  return {
    threadId,
    ...(shown && {
      tags: {
        presets: resolvePresets(shown),
        providers: () => agentsOf(threadId),
        machines: {
          names: shown.machines ?? [],
          labels: shown.machineLabels,
          icons: shown.machineIcons,
          away: shown.machinesAway,
        },
      },
    }),
    machine: placed.get(threadId),
    folder,
    instanceId: modelSelection?.instanceId,
    commands: commands && [...commands, "model"],
    ask: (id, input) => ask("command.invoke", id, input),
    watch(id, input) {
      const key = ask("stream.subscribe", id, input);
      return { key, stop: () => interrupt(key) };
    },
  };
}

/** The agents where `threadId` runs. */
function agentsOf(threadId) {
  const target = placed.get(threadId);
  if (!target) return providers;
  let known = catalogs.get(target);
  if (!known) {
    known = { providers: [] };
    known.key = call("command.invoke", "threads.providers", {}, undefined, target);
    catalogs.set(target, known);
  }
  return known.providers;
}

function rereadLinkedAgents(threadId) {
  const target = placed.get(threadId);
  const known = catalogs.get(target);
  if (known && !known.key)
    known.key = call("command.invoke", "threads.providers", {}, undefined, target);
}

function command(id, input, text, rollback, threadId = input.threadId ?? "new", target) {
  if (pendings.has(threadId)) return;
  commandErrors.delete(threadId);
  pendings.set(threadId, {
    key: call("command.invoke", id, input, undefined, target),
    id,
    input,
    text,
    model: input.modelSelection,
    rollback,
  });
}

/** The answers to agents that asked for a secret, by their call. */
const answering = new Map();
const KEY_LOST = "The key wasn’t saved. Paste it again.";
/** Requests this window answered, until the thread says so itself. */
const answered = new Set();

/** Puts a pasted key in a file where `threadId` runs, for its message to name, or refuses it. */
const keepSecret = (threadId, reachable, composer) => (secret) => {
  if (!reachable) {
    const reason = "The key wasn’t pasted. Try again once this thread is connected.";
    return commandErrors.set(threadId, { reason });
  }
  const key = callFor(threadId)("command.invoke", "threads.keepSecret", {
    name: secret.name,
    value: secret.value,
  });
  secrets.keeping.set(key, { threadId, composer, ...secret });
};

/** What the text field `composer` of `threadId` does with the keys pasted in it. */
const pastesKeys = (threadId, reachable, composer) => ({
  keepSecret: keepSecret(threadId, reachable, composer),
  keepingSecret: secrets.loose(composer).length > 0,
  nameSecrets: (text, at = 0) => secrets.withPending(text, at, secrets.loose(composer)),
});

function secretCard(threadId, unavailable) {
  const item = unavailable ? null : secrets.pending([...items.values()], activeRun());
  if (!item || answered.has(item.id) || [...answering.values()].includes(item.id)) return null;
  return secrets.card(item, (value) => {
    const input = { threadId, requestId: item.id, ...(value === undefined ? {} : { value }) };
    answering.set(callFor(threadId)("command.invoke", "threads.answerSecret", input), item.id);
  });
}

function receiveSecret(frame) {
  const pasted = secrets.keeping.get(frame.id);
  const asked = answering.get(frame.id);
  const reason = frame.error ? rpc.reason(frame.error, KEY_LOST) : null;
  if (pasted) return settleSecret(frame.id, reason, frame.result?.file);
  answering.delete(frame.id);
  if (reason) commandErrors.set(active, { reason });
  else answered.add(asked);
}

/** Names the pasted key that is now in `file` in its message or, unsent, in its composer. */
function settleSecret(id, reason, file) {
  const link = reason ? null : secrets.format(secrets.keeping.get(id).name, file);
  const { key, result } = secrets.placed(id, link, reason);
  if (!key) return result;
  if (!link) return void commandErrors.set(key.threadId, { reason });
  timeline.keptSecret(key.threadId, link, key.value);
  const edit = queuedEdit.of(key.threadId);
  if (edit?.field === key.composer) edit.text += link;
  return { citeIn: key.composer, text: link };
}

function sameModel(a, b) {
  if (!a || !b || a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const left = a.options ?? [];
  const right = b.options ?? [];
  return (
    left.length === right.length &&
    left.every(({ id, value }) => right.some((o) => o.id === id && o.value === value))
  );
}

function chooseModel(modelSelection) {
  nextModels.delete(active);
  modelChoice = modelSelection;
  command("threads.setModel", { threadId: active, modelSelection });
}

function keepThread() {
  if (!active || !loaded || sequence == null) return;
  kept.delete(active);
  kept.set(active, {
    sequence,
    items,
    older,
    run,
    meter,
    selectedThread,
    decisions: [...decisions],
    runtimeRequests: [...runtimeRequests],
    messages: [...messages],
    providerSessions: [...providerSessions],
    background: [...background],
    subagents: [...subagents],
    worksAs: [...worksAs],
    parents: family?.parents,
    runs: [...runs],
    checkpointScopes: [...checkpointStore.scopes.values()],
    checkpoints: [...checkpointStore.checkpoints.values()],
    files: media?.files,
    stream,
    missed: [],
  });
  stream = null;
  for (const thread of [...kept.values()].slice(0, -FOLLOWED_MOST)) unfollow(thread);
  if (kept.size > KEPT_THREADS_MOST) kept.delete(kept.keys().next().value);
}

function unfollow(thread) {
  if (thread.stream) interrupt(thread.stream);
  thread.stream = null;
  thread.missed = [];
}

function forget(threadId) {
  if (kept.has(threadId)) unfollow(kept.get(threadId));
  kept.delete(threadId);
}

/** Holds what `thread` misses while another is shown. */
function miss(thread, { chunk, result }) {
  if (!chunk) thread.stream = null;
  for (const entry of chunk ? result : []) {
    const last = thread.missed.at(-1);
    const { item } = entry;
    if (item.kind === "text-delta" && continues(last?.item, item)) {
      const joined = { ...item, offset: last.item.offset, chunk: last.item.chunk + item.chunk };
      thread.missed[thread.missed.length - 1] = { ...entry, item: joined };
    } else thread.missed.push(entry);
  }
  const deleted = thread.missed.some(({ item }) => item.event?.type === "thread.deleted");
  if (!chunk || deleted || thread.missed.length > MISSED_MOST) unfollow(thread);
}

const continues = (last, next) =>
  last?.kind === "text-delta" &&
  last.target === next.target &&
  last.id === next.id &&
  !last.live === !next.live &&
  !last.done &&
  last.offset + last.chunk.length === next.offset;

function restoreThread(threadId) {
  const thread = kept.get(threadId);
  if (!thread) return null;
  kept.delete(threadId);
  for (const [map, entries] of [
    [decisions, thread.decisions],
    [runtimeRequests, thread.runtimeRequests],
    [messages, thread.messages],
    [providerSessions, thread.providerSessions],
    [background, thread.background],
    [subagents, thread.subagents],
    [worksAs, thread.worksAs],
    [runs, thread.runs],
  ])
    for (const [id, value] of entries) map.set(id, value);
  if (thread.parents) family = { parents: thread.parents };
  checkpointStore.loadSnapshot(thread);
  ({ sequence, items, older, run, meter, selectedThread } = thread);
  if (older) older.key = null;
  if (thread.files) {
    const located = [...thread.files].filter(([, file]) => file);
    media = { ...newMedia(), files: new Map(located), asked: new Set(located.map(([id]) => id)) };
  }
  loaded = true;
  stream = thread.stream;
  for (const { item, sequence: at } of thread.missed) {
    if (stream !== thread.stream) return null;
    if (at != null) sequence = at;
    apply(item);
  }
  announceThread();
  refresh();
  return sequence;
}

function resetThread(threadId) {
  find = null;
  backgroundWork.close();
  const resume = threadId && threadId === active;
  if (!resume) {
    keepThread();
    items = new Map();
    older = null;
    decisions.clear();
    runtimeRequests.clear();
    messages.clear();
    providerSessions.clear();
    background.clear();
    subagents.clear();
    worksAs.clear();
    family = null;
    runs.clear();
    run = meter = selectedThread = null;
    checkpointStore.clear();
    rollbackDialog = null;
    rollbackNotice = null;
    rewinding = null;
    requestedTurnDiff = null;
  } else {
    if (older) older.key = null;
    if (family) family.key = null;
  }
  if (stream) interrupt(stream);
  stream = null;
  sequence = null;
  active = threadId;
  deletion = null;
  header.reset();
  media = resume && media ? { ...newMedia(), files: media.files } : null;
  leaveContext();
  filling = resume && filling ? { ...filling, key: null, open: false } : null;
  jump = null;
  modelChoice = null;
  awaitingRun = null;
  loaded = false;
  loadError = null;
  if (!resume || !recoveries.get(activeBot ?? threadId)?.preview) refresh();
}

function interrupt(requestId) {
  outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId } });
}

const changeCards = require("./change-card")({
  subscribe: (id, input) => call("stream.subscribe", id, input),
  watch() {
    const id = String(++serial);
    outgoing.push({ id, method: "extension.watch" });
    return id;
  },
  invoke: (id, input) => call("command.invoke", id, input),
  changed: timeline.setChanges,
  open: (change) => timeline.patch(active, { openChange: change.id }),
});

const shownFiles = require("./shown-files")({
  call,
  machineOf: (threadId) => placed.get(threadId),
  labelOf,
  isDraft: (threadId) => threadId === draftId,
  changed: () => loaded && refresh(),
});

const waitingForBots = createWaiting({ call });
const botMoving = createBotMoving({ call });
const cloudStart = require("./cloud-start")({ call });

const backgroundWork = require("./background")({
  call,
  interrupt,
  failed: (threadId, reason) => commandErrors.set(threadId, { reason }),
  openSubagent: (subagent) => openSubagent(active, subagent),
  callFor,
});

let switchError = null;
const draftCheckout = require("./draft-checkout")({
  call,
  interrupt,
  changed(reason) {
    if (commandErrors.get("new") === switchError) commandErrors.delete("new");
    switchError = reason ? { reason } : null;
    if (switchError) commandErrors.set("new", switchError);
  },
});

function subscribe(threadId) {
  if (family?.key) interrupt(family.key);
  resetThread(threadId);
  if (!threadId) return void kept.values().forEach(unfollow);
  shownFiles.again(threadId);
  const after = restoreThread(threadId);
  if (family || hasFamily()) followFamily(threadId);
  reopenedAt = after == null || stream ? 0 : Date.now();
  if (stream) return;
  stream = call(
    "stream.subscribe",
    "threads.thread",
    {
      threadId,
      acceptBoundedSnapshot: true,
      acceptTextDeltas: true,
      acceptLiveText: true,
    },
    after,
  );
}

function recordDecision(request) {
  runtimeRequests.set(request.id, request);
  if (request.decision || request.answers || (request.status && request.status !== "pending")) {
    decisions.set(request.id, {
      decision: request.decision,
      note: request.feedback,
      answers: request.answers,
      status: request.status,
    });
  } else {
    decisions.delete(request.id);
  }
}

function resolveRun() {
  let activeMatch = null;
  let latest = null;
  for (const candidate of runs.values()) {
    if (candidate.queueHeld || candidate.status === "queued") continue;
    if (ACTIVE_RUN_STATUSES.has(candidate.status)) {
      if (!activeMatch || (candidate.ordinal ?? 0) >= (activeMatch.ordinal ?? 0))
        activeMatch = candidate;
    }
    if (
      candidate.status !== "cancelled" &&
      candidate.status !== "rolled_back" &&
      (!latest || (candidate.ordinal ?? 0) >= (latest.ordinal ?? 0))
    )
      latest = candidate;
  }
  return activeMatch ?? latest;
}

function activeRun() {
  return ACTIVE_RUN_STATUSES.has(run?.status) ? run : null;
}

function hasQueuedRuns() {
  for (const candidate of runs.values()) {
    if (candidate.status === "queued") return true;
  }
  return false;
}

function shownThread() {
  return active ?? activeBot ?? "new";
}

function isStarting(threadId) {
  return submissions.has(threadId) || !!awaitingRun;
}

function startingAgent() {
  const threadId = shownThread();
  const working = activeRun();
  if (!working && !isStarting(threadId)) return null;
  const selection =
    submissions.get(threadId)?.modelSelection ??
    selectedThread?.modelSelection ??
    (created?.threadId === threadId ? created.modelSelection : null);
  const id = working?.providerInstanceId ?? selection?.instanceId;
  const provider = agentsOf(threadId).find((each) => each.id === id);
  if (!provider) return null;
  for (const each of runs.values())
    if (each.id !== working?.id && each.providerInstanceId === id) return null;
  let opened;
  for (const each of providerSessions.values()) if (each.providerInstanceId === id) opened = each;
  const step =
    (opened?.startupPhaseThreadId ?? threadId) === threadId ? opened?.startupPhase : undefined;
  if (!step && LIVE_SESSION_STATUSES.has(opened?.status)) return null;
  if (working)
    for (const item of items.values())
      if (item.runId === working.id && item.type !== "user_message") return null;
  const describe = STARTUP_STEPS[step] ?? ((name) => "Starting " + name);
  return {
    id,
    driver: provider.driver,
    accentColor: provider.accentColor,
    text: describe(provider.name),
  };
}

function markOccupied(threadId) {
  if (!threadId || threadId === "new") return;
  occupiedThreads.add(threadId);
  emptyThreads.delete(threadId);
}

function openSubagent(threadId, subagent) {
  if (subagent.remoteChild) return timeline.patch(threadId, subagentsView.openingOf(subagent));
  timeline.patch(threadId, {
    openPanel: {
      kind: "subagents",
      title: subagentsView.titleOf(subagent),
      side: { chat: subagent.childThreadId },
    },
  });
}

function knowSubagent(next) {
  const among = next.childThreadId === active ? worksAs : subagents;
  const known = among.get(next.id);
  const isOlder = known && Date.parse(known.updatedAt) > Date.parse(next.updatedAt);
  const [was, is] = isOlder ? [next, known] : [known, next];
  among.set(next.id, {
    ...is,
    stoppable: is.stoppable ?? was?.stoppable,
    undone: is.undone ?? was?.undone,
  });
}

function followFamily(threadId) {
  if (threadId !== active || family?.key) return;
  family = {
    parents: family?.parents,
    error: null,
    key: call("stream.subscribe", "threads.subagents", { threadId }),
  };
}

function familyChanged({ chunk, result, error }) {
  if (!chunk) {
    family.key = null;
    family.error = rpc.interrupted(error)
      ? null
      : rpc.reason(error, "Couldn’t update the subagents.");
    return;
  }
  family.loaded = true;
  for (const { item } of result) {
    family.parents = item.parents ?? family.parents;
    for (const subagent of item.subagents) knowSubagent(subagent);
  }
  if (!loaded) return;
  announceThread();
  return refresh();
}

const isSubagent = (thread) => thread?.lineage?.relationshipToParent === "subagent";

/** Whether `thread` is a subagent its provider runs, which takes no messages. */
const runsOnItsOwn = (thread) => isSubagent(thread) && thread.creationSource === "provider";

function hasFamily() {
  if (isSubagent(selectedThread) || subagents.size) return true;
  for (const page of [items, older?.items])
    for (const item of page?.values() ?? []) if (events.isAboutAgents(item)) return true;
  return false;
}

function syncLinkedSurfaces(thread) {
  if (!thread?.id) return;
  const hasLinkedFields =
    Array.isArray(thread.issues) ||
    Array.isArray(thread.pullRequests) ||
    thread.linkedPullRequest !== undefined ||
    thread.branchPullRequest !== undefined;
  if (!hasLinkedFields) return;
  const hasExplicitPullRequest = Boolean(
    thread.linkedPullRequest ||
    thread.pullRequests?.some((entry) => entry.source !== "stack-dismissed"),
  );
  const hasPullRequest = hasExplicitPullRequest || Boolean(thread.branchPullRequest);
  const hasLinkedItems = hasExplicitPullRequest || Boolean(thread.issues?.length);
  timeline.patch(thread.id, { linkedSurfaces: { hasPullRequest, hasLinkedItems } });
}

function announceThread() {
  syncLinkedSurfaces(selectedThread);
  if (selectedThread?.title) {
    const {
      title,
      projectId,
      modelSelection,
      providerInstanceId,
      runtimeMode,
      branch,
      worktreePath,
      settledAt,
    } = selectedThread;
    timeline.patch(active, {
      opened: {
        threadId: active,
        title,
        projectId,
        modelSelection,
        providerInstanceId,
        runtimeMode,
        branch,
        worktreePath,
        settledAt,
        ...(isSubagent(selectedThread) && {
          parents: family?.parents ?? [{ threadId: selectedThread.lineage.parentThreadId }],
        }),
        section: settledAt ? "settled" : "active",
        working: !!activeRun(),
      },
    });
  }
}

/** Whether `item` is a subagent whose place is in history still to load. */
function isUnloaded(item) {
  if (item.type !== "subagent" || !older?.cursor || items.has(item.id)) return false;
  const [first] = (older.items.size ? older.items : items).values();
  return first?.threadId === item.threadId && item.ordinal < first.ordinal;
}

/** Notes which subagents of `records` have no place in the loaded history. */
function noteUnplaced(records = []) {
  const withPlace = new Set();
  for (const page of [older.items, items])
    for (const { subagentId } of page.values()) withPlace.add(subagentId);
  for (const { id } of records) if (!withPlace.has(id)) older.unplaced.add(id);
}

function takeProjection(projection) {
  decisions.clear();
  runtimeRequests.clear();
  for (const request of projection.runtimeRequests ?? []) recordDecision(request);
  messages.clear();
  for (const message of projection.messages ?? []) messages.set(message.id, message);
  background.clear();
  for (const { id, pendingBackgroundTasks } of projection.providerThreads ?? [])
    if (pendingBackgroundTasks?.length) background.set(id, pendingBackgroundTasks);
  providerSessions.clear();
  for (const each of projection.providerSessions ?? []) providerSessions.set(each.id, each);
  items = new Map(projection.visibleTurnItems.map(({ item }) => [item.id, item]));
  runs.clear();
  for (const each of projection.runs) runs.set(each.id, each);
  checkpointStore.loadSnapshot(projection);
  run = resolveRun();
  meter = context(projection, runs);
  selectedThread = projection.thread;
  for (const subagent of projection.subagents ?? []) knowSubagent(subagent);
}

/** The open thread as its stream would open it, down to the latest items that fill a window. */
function latestOfThread() {
  if (!active || !loaded || !selectedThread) return null;
  const latest = [];
  let size = 0;
  for (const item of [...items.values()].toReversed()) {
    size += JSON.stringify(item).length;
    if (size > REMEMBERED_MOST) break;
    latest.unshift({ item });
  }
  const drawn = new Set(latest.map(({ item }) => item.runId)).add(run?.id);
  for (const { id, status } of runs.values()) if (status === "queued") drawn.add(id);
  const ofDrawn = (records) => [...records.values()].filter(({ runId }) => drawn.has(runId));
  return {
    thread: selectedThread,
    visibleTurnItems: latest,
    runs: [...runs.values()].filter(({ id }) => drawn.has(id)),
    messages: ofDrawn(messages),
    runtimeRequests: ofDrawn(runtimeRequests),
    checkpointScopes: [...checkpointStore.scopes.values()],
    checkpoints: ofDrawn(checkpointStore.checkpoints),
    subagents: [...worksAs.values(), ...subagents.values()],
  };
}

function drawRecalled() {
  if (recalled?.thread.id !== active) return;
  const saved = recalled;
  recalled = null;
  takeProjection(saved);
  announceThread();
  refresh();
}

function apply(item) {
  if (item.kind === "snapshot") {
    loadError = null;
    const first = item.projection.visibleTurnItems[0]?.item.id;
    if (!item.hasMoreHistory || !item.historyCursor) older = null;
    else if (!loaded && items.has(first)) {
      older ??= historyPage(null);
      for (const [id, message] of items) {
        if (id === first) break;
        older.items.set(id, message);
      }
    } else older = historyPage(item.historyCursor);
    takeProjection(item.projection);
    if (older) noteUnplaced(item.projection.subagents);
    if (hasFamily()) followFamily(active);
    announceThread();
    shownFiles.again(active);
    loaded = true;
    if (active) {
      const hasContent =
        items.size > 0 ||
        !!older?.cursor ||
        !!older?.items.size ||
        hasQueuedRuns() ||
        !!activeRun();
      if (hasContent) markOccupied(active);
      else if (!occupiedThreads.has(active)) emptyThreads.add(active);
    }
    return true;
  }
  if (item.kind === "event") {
    const { type, payload } = item.event;
    const runChanged = type === "run.created" || type === "run.updated";
    if (runChanged) {
      runs.set(payload.id, payload);
      if (payload.status !== "queued" && !ACTIVE_RUN_STATUSES.has(payload.status))
        shownFiles.again(active, { ended: true });
    }
    meter?.update(type, payload);
    if (
      (type === "thread.auto-settle-set" ||
        type === "thread.settled" ||
        type === "thread.unsettled" ||
        type === "thread.metadata-updated" ||
        type === "thread.runtime-mode-updated" ||
        type === "thread.model-selection-updated" ||
        type === "thread.provider-switched" ||
        type === "thread.issue-synced" ||
        type === "thread.pull-request-synced") &&
      payload?.id === active
    ) {
      const linkedChanged = type === "thread.issue-synced" || type === "thread.pull-request-synced";
      const settledChanged = selectedThread?.settledOverride !== payload.settledOverride;
      selectedThread = payload;
      if (linkedChanged) syncLinkedSurfaces(selectedThread);
      return settledChanged || linkedChanged;
    }
    if (runChanged) {
      run = resolveRun();
      if (active && (payload.status === "queued" || ACTIVE_RUN_STATUSES.has(payload.status)))
        markOccupied(active);
      return true;
    }
    if (type === "message.updated") {
      messages.set(payload.id, payload);
      return payload.role === "user";
    }
    if (type.startsWith("provider-session.")) {
      const shown = startingAgent()?.text;
      if (type === "provider-session.detached") providerSessions.delete(payload.providerSessionId);
      else providerSessions.set(payload.id, payload);
      return hasQueuedRuns() || startingAgent()?.text !== shown;
    }
    if (type === "provider-thread.updated") {
      const before = background.get(payload.id) ?? [];
      const after = payload.pendingBackgroundTasks ?? [];
      if (after.length) background.set(payload.id, after);
      else background.delete(payload.id);
      return (
        before.length !== after.length ||
        after.some(
          (task, index) =>
            task.taskId !== before[index].taskId ||
            task.awaited !== before[index].awaited ||
            task.needsUserAction !== before[index].needsUserAction,
        )
      );
    }
    if (type === "subagent.updated") {
      knowSubagent(payload);
      if (!family) followFamily(active);
      return true;
    }
    if (type === "runtime-request.updated") {
      recordDecision(payload);
      return true;
    }
    if (checkpointStore.applyEvent(type, payload)) return true;
    if (type !== "turn-item.updated") return false;
    if (older?.items.has(payload.id)) older.items.set(payload.id, payload);
    else if (isUnloaded(payload)) older.unplaced.add(payload.subagentId);
    else items.set(payload.id, payload);
    if (active && payload.type === "user_message" && payload.status !== "cancelled")
      markOccupied(active);
    return true;
  }
  if (item.kind !== "text-delta" || item.target === "plan") return false;
  const id = item.target === "turn-item" ? item.id : item.mirrorItemId;
  if (!id) return false;
  const record = items.get(id) ?? older?.items.get(id);
  if (!record?.streaming || record.text.length !== item.offset) {
    if (!item.live) subscribe(active);
    return false;
  }
  record.text += item.chunk;
  if (item.done) {
    record.streaming = false;
    record.status = "completed";
  }
  return item.done ? true : { delta: id };
}

const WORK = new Set([
  "reasoning",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "assistant_message",
]);

function isWork(record) {
  return WORK.has(record.type) && !record.requestId && record.status !== "waiting";
}

function botAnswered() {
  const working = activeBot && activeRun();
  if (!working) return false;
  let last;
  for (const item of items.values()) last = item;
  return last?.type === "assistant_message" && last.runId === working.id;
}

function updatesWork(item) {
  if (item.kind !== "event" || item.event.type !== "turn-item.updated") return false;
  const next = item.event.payload;
  const known = items.get(next.id) ?? older?.items.get(next.id);
  return isWork(next) && (!known || isWork(known));
}

function recover(submission, reason, interrupted) {
  const preview = interrupted && submission.clientId ? submission : null;
  const { threadId, clientId, text, reply, attachments: files } = submission;
  const key = submission.draftId ?? threadId;
  submissions.delete(threadId);
  const send = {
    text,
    reason,
    groupId: threadId === "new" ? created?.input.groupId : undefined,
    threadId: threadId === "new" ? key : threadId,
    bot: submission.bot,
    clientId: interrupted ? clientId : null,
    checkOnReconnect: !!preview && (placed.has(threadId) || isKept(submission)),
    preview,
    reattach: interrupted ? files?.map((file) => file.name) : undefined,
    reply,
  };
  recoveries.set(key, send);
  if (preview) return;
  if (threadId === "new" && key === draftId && send.groupId !== draftGroup) {
    send.edited = true;
    send.reattach = files?.map((file) => file.name);
    refresh();
    return;
  }
  if (send.reattach?.length) attachments.requireFiles(key, send.reattach);
  if (!interrupted && files?.length) {
    attachments.restore({ threadId: key, attachments: files });
    send.restoredFiles = true;
  }
  refresh();
  return restoreDraft(key, send);
}

function restoreDraft(key, send) {
  if (timeline.replyTarget(send.threadId)) return keepDraft(key);
  if (!send.reply) return { restoreDraft: key, text: send.text };
  timeline.restoreReply(send.threadId, send.reply.target);
  return { restoreDraft: key, text: send.reply.text };
}

/** Tells the sidebar which composers hold files or a message that has not arrived. */
function tellHeld() {
  const now = new Map();
  const add = (id, what) => now.set(id, { ...now.get(id), ...what });
  for (const { threadId, list, missing } of attachments.snapshot())
    add(threadId, { files: list.length + missing.length });
  for (const [id, { text, recorded }] of recoveries) if (!recorded) add(id, { text });
  for (const { draftId: id, text } of submissions.values()) if (id) add(id, { text });
  for (const id of new Set([...told.keys(), ...now.keys()])) {
    const what = now.get(id) ?? null;
    const version = JSON.stringify(what);
    if (told.get(id) === version || (!what && !told.has(id))) continue;
    if (what) told.set(id, version);
    else told.delete(id);
    timeline.patch(id, { held: what });
  }
}

function keepDraft(key) {
  const send = recoveries.get(key);
  if (!send) return;
  send.edited = true;
  if (send.reply) timeline.dropReply(send.threadId, send.reply.target);
  if (send.reattach?.length) attachments.dismissMissing(key);
  if (send.restoredFiles) send.reattach = attachments.take(key)?.map((file) => file.name);
}

function confirmed(key) {
  const send = recoveries.get(key);
  recoveries.delete(key);
  if (send.reattach?.length && !send.preview) attachments.dismissMissing(key);
  if (!send.preview && !send.edited && send.text) {
    if (send.reply) timeline.dropReply(send.threadId, send.reply.target);
    return { clearDraft: key };
  }
}

function overtake(key) {
  const send = recoveries.get(key);
  recoveries.delete(key);
  if (send?.preview && !send.recorded) overtaken.push({ ...send, id: send.clientId });
}

function dropOvertaken(send) {
  overtaken.splice(overtaken.indexOf(send), 1);
}

function settleOvertaken(send, frame) {
  send.key = null;
  if (frame.error && rpc.interrupted(frame.error)) return;
  if (foundThread(send, frame.result)) return;
  if (frame.result?.state === "waiting") return dropOvertaken(send);
  if (!frame.error && (frame.result?.recorded || frame.result?.delivery)) {
    if (frame.result.delivery) {
      botReached(send, frame.result);
      markOccupied(send.threadId);
    }
    return dropOvertaken(send);
  }
  if (!frame.error && resend(send)) return;
  send.reason = rpc.reason(frame.error, send.reason);
  send.clientId = send.preview = null;
  if (send.threadId === active) refresh();
}

function recoveryFor(key) {
  const send = recoveries.get(key);
  if (!send || send.preview) {
    const refused = overtaken.find((each) => (each.bot ?? each.threadId) === key && !each.clientId);
    if (!refused) return;
    return {
      reason: refused.reason + (refused.reattach?.length ? " Attach the files again." : ""),
      checking: false,
      copy: copySubmission(refused.text, () => dropOvertaken(refused)),
    };
  }
  return {
    reason:
      send.edited && send.reattach?.length ? send.reason + " Attach the files again." : send.reason,
    checking: !send.edited && !!(send.key || send.checkOnReconnect),
    onChange: send.edited
      ? undefined
      : () => {
          send.edited = true;
        },
    copy:
      send.edited && send.text
        ? copySubmission(send.text, () => {
            if (recoveries.get(key) === send) recoveries.delete(key);
          })
        : null,
  };
}

function copySubmission(text, onCopied) {
  return { text, onCopied };
}

function previewResolved(messageId) {
  for (const candidate of runs.values())
    if (
      candidate.userMessageId === messageId &&
      (candidate.status === "queued" || candidate.status === "cancelled")
    )
      return true;
  for (const page of [items, older?.items]) {
    if (!page) continue;
    for (const item of page.values())
      if (item.type === "user_message" && item.messageId === messageId) return true;
  }
  return false;
}

function landed(submission) {
  return !!submission.messageId && previewResolved(submission.messageId);
}

function rewindPoints() {
  let derived;
  return {
    rewindTo(item) {
      derived ??= checkpoints.derive({ thread: selectedThread, runs, store: checkpointStore });
      return derived.rewindTo(item);
    },
  };
}

function outlivingSubagents() {
  return subagentsView.outliving({
    records: subagents,
    threadId: active,
    pages: older ? [older.items, items] : [items],
    unplaced: older?.unplaced,
    runs,
    running: activeRun()?.id,
  });
}

function leftRunning(outliving = outlivingSubagents()) {
  return backgroundWork.running({
    thread: selectedThread,
    agents: background,
    items: outliving.length
      ? new Map([...outliving.map((item) => [item.id, item]), ...items])
      : items,
    runs,
    since: run?.completedAt,
    workSince: run && timeline.workingSince(active, run),
  });
}

function resumesThread({ waits, forUser }) {
  return waits && !forUser;
}

function refresh() {
  if (awaitingRun && runs.has(awaitingRun)) awaitingRun = null;
  const current = shownThread();
  const key = activeBot ?? current;
  const recovery = recoveries.get(key);
  if (recovery?.preview && !recovery.canonical && loaded) return;
  const outsideHistory = loaded && !!older?.cursor;
  const received =
    !!recovery?.canonical &&
    (previewResolved(recovery.canonical) || (outsideHistory && !!recovery.recorded));
  if (jump?.drawn) jump = null;
  if (loaded) locateAttachments();
  const list = Array.from(items.values());
  let preview = received ? null : recovery?.preview;
  const submission = submissions.get(current);
  if (submission) {
    if (landed(submission) || (submission.messageId && outsideHistory && submission.reconnected))
      submissions.delete(current);
    else {
      if (
        !submission.messageId &&
        list.some((item) => item.type === "user_message" && !submission.before.has(item.id))
      )
        return;
      preview = submission;
    }
  }
  const outliving = activeBot ? [] : outlivingSubagents();
  timeline.update(
    current,
    list,
    decisions,
    activeRun(),
    isStarting(current),
    startingAgent(),
    runs,
    preview,
    older?.items,
    runtimeRequests,
    messages,
    rewindPoints(),
    media?.files,
    shownFiles,
    subagents,
    !activeRun() && leftRunning(outliving).some(resumesThread),
    outliving,
  );
  if (received) {
    markOccupied(current);
    return confirmed(key);
  }
}

/** Runs `go` once the keys pasted in `submission` are in a file and its text names them. */
function whenKept(submission, go) {
  const { threadId } = submission;
  const settle = (fill) => {
    pendings.delete(threadId);
    submission.text = fill(submission.text);
    const { reply } = submission;
    if (reply) submission.reply = { ...reply, text: fill(reply.text) };
  };
  const waits = secrets.hold(submission.text, {
    kept(fill) {
      settle(fill);
      go();
      refresh();
    },
    refused(reason, fill) {
      settle(fill);
      const restore = recover(submission, reason, false);
      if (threadId === "new") created = null;
      return restore;
    },
  });
  if (waits) pendings.set(threadId, { key: null, id: "threads.send" });
  else go();
}

function sendNow(submission, queued) {
  const { threadId, bot, text, reply, attachments: files } = submission;
  const mentions = bot ? references.mentionsIn(reply?.text ?? text) : [];
  submission.clientId = crypto.randomUUID();
  submission.input = {
    ...(isKept(submission) ? { machine: linkOf(bot) } : {}),
    ...(bot ? { bot: ownId(bot) } : { threadId }),
    messageId: submission.clientId,
    text,
    ...(queued ? { mode: "queue" } : {}),
    ...(submission.nextModel ? { modelSelection: submission.nextModel } : {}),
    ...(files?.length ? { attachments: files.map((file) => file.id) } : {}),
    ...(mentions.length ? { mentions } : {}),
  };
  const { id, target } = sender(submission);
  command(id, submission.input, text, undefined, threadId, target);
}

/** Whether this machine keeps the message until the one its bot is on takes it. */
const isKept = ({ bot, filesAtHome }) => !!bot && !!linkOf(bot) && !filesAtHome;

function sender(submission) {
  const { bot } = submission;
  if (isKept(submission)) return { id: "bots.enqueue" };
  return bot ? { id: "bots.send", target: linkOf(bot) } : { id: "threads.send" };
}

/** Moves what was sent to `bot` in `from`, itself while it had no thread, to the thread it has. */
function botThreadStarted(bot, threadId, from = bot) {
  if (from === threadId) return;
  for (const sent of [submissions, pendings]) {
    if (!sent.has(from)) continue;
    sent.set(threadId, sent.get(from));
    sent.delete(from);
  }
  for (const sent of [submissions.get(threadId), recoveries.get(bot), ...overtaken])
    if (sent?.threadId === from) sent.threadId = threadId;
}

/** Reads a bot's chat afresh once the bot moved, from the machine it is on now. */
function followBot({ threadId, machine: link }) {
  if ((placed.get(threadId) ?? null) === (link ?? null)) return;
  if (active === threadId) subscribe(undefined);
  forget(threadId);
  if (link) placed.set(threadId, link);
  else placed.delete(threadId);
}

function botReached({ bot, threadId: from }, { threadId }) {
  if (!bot) return;
  botThreadStarted(bot, threadId, from);
  timeline.patch(bot, { botThread: threadId, botSent: true });
}

/** Asks whether `send` arrived, or first for the thread of a bot that had none yet. */
function checkSent(send) {
  const { bot, threadId, clientId: messageId } = send;
  send.checkOnReconnect = false;
  send.key =
    threadId === bot
      ? call("command.invoke", "bots.get", { bot: ownId(bot) }, undefined, linkOf(bot))
      : call("command.invoke", "threads.checkSend", { threadId, messageId });
}

function foundThread(send, result) {
  const threadId = result?.bot?.threadId;
  if (!threadId) return false;
  botReached(send, { threadId });
  checkSent(send);
  return true;
}

function resend(send) {
  const { preview } = send;
  if (!preview?.input || (preview.resends ?? 0) >= RESENDS_MOST) return false;
  preview.resends = (preview.resends ?? 0) + 1;
  const { id, target } = sender(preview);
  send.key = call("command.invoke", id, preview.input, undefined, target);
  return true;
}

/** Whether `send`, whose reply was lost, waits here for its bot's machine and needs nothing more. */
function waitsHere(send) {
  if (!isKept(send) || !waitingForBots.has(send.clientId)) return false;
  if (overtaken.includes(send)) dropOvertaken(send);
  else recoveries.delete(send.bot);
  refresh();
  return true;
}

function reconnected() {
  for (const send of [...recoveries.values(), ...overtaken]) {
    if (!send.checkOnReconnect || away.has(send.threadId)) continue;
    if (isKept(send) && !waitingForBots.isKnown()) waitingForBots.follow();
    else if (!waitsHere(send)) checkSent(send);
  }
  const creating = pendings.get("new");
  if (creating?.lost) {
    creating.lost = false;
    creating.key = call("command.invoke", creating.id, creating.input);
  }
}

function begin(threadId, text, queued) {
  const before = new Set();
  for (const item of items.values()) if (item.type === "user_message") before.add(item.id);
  const submission = {
    threadId,
    text,
    before,
    queued,
    known: new Set(messages.keys()),
    launch: queued ? null : timeline.launch(threadId),
    sentAt: new Date().toISOString(),
  };
  submissions.set(threadId, submission);
  return submission;
}

/** What the user sent in the open thread, latest first, and what brings the messages before it. */
function sentMessages() {
  const sent = [];
  const add = ({ id, messageId = id, createdBy = "user", scheduledTaskId, text }) => {
    if (createdBy === "user" && !scheduledTaskId && text?.trim() && text !== sent.at(-1)?.text)
      sent.push({ id: messageId, text });
  };
  for (const list of [older?.items, items])
    for (const item of list?.values() ?? []) if (item.type === "user_message") add(item);
  for (const { status, userMessageId } of runs.values())
    if (status === "queued" && messages.has(userMessageId)) add(messages.get(userMessageId));
  return { messages: sent.toReversed(), more: () => older?.load() };
}

/** Gives the composer back to the thread's own draft, which takes the edit's comments if `keepNotes`. */
function closeQueuedEdit(threadId, keepNotes = false) {
  queuedEdit.end(threadId);
  timeline.unparkDraft(threadId, keepNotes);
}

function submit({ threadId, bot }, text, primary, reply, waits, filesKey) {
  if (pendings.has(threadId)) return;
  const key = bot?.id ?? (threadId === "new" ? draftId : threadId);
  if (!recoveries.get(key)?.edited) overtake(key);
  if (rollbackNotice?.threadId === threadId) rollbackNotice = null;
  find = null;
  const nextModel = nextModels.get(threadId);
  const queued = (!!primary || !!nextModel) && !!activeRun();
  const submission = begin(threadId, text, queued || waits || !!bot?.isAway);
  submission.nextModel = nextModel;
  submission.reply = reply;
  if (bot) {
    const { id, modelSelection } = bot;
    Object.assign(submission, { bot: id, draftId: id, modelSelection, filesAtHome: !!filesKey });
  }
  submission.attachments = attachments.take(filesKey ?? key, text);
  if (threadId === "new") {
    submission.draftVersion = activeDraft;
    submission.draftId = key;
    submission.choiceKey = created.choiceKey;
    const { input } = created;
    const files = input.machine && submission.attachments;
    whenKept(submission, () =>
      command(
        input.machine ? "threads.place" : "threads.create",
        files?.length ? { ...input, attachments: files.map((file) => file.id) } : input,
        submission.text,
      ),
    );
  } else {
    whenKept(submission, () => sendNow(submission, queued));
  }
  refresh();
}

function compactContext(threadId) {
  if (pendings.has(threadId)) return;
  sendNow(begin(threadId, "/compact", false), false);
  refresh();
}

function reloadChanges(threadId, turn) {
  if (details?.threadId === threadId) details.repo = null;
  if (comparison?.threadId !== threadId) return;
  if (turn !== undefined && comparison.turn > turn) comparison.turn = comparison.turnSource = null;
  comparison.load();
}

function committed(threadId) {
  if (comparison?.threadId === threadId) comparison.load();
  if (details?.threadId === threadId) {
    details.gitKey = null;
    refreshDetails();
  }
}

function rewound({ turn, rolledBack, failure }) {
  const failed = selectedThread?.rollbackFailure;
  if (failed && failed.requestId !== failure) return true;
  for (const candidate of runs.values()) {
    if (
      candidate.status === "rolled_back" &&
      candidate.ordinal > turn &&
      !rolledBack.has(candidate.id)
    )
      return true;
  }
  return false;
}

function finishRewind() {
  const { threadId, turn, restoreFiles, beforeRollback, prompt, failure } = rewinding;
  rewinding = null;
  const failed = selectedThread?.rollbackFailure;
  if (failed && failed.requestId !== failure) {
    rollbackDialog = { ...rollbackDialog, pending: false, error: failed.message };
    return;
  }
  rollbackDialog = null;
  rollbackNotice = { threadId, turn, restoreFiles, beforeRollback };
  if (restoreFiles) reloadChanges(threadId, turn);
  if (prompt) return { restoreDraft: threadId, text: prompt };
}

function startIssueThread(project, issueDetail) {
  if (!project || !issueDetail || buildingIssue) return;
  const resolved = resolveNewThreadModelSelection({
    defaultSelection: project.defaultModelSelection ?? null,
    explicitSelection: selectedThread?.modelSelection ?? null,
    fallbackSelection: null,
    providers,
  });
  const modelSelection =
    resolved.selection ??
    (() => {
      const first = providers.find((p) => p.available !== false && p.models?.some((m) => m?.slug));
      const slug = first?.models?.find((m) => m?.slug)?.slug;
      return first && slug ? { instanceId: first.id, model: slug } : null;
    })();
  if (!modelSelection) return;
  const accessMode = selectedThread?.runtimeMode ?? "auto-accept-edits";
  const workspace = project.noProject
    ? undefined
    : { type: project.defaultThreadEnvMode === "local" ? "folder" : "worktree" };
  const title = (issueDetail.displayKey + " · " + issueDetail.title).slice(0, 120);
  buildingIssue = {
    key: call("command.invoke", "threads.create", {
      folder: project.noProject ? null : project.workspaceRoot,
      modelSelection,
      accessMode,
      title,
      ...(workspace ? { workspace } : {}),
    }),
    issue: issueDetail,
    title,
    linkKey: null,
    threadId: null,
  };
}

function askMedia(input) {
  return call("command.invoke", "threads.media", { threadId: active, ...input });
}

/** The gallery's lists, and in `files` where the attachments the thread shows are, by their id: null when one is gone. */
const newMedia = () => ({
  lists: galleryLists(askMedia),
  open: false,
  stale: false,
  files: new Map(),
  asked: new Set(),
  locating: new Map(),
});

function listMedia() {
  media ??= newMedia();
  media.stale = false;
  media.lists.refresh();
}

function locateAttachments() {
  const attached = new Set();
  const note = (files) => files?.forEach(({ id }) => attached.add(id));
  for (const list of [items, older?.items])
    for (const item of list?.values() ?? []) note(item.attachments);
  for (const { status, userMessageId } of runs.values())
    if (status === "queued") note(messages.get(userMessageId)?.attachments);
  if (attached.values().every((id) => media?.asked.has(id))) return;
  media ??= newMedia();
  const missing = [...attached].filter((id) => !media.files.get(id));
  for (let next = 0; next < missing.length; next += LOCATED_MOST) {
    const ids = missing.slice(next, next + LOCATED_MOST);
    media.locating.set(askMedia({ attachments: ids, limit: LOCATED_MOST }), ids);
  }
  media.asked = attached;
}

function locatedAttachments({ id, result }) {
  const asked = media.locating.get(id);
  media.locating.delete(id);
  const there = [...(result?.media ?? []), ...(result?.queued ?? [])].filter(
    (entry) => entry.attachmentId && entry.sizeBytes != null,
  );
  media.files = new Map([
    ...media.files,
    ...asked.map((each) => [each, null]),
    ...there.map((entry) => [entry.attachmentId, { ...galleryView.sourceOf(entry), entry }]),
  ]);
  if (loaded) return refresh();
}

function showsFile(item) {
  if (item.kind !== "event") return item.done === true;
  const { type, payload } = item.event;
  if (type === "run.updated") return payload.status === "rolled_back";
  if (type !== "turn-item.updated") return false;
  return (
    !!payload.viewedImagePath ||
    ((payload.type === "assistant_message" || payload.type === "user_message") &&
      !payload.streaming)
  );
}

function jumpTo(itemId) {
  jump = { itemId, hit: null };
  if (find) find = null;
  timeline.patch(active, { openPanel: { uncoverThread: true } });
  resolveJump();
}

function resolveJump() {
  if (!jump || jump.hit) return;
  const item = findItem(jump.itemId);
  if (item) jump.hit = { item, occurrence: 0, query: "", key: "jump-" + ++serial };
  else if (older?.cursor && !older.error) older.load();
  else jump = null;
}

/**
 * The text of `entry`, kept in `last` while it shows. From another machine it is read from its
 * copy, or there when it is of a kind that isn't copied.
 */
function fileText(last, threadId, entry) {
  const elsewhere = shownFiles.linked(threadId);
  const { file, node, failed } = elsewhere?.bring(entry) ?? {};
  if (node && !failed) return { threadId, receive: () => false, render: () => node };
  const from = file ?? entry;
  const id = from.path + "?" + from.modifiedAt;
  if (last?.id === id) return last;
  const [folder, path] = split(from.path);
  const [cwd] = split(entry.path);
  const tab = { kind: "code", id, path };
  const text = checkout({ threadId, cwd: folder, tab }, file ? call : callFor(threadId));
  const draw = text.render;
  text.render = (input) =>
    draw({ ...input, threadId, tab, cwd, bare: true, linked: elsewhere }, () => {});
  return text;
}

/** The folder a path is in, and its name there. */
function split(path) {
  const slash = path.lastIndexOf("/");
  return [path.slice(0, slash) || "/", path.slice(slash + 1)];
}

/** Shows `entry` of `owner` over the thread, with those `among` it a step away. */
function previewFile(entry, focusReturn, among = [entry], owner = active ?? draftId) {
  shownFiles.renew(owner, entry.path);
  previewed = { entry, among, focusReturn, owner, threadId: active ?? draftId, reader: null };
}

/** Shows a file kept on this machine until its message goes to a bot on another, as a draft's. */
const previewStaged = (entry, focusReturn) => previewFile(entry, focusReturn, undefined, draftId);

/** Keeps the page that floats the one the window says, and where it says a person left it. */
function followFloat(threadId, floating) {
  const tabId = floating?.browserTabId;
  if (float && (float.threadId !== threadId || float.tabId !== tabId)) {
    float.detach();
    float = null;
  }
  if (!floating) return;
  float ??= browserFloat(
    { threadId, tabId, machine: placed.get(threadId), place: floating.place },
    call,
    interrupt,
  );
}

function measure(part, node) {
  if (!float) return node;
  const onSize = ({ width, height }) => {
    around[part] = { width, height };
  };
  return measured({ ...around[part], onSize }, [node]);
}

/** Draws the thread with the page that floats over it. */
function underFloat(children) {
  const over = float && around.thread ? float.render(floatRoom()) : null;
  return measure("thread", col({ w: "full", minH: 0, grow: 1 }, [...children, over]));
}

function floatRoom() {
  const { threadId, tabId } = float;
  const panelOf = (openPanel) => timeline.patch(threadId, { openPanel });
  return {
    area: around.thread,
    floor: around.thread.height - (around.composer?.height ?? 0),
    keep: (floatAt) => panelOf({ floatAt }),
    open: () => panelOf({ kind: "browser", browserTabId: tabId }),
    close: () => panelOf({ closeFloat: true }),
  };
}

function filePreview() {
  if (!previewed) return null;
  const { entry, among, focusReturn, owner } = previewed;
  return galleryView.modal({
    entry,
    among,
    go: (next) => previewFile(next, focusReturn, among, owner),
    linked: shownFiles.linked(owner),
    modelAt: (model) => shownFiles.bringModel(owner, model),
    room,
    focusReturn,
    readText(_, size) {
      previewed.reader = fileText(previewed.reader, owner, entry);
      return previewed.reader.render(size);
    },
    close() {
      previewed = null;
    },
  });
}

function gallery(input) {
  if (!media?.open || media.stale) listMedia();
  media.open = true;
  if (reader && !reader.gallery) reader = null;
  return galleryView({
    ...input,
    lists: media.lists,
    linked: shownFiles.linked(input.threadId),
    modelAt: (model) => shownFiles.bringModel(input.threadId, model),
    readText(entry, size) {
      reader = Object.assign(fileText(reader, input.threadId, entry), { gallery: true });
      return reader.render({ ...input, ...size });
    },
  });
}

function readContext() {
  filling.stale = filling.key != null;
  if (!filling.stale) filling.key = call("command.invoke", "threads.context", { threadId: active });
}

function contextRead({ result, error }) {
  filling.key = null;
  if (error) filling.error = rpc.reason(error, "Could not read what fills the context.");
  else Object.assign(filling, { held: result, error: null });
  if (filling.stale && filling.open) readContext();
}

function leaveContext() {
  if (!filling) return;
  clearTimeout(filling.ticking);
  Object.assign(filling, { open: false, ticking: null });
}

function contextTab(input) {
  if (!loaded || active !== input.threadId) return null;
  filling ??= { held: null, error: null, key: null };
  if (!filling.open) {
    filling.open = true;
    readContext();
  }
  const tab = filling;
  tab.ticking ??= setTimeout(() => (tab.ticking = null), CONTEXT_TICK_MS);
  const provider = agentsOf(active).find(
    ({ id }) => id === selectedThread?.modelSelection?.instanceId,
  );
  const idle = !activeRun() && !awaitingRun && !pendings.has(active) && !filling.held?.compacted;
  return contextView({
    ...input,
    now: Date.now(),
    use: Number.isFinite(meter?.usage?.usedTokens) ? meter.usage : null,
    held: filling.held,
    error: filling.error,
    retry: readContext,
    compact: provider?.compactsContext
      ? { run: idle ? () => compactContext(input.threadId) : undefined }
      : null,
    jumpTo,
    openFile(path, focusReturn) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      const shows = { page: "html", pdf: "file", [null]: "file" };
      const kind = fileKind(path);
      previewFile(
        { path, name, kind: shows[kind] ?? kind, sizeBytes: 0, modifiedAt: null },
        focusReturn,
      );
    },
  });
}

/**
 * The composer of the thread for its browser to put comments on pages in and its terminal to put
 * quotes in, or null without one: a request stands in its place, or the thread went on elsewhere.
 */
function composerBeside(threadId) {
  if (selectedThread?.id !== threadId || runsOnItsOwn(selectedThread)) return null;
  if (selectedThread.handoff?.state === "departed") return null;
  if (requestCard.pending([...items.values()], decisions, runtimeRequests)) return null;
  const { put, ...held } = timeline.pageNotes(threadId);
  return {
    ...held,
    quote: (text) => timeline.quoteTerminal(threadId, text),
    attach: (file, name) => attachments.attach(queuedEdit.filesKey(threadId), file, name),
    put(note, file, send) {
      const picture = file && pageNotes.pictureOf(note.id);
      if (file) attachments.attach(queuedEdit.filesKey(threadId), file, picture);
      put(picture ? { ...note, picture } : note, send);
    },
  };
}

function panel(view, input) {
  const { threadId, cwd: folder, connected } = input;
  if (media && input.tab.kind !== "gallery") media.open = false;
  if (input.tab.kind !== "context") leaveContext();
  if (
    issue &&
    (!connected ||
      input.tab.kind !== "issue" ||
      issue.threadId !== threadId ||
      issue.id !== input.tab.id ||
      issue.cwd !== folder)
  ) {
    issue.detach();
    issue = null;
  }
  if (!connected) {
    if (input.tab.kind !== "diff") comparison = null;
    reader = null;
    pullRequest?.detach();
    pullRequest = null;
    browser?.detach();
    browser = null;
    device?.detach();
    device = null;
    linked = null;
    return comparison?.source ? changesPanel(input, comparison.opens) : null;
  }
  const { checkout: worktree } = input.tab;
  const open = (target) =>
    timeline.patch(threadId, {
      openPanel: worktree
        ? { ...(typeof target === "string" ? { kind: target } : target), checkout: worktree }
        : target,
    });
  if (input.tab.kind === "device") {
    browser?.detach();
    browser = null;
    pullRequest?.detach();
    pullRequest = null;
    terminal?.detach();
    terminal = null;
    comparison = reader = linked = null;
    if (device?.threadId !== threadId || device.tabId !== input.tab.id) {
      device?.detach();
      const patch = (change) => timeline.patch(threadId, change);
      device = deviceSession({ ...input, machine: placed.get(threadId) }, call, interrupt, patch);
    }
    return motion({ w: "full", grow: 1, minH: 0 }, [device.render(input)]);
  }
  if (device) {
    device.detach();
    device = null;
  }
  if (input.tab.kind === "browser") {
    pullRequest?.detach();
    pullRequest = null;
    if (terminal) {
      terminal.detach();
      terminal = null;
    }
    comparison = null;
    reader = null;
    linked = null;
    if (browser?.threadId !== threadId || browser.tabId !== input.tab.id) {
      browser?.detach();
      const setTitle = (title) =>
        timeline.patch(threadId, { panelTitle: { tabId: input.tab.id, title } });
      const runsOn = { machine: placed.get(threadId) };
      browser = browserSession({ ...input, ...runsOn }, call, interrupt, open, setTitle);
    }
    const composer = composerBeside(threadId);
    return motion({ w: "full", grow: 1, minH: 0 }, [
      browser.render({
        ...input,
        composer: input.covers ? null : composer,
        attach: composer?.attach,
      }),
    ]);
  }
  if (browser) {
    browser.detach();
    browser = null;
  }
  if (input.tab.kind === "subagents") {
    pullRequest?.detach();
    pullRequest = null;
    terminal?.detach();
    terminal = null;
    comparison = reader = linked = null;
    return subagentsPanel(input);
  }
  const thread = selectedThread?.id === threadId ? selectedThread : null;
  if (input.tab.kind === "linked" || input.tab.kind === "issue") {
    pullRequest?.detach();
    pullRequest = null;
    if (terminal) {
      terminal.detach();
      terminal = null;
    }
    comparison = null;
    reader = null;
    if (input.tab.kind === "issue") {
      issue ??= issueView.session(input, callFor(threadId), interrupt);
      const canBuild =
        Array.isArray(input.projects) &&
        input.projects.length > 0 &&
        providers.some((p) => p.models?.length > 0);
      return motion({ w: "full", grow: 1, minH: 0 }, [
        issue.render(
          {
            ...input,
            thread,
            comments: timeline.comments(threadId),
            ...(canBuild ? { buildIssue: startIssueThread } : {}),
          },
          open,
        ),
      ]);
    }
    if (linked?.threadId !== threadId) {
      linked = linkedView.session({ threadId, cwd: folder }, callFor(threadId), open);
    }
    return motion({ w: "full", grow: 1, minH: 0 }, [linked.render({ ...input, thread })]);
  }
  if (input.tab.kind === "gallery") {
    pullRequest?.detach();
    pullRequest = null;
    terminal?.detach();
    terminal = null;
    comparison = null;
    linked = null;
    return motion({ w: "full", grow: 1, minH: 0 }, [gallery(input)]);
  }
  if (input.tab.kind === "context") {
    pullRequest?.detach();
    pullRequest = null;
    terminal?.detach();
    terminal = null;
    comparison = reader = linked = null;
    return motion({ w: "full", grow: 1, minH: 0 }, [contextTab(input)]);
  }
  if (!folder && !(input.tab.kind === "pull-request" && input.tab.link?.projectId)) {
    comparison = null;
    reader = null;
    return emptyState({ symbol: "folder", title: "No checkout for this thread" });
  }
  if (input.tab.kind === "terminal") {
    pullRequest?.detach();
    pullRequest = null;
    if (
      terminal?.threadId !== threadId ||
      terminal.cwd !== folder ||
      terminal.tabId !== input.tab.id ||
      terminal.machine !== placed.get(threadId)
    ) {
      terminal?.detach();
      terminal = session(
        { ...input, machine: placed.get(threadId) },
        callFor(threadId),
        open,
        (title) => timeline.patch(threadId, { panelTitle: { tabId: input.tab.id, title } }),
      );
    }
    return terminal.render({
      ...input,
      composer: input.covers ? null : composerBeside(threadId),
    });
  }
  if (terminal) {
    terminal.detach();
    terminal = null;
  }
  if (input.tab.kind === "pull-request") {
    comparison = null;
    reader = null;
    if (
      pullRequest?.threadId !== threadId ||
      pullRequest.cwd !== folder ||
      pullRequest.id !== input.tab.id ||
      pullRequest.viaIssue !== input.tab.link?.viaIssue ||
      pullRequest.projectId !== input.tab.link?.projectId
    ) {
      pullRequest?.detach();
      pullRequest = pullRequestSession(input, callFor(threadId), interrupt);
    }
    return motion({ w: "full", grow: 1, minH: 0 }, [
      pullRequest.render({ ...input, thread, comments: timeline.comments(threadId) }, open),
    ]);
  }
  if (pullRequest) {
    pullRequest.detach();
    pullRequest = null;
  }
  if (input.tab.kind !== "diff") {
    comparison = null;
    if (reader?.threadId !== threadId || reader.cwd !== folder || reader.id !== input.tab.id) {
      reader = checkout(input, callFor(threadId));
      if (input.tab.path) shownFiles.renew(threadId, folder + "/" + input.tab.path);
    }
    return motion({ w: "full", grow: 1, minH: 0 }, [
      reader.render(
        {
          ...input,
          linked: shownFiles.linked(threadId),
          modelAt: (model) => shownFiles.bringModel(threadId, model),
          renewModel: (path) => shownFiles.renew(threadId, path),
        },
        open,
      ),
    ]);
  }
  reader = null;
  const baseRef = input.tab.branchRange ? input.tab.baseRef : undefined;
  const request = input.tab.serial;
  if (!comparison?.matches({ threadId, folder, baseRef })) {
    comparison = changesOf({ threadId, folder, baseRef }, callFor(threadId), interrupt);
    comparison.request = request;
  }
  const turn = requestedTurnDiff?.threadId === threadId ? requestedTurnDiff.turn : null;
  if (turn !== null) {
    Object.assign(comparison, { turn, showTurn: true });
    requestedTurnDiff = null;
  }
  if (!comparison.start() && (turn !== null || comparison.request !== request)) comparison.load();
  comparison.request = request;
  comparison.opens = open;
  comparison.advance();
  return changesPanel(input, open);
}

function changesPanel(input, open) {
  const state = comparison;
  const { threadId } = state;
  const commit = () => commits.session(state, callFor(threadId), () => committed(threadId));
  const again = state.needsRefresh() && { refresh: state.load };
  return motion({ w: "full", grow: 1, minH: 0 }, [
    diff.render({ ...input, ...again, state, open, commit }),
  ]);
}

/** The subagents' tab: all of them, or the line over the one whose thread shows below it. */
function subagentsPanel({ threadId, tab }) {
  if (loaded && !family) followFamily(threadId);
  const agents = agentsOf(threadId);
  const stop = backgroundWork.stopSubagent(threadId);
  const show = (side, title) =>
    timeline.patch(threadId, { openPanel: { kind: "subagents", side, title } });
  if (tab.side) {
    const { chat, from } = tab.side;
    return subagentsView.strip({
      title: tab.title,
      subagent: subagentsView
        .ordered(subagents)
        .find(({ childThreadId }) => childThreadId === chat),
      providers: agents,
      back: from
        ? { title: "Back to " + from.title, run: () => show(from.side, from.title) }
        : { title: "All subagents", run: () => show(null) },
      openMain: () => timeline.patch(threadId, { openThread: chat }),
      stop,
    });
  }
  return subagentsView.list(subagentsView.remaining(subagents), {
    providers: agents,
    open: (subagent) => openSubagent(threadId, subagent),
    stop,
    loading: !family?.loaded && !family?.error,
    error: family?.error,
    retry: () => followFamily(threadId),
  });
}

function historyPage(cursor) {
  const page = {
    cursor,
    items: new Map(),
    unplaced: new Set(),
    load() {
      if (!loaded || page !== older || page.key || !page.cursor || find?.result?.history) return;
      page.key = call("command.invoke", "threads.history", {
        threadId: active,
        cursor: page.cursor,
      });
    },
  };
  return page;
}

function prepend({ result, error }) {
  older.key = null;
  if (
    error ||
    !Array.isArray(result?.items) ||
    (result.hasMoreHistory && (!result.nextCursor || result.nextCursor === older.cursor))
  ) {
    older.error = rpc.reason(error, "Could not load earlier messages.");
    return;
  }
  const previous = new Map();
  for (const { item } of result.items)
    if (!items.has(item.id) && !older.items.has(item.id)) previous.set(item.id, item);
  for (const [id, item] of older.items) previous.set(id, item);
  older.items = previous;
  older.error = null;
  older.cursor = result.hasMoreHistory ? result.nextCursor : null;
  if (hasFamily()) followFamily(active);
  resolveJump();
  return refresh();
}

function findItem(entryId) {
  const direct = items.get(entryId) ?? older?.items.get(entryId);
  if (direct) return direct;
  for (const page of [items, older?.items]) {
    if (!page) continue;
    for (const item of page.values()) if (item.messageId === entryId) return item;
  }
  return null;
}

function resolveFindMatch(query, index, total, match, key, fetchedHistory) {
  if (!match) {
    find.result = { query, index, total };
    return;
  }
  const { entryId, occurrence, historyCursor } = match;
  let item = findItem(entryId);
  let history;
  if (!item && historyCursor) {
    const page = find.page;
    history =
      fetchedHistory ??
      (page?.cursor === historyCursor && page.revision === streamRevision ? page.items : null);
    if (!history) {
      find.pending = {
        key: call("command.invoke", "threads.history", { threadId: active, cursor: historyCursor }),
        query,
        index,
        revision: streamRevision,
        search: { totalMatches: total, activeIndex: index, match },
      };
      return;
    }
    item = history.find(({ item: hit }) => hit.messageId === entryId || hit.id === entryId)?.item;
  }
  if (!item) {
    find.result = null;
    find.error = "This result is no longer available. Search again.";
    return;
  }
  find.result = { query, index, total, history, hit: { item, occurrence, query, key } };
}

function openFind() {
  if (find) {
    find.revision++;
    return;
  }
  find = {
    query: "",
    revision: 0,
    cache: null,
    page: null,
    dismiss() {
      find = null;
    },
    search(text, index) {
      const query = text.trim();
      const changed = this.query.trim() !== query;
      this.query = text;
      if (changed) {
        this.cache = null;
        this.page = null;
      } else if (index === undefined && !this.error) return;
      this.error = null;
      if (!query) {
        this.pending = null;
        this.result = null;
        return;
      }
      index ??= 0;
      if (this.pending?.query === query && this.pending.index === index) return;
      if (this.cache && this.cache.query === query && this.cache.revision === streamRevision) {
        const entry = this.cache.entries.find(
          (e) => index >= e.startIndex && index < e.startIndex + e.count,
        );
        if (entry) {
          this.pending = null;
          resolveFindMatch(
            query,
            index,
            this.cache.total,
            {
              entryId: entry.entryId,
              runId: entry.runId,
              occurrence: index - entry.startIndex,
              historyCursor: entry.historyCursor,
            },
            "local-" + ++serial,
          );
          return;
        }
      }
      this.pending = {
        key: call("command.invoke", "threads.find", { threadId: active, query, index }),
        query,
        index,
        revision: streamRevision,
      };
    },
  };
}

function found(frame) {
  const { query, search, revision } = find.pending;
  find.pending = null;
  if (frame.error || (search && !Array.isArray(frame.result?.items))) {
    find.result = null;
    find.error = rpc.reason(frame.error, "Could not find this message. Try again.");
    return;
  }
  const { totalMatches: total, activeIndex: index, match } = search ?? frame.result;
  if (!search && Array.isArray(frame.result?.entries) && revision === streamRevision) {
    find.cache = { query, revision, total, entries: frame.result.entries };
  }
  if (search && match?.historyCursor) {
    if (revision === streamRevision)
      find.page = { cursor: match.historyCursor, revision, items: frame.result.items };
  }
  resolveFindMatch(query, index, total, match, frame.id, search ? frame.result.items : null);
}

function refreshDetails() {
  if (!details?.folder || details.noProject || details.gitKey) return;
  details.gitError = null;
  details.gitKey = callFor(details.threadId)("command.invoke", "git.refresh", {
    folder: details.folder,
    omitFiles: true,
  });
}

function askBranches(query) {
  details.branches = {
    query,
    refs: details.branches?.refs ?? [],
    key: callFor(details.threadId)("command.invoke", "git.refs", {
      folder: details.folder,
      limit: 50,
      ...(query.trim() && { query: query.trim() }),
    }),
  };
}

/** The branches of the open thread's checkout, for its details menu to switch between. */
function branchesOf(threadId) {
  const change = (id, input) => {
    if (!details || edits.get(threadId)?.key) return;
    const { folder } = details;
    edits.set(threadId, {
      key: callFor(threadId)("command.invoke", id, { folder, ...input }),
      done: () => {
        if (reader?.threadId === threadId && reader.cwd === folder) reader = null;
        if (comparison?.threadId === threadId && comparison.folder === folder) comparison.load();
        if (details?.threadId !== threadId) return;
        details.repo = details.gitKey = null;
        refreshDetails();
      },
    });
  };
  return {
    look() {
      if (!details.branches) askBranches("");
      const { refs, query, key, error } = details.branches;
      return {
        refs,
        query,
        error,
        loading: !!key,
        search: (text) => details && askBranches(text),
        choose: ({ name, current }) => current || change("git.switch", { name }),
        create: (name) => change("git.createBranch", { name, switch: true }),
      };
    },
    forget() {
      if (details) details.branches = null;
    },
  };
}

function finishEdit(threadId, edit, error, interrupted = false) {
  edits.delete(threadId);
  if (edit.deletion) {
    if (!error || error.startsWith(`Thread ${threadId} is deleted, but `))
      edit.deletion.deleted = true;
    if (error) {
      edit.deletion.discardWorktree = undefined;
      edit.deletion.warning = error;
      const { title, branch } = edit.deletion;
      const removalFailed = error.startsWith(
        `Thread ${threadId} is deleted, but Could not remove the worktree of thread ${threadId}.`,
      );
      const refused =
        !edit.deletion.deleted &&
        !interrupted &&
        !(threadId === active && header.confirmingDelete());
      timeline.patch(threadId, {
        ...(!edit.deletion.deleted && { deleting: false }),
        deleteError: {
          title,
          error,
          branch,
          folder: removalFailed ? edit.worktreePath : null,
          refused,
        },
      });
    }
  }
  if (!error || (edit.deletion && !interrupted)) return;
  if (edit.elsewhere) timeline.patch(threadId, { editError: error });
  else edits.set(threadId, { error });
}

function nonblank(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function checkDeleteInto(current, thread, folder, prefetch) {
  const { threadId, title, branch } = thread;
  return {
    ...current,
    threadId,
    title,
    folder,
    branch,
    prefetch,
    key: call("command.invoke", "threads.checkDelete", { threadId }),
  };
}

function checkDelete(thread, folder, prefetch) {
  deletion = checkDeleteInto(deletion, thread, folder, prefetch);
}

function parseDeletion(current, { result, error }) {
  const { threadId, title, folder, branch } = current;
  const { sideChats } = result ?? {};
  const next = { threadId, title, folder, branch, sideChats, checkedAt: Date.now() };
  const fallback = "Could not verify that this thread can be deleted.";
  if (error) {
    next.warning = rpc.reason(error, fallback);
    return next;
  }
  const { allowed, reason, discardWorktree } = result ?? {};
  if (allowed === true && discardWorktree === undefined) {
    next.allowed = true;
    next.warning = null;
    return next;
  }
  next.warning = nonblank(reason) ? reason : fallback;
  if (
    allowed === false &&
    nonblank(reason) &&
    nonblank(discardWorktree?.worktreePath) &&
    nonblank(discardWorktree.branch) &&
    Object.keys(discardWorktree).length === 2
  ) {
    next.discardWorktree = discardWorktree;
  }
  return next;
}

function checkedDeletion(frame) {
  deletion = parseDeletion(deletion, frame);
}

function receive(answer) {
  const frame = remote.from(answer);
  if (frame.id === stream && frame.chunk && "away" in frame) {
    if (frame.away === null) away.delete(active);
    else away.set(active, frame.away);
    if (!frame.result.length) return;
  }
  if (changeCards.receive(frame) || backgroundWork.receive(frame)) return;
  if (waitingForBots.receive(frame) || botMoving.receive(frame) || cloudStart.receive(frame))
    return;
  if (draftCheckout.receive(frame)) return;
  if (shownFiles.receive(frame, rpc.reason)) return loaded ? refresh() : undefined;
  for (const known of catalogs.values()) {
    if (!known.key || known.key !== frame.id) continue;
    known.key = null;
    if (!frame.error) known.providers = namedAgents(frame.result);
    return { providersUpdated: true };
  }
  if (placing?.key && placing.key === frame.id) {
    placing.key = null;
    placing.error = frame.error && rpc.reason(frame.error, "Couldn’t read the linked machines.");
    if (!frame.error) Object.assign(placing, frame.result);
    return;
  }
  const settled = !frame.chunk && overtaken.find((send) => send.key && send.key === frame.id);
  if (settled) return settleOvertaken(settled, frame);
  if (!frame.chunk && recoveries.size) {
    for (const [key, send] of recoveries) {
      if (!send.key || send.key !== frame.id) continue;
      send.key = null;
      if (frame.error && rpc.interrupted(frame.error)) return;
      if (foundThread(send, frame.result)) return;
      if (frame.result?.state === "waiting") {
        recoveries.delete(key);
        return refresh();
      }
      if (frame.error) send.reason = rpc.reason(frame.error, send.reason);
      else if (nonblank(frame.result?.messageId)) {
        const { delivery, runId } = frame.result;
        if (delivery) botReached(send, frame.result);
        const { threadId } = send;
        send.canonical = frame.result.messageId;
        if (delivery) markOccupied(threadId);
        if (delivery === "started" && active === threadId) awaitingRun = runId;
        if (delivery || frame.result.recorded === true) {
          send.clientId = null;
          send.recorded = true;
          if (!send.preview) return confirmed(key);
          if (threadId === active) return refresh();
          return;
        }
        if (threadId === active && previewResolved(send.canonical)) return refresh();
        if (resend(send)) return;
      } else if (resend(send)) return;
      if (!send.preview) return;
      send.preview = null;
      if (send.reattach?.length) attachments.requireFiles(key, send.reattach);
      if (send.threadId === (active ?? activeBot)) refresh();
      return restoreDraft(key, send);
    }
  }
  if (buildingIssue?.key && frame.id === buildingIssue.key) {
    const build = buildingIssue;
    build.key = null;
    if (frame.error || !frame.result?.threadId) {
      buildingIssue = null;
      if (active && frame.error) {
        commandErrors.set(active, {
          reason: rpc.reason(frame.error, "Could not start a thread for this issue."),
          text: null,
        });
      }
      return;
    }
    const newThreadId = frame.result.threadId;
    build.threadId = newThreadId;
    build.linkKey = call("command.invoke", "threads.linkIssue", {
      threadId: newThreadId,
      issue: build.issue.url || build.issue.key,
    });
    timeline.patch(active ?? newThreadId, { openThread: newThreadId });
    return {
      restoreDraft: newThreadId,
      text: "Build " + build.title + "\n" + build.issue.url,
    };
  }
  if (buildingIssue?.linkKey && frame.id === buildingIssue.linkKey) {
    const build = buildingIssue;
    buildingIssue = null;
    if (frame.error && build.threadId) {
      const targetThreadId = build.threadId;
      const issueRef = build.issue.url || build.issue.key;
      commandErrors.set(targetThreadId, {
        reason: rpc.reason(frame.error, "Created the thread, but could not link the issue."),
        text: null,
        action: {
          key: "retry-link-issue",
          title: "Retry link",
          onPress() {
            if (buildingIssue) return;
            commandErrors.delete(targetThreadId);
            buildingIssue = {
              key: null,
              issue: build.issue,
              title: build.title,
              threadId: targetThreadId,
              linkKey: call("command.invoke", "threads.linkIssue", {
                threadId: targetThreadId,
                issue: issueRef,
              }),
            };
          },
        },
      });
    }
    return;
  }
  if (family?.key && frame.id === family.key) return familyChanged(frame);
  for (const start of sideStarts.values())
    if (start.key && start.key === frame.id) return sideChatStarted(start, frame);
  if (details?.chatsKey && frame.id === details.chatsKey) {
    details.chatsKey = null;
    details.sideChats = frame.result?.threads
      .filter((chat) => chat.latestRunId)
      .toReversed()
      .map((chat) => ({
        threadId: chat.threadId,
        title: chat.title,
        needsYou: chat.waitingForInput ? "input" : null,
        working: ACTIVE_RUN_STATUSES.has(chat.status),
      }));
    return;
  }
  if (deletion?.key && frame.id === deletion.key) return checkedDeletion(frame);
  if (ctxDeletion?.key && frame.id === ctxDeletion.key) {
    ctxDeletion = parseDeletion(ctxDeletion, frame);
    return;
  }
  if (ctxMeta?.key && frame.id === ctxMeta.key) {
    ctxMeta.key = null;
    if (!frame.error && frame.result?.thread) {
      ctxMeta.autoSettle = frame.result.thread.autoSettleDisabledAt == null;
    }
    return;
  }
  if (older?.key && frame.id === older.key) return prepend(frame);
  if (find?.pending && frame.id === find.pending.key) return found(frame);
  if (machine?.key && frame.id === machine.key) {
    machine = frame.error
      ? { error: rpc.reason(frame.error, "Machine unavailable") }
      : { name: frame.result.name };
    return;
  }
  if (folderApps?.key && frame.id === folderApps.key) {
    folderApps = frame.error ? {} : frame.result;
    return;
  }
  if (details?.openKey && frame.id === details.openKey) {
    details.openKey = null;
    if (frame.error) details.openError = rpc.reason(frame.error, "Could not open the folder.");
    else {
      if (folderApps) folderApps.preferred = frame.result.app;
      header.closeDetails();
    }
    return;
  }
  if (details?.branches?.key && frame.id === details.branches.key) {
    details.branches.key = null;
    if (frame.error)
      details.branches.error = rpc.reason(frame.error, "Could not read the branches.");
    else details.branches.refs = frame.result.refs;
    return;
  }
  if (details?.gitKey && frame.id === details.gitKey) {
    details.gitKey = null;
    details.repo = null;
    if (frame.error) details.gitError = rpc.reason(frame.error, "Could not read Git status.");
    else if (frame.result.isRepo) details.repo = { branch: frame.result.refName };
    return;
  }
  if (terminal?.receive(frame)) return;
  if (browser?.receive(frame) || float?.receive(frame)) return;
  if (device?.receive(frame)) return;
  if (avatars.receive(frame)) return;
  if (issueView.receiveComment(frame, issue) || issue?.receive(frame) || linked?.receive(frame))
    return;
  if (reader?.receive(frame) || previewed?.reader?.receive(frame)) return;
  if (media?.lists.receive(frame)) return;
  if (filling?.key && frame.id === filling.key) return contextRead(frame);
  if (media?.locating.has(frame.id)) return locatedAttachments(frame);
  for (const thread of kept.values())
    if (thread.stream === frame.id) {
      miss(thread, frame);
      return { sameStructure: true };
    }
  if (pullRequestSession.receivePost(frame) || pullRequest?.receive(frame)) return;
  if (comparison?.receive(frame)) return;
  if (commits.receive(frame) || attachments.receive(frame) || references.receive(frame)) return;
  if (secrets.keeping.has(frame.id) || answering.has(frame.id)) return receiveSecret(frame);
  if (!frame.chunk && edits.size) {
    for (const [threadId, edit] of edits) {
      if (frame.id !== edit.key) continue;
      const interrupted = frame.error && rpc.interrupted(frame.error);
      const error = !frame.error
        ? null
        : interrupted
          ? unknownOutcome
          : rpc.reason(
              frame.error,
              edit.deletion ? "Could not delete the thread." : "Could not update the thread.",
            );
      finishEdit(threadId, edit, error, interrupted);
      if (!error) edit.done?.(frame.result);
      if (edit.deletion?.deleted) return { deletedThread: threadId };
      return;
    }
  }
  if (presetCalls.has(frame.id)) {
    presetCalls.delete(frame.id);
    if (frame.error) {
      if (presetCalls.size === 0) pendingPresets = null;
    } else if (Array.isArray(frame.result?.presets)) {
      pendingPresets = frame.result.presets;
    }
    return;
  }
  if (agentChanges && frame.id === agentChanges) {
    if (!frame.chunk) {
      if (!rpc.interrupted(frame.error)) refreshModels();
      return;
    }
    catalogPending = false;
    catalogError = null;
    listAgents(frame.result.at(-1)?.item);
    return;
  }
  if (catalog && frame.id === catalog) {
    catalogPending = false;
    if (frame.error) {
      if (!rpc.interrupted(frame.error))
        catalogError = rpc.reason(frame.error, "Unable to load models.");
      return;
    }
    listAgents(frame.result);
  } else if (stream && frame.id === stream) {
    if (!frame.chunk) {
      loadError = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Thread updates stopped.");
      loaded = false;
      return;
    }
    const caughtUp = Date.now() - reopenedAt < CATCH_UP_MS;
    const used = meter?.usage;
    let turnEnded = false;
    reopenedAt = 0;
    if (caughtUp) timeline.reopen(active);
    let full = false;
    let deltas = null;
    let sameStructure = !caughtUp;
    for (const { item, sequence: at } of frame.result) {
      if (frame.id !== stream) break;
      if (at != null) sequence = at;
      if (
        item.kind === "event" &&
        item.event.type === "thread.deleted" &&
        item.event.payload.id === active
      )
        return { deletedThread: active };
      if (media && showsFile(item)) media.stale = true;
      if (item.event?.type === "provider-turn.updated" && item.event.payload.turnTokenUsage)
        turnEnded = true;
      const usage = meter?.usage;
      const thread = selectedThread;
      const checkpointed = checkpointStore.version;
      const work = updatesWork(item);
      const change = apply(item);
      if (change === true) {
        full = true;
        if (
          !work ||
          !activeRun() ||
          botAnswered() !== drawnAnswered ||
          meter?.usage !== usage ||
          selectedThread !== thread ||
          checkpointStore.version !== checkpointed
        )
          sameStructure = false;
      } else if (change) (deltas ??= new Set()).add(change.delta);
      else if (
        item.kind !== "text-delta" &&
        (item.kind !== "event" ||
          item.event.type.startsWith("provider-session.") ||
          meter?.usage !== usage ||
          selectedThread !== thread)
      )
        sameStructure = false;
    }
    if (media?.stale && media.open) listMedia();
    if (filling?.open && (turnEnded || meter?.usage !== used)) readContext();
    if (full || deltas) streamRevision++;
    if (rewinding?.threadId === active && rewound(rewinding)) {
      const restore = finishRewind();
      if (loaded) refresh();
      return restore;
    }
    if (!loaded) return;
    if (full) {
      const sending = submissions.get(active);
      const awaited = awaitingRun;
      const result = refresh();
      if (
        result ||
        !sameStructure ||
        frame.id !== stream ||
        submissions.get(active) !== sending ||
        awaitingRun !== awaited
      )
        return result;
      return { sameStructure };
    }
    if (deltas && !timeline.appendText(active, deltas)) return refresh();
    if (sameStructure && frame.id === stream) return { sameStructure };
  } else {
    const owner = [...pendings.keys()].find((each) => pendings.get(each).key === frame.id);
    if (owner === undefined) return;
    const pending = pendings.get(owner);
    const { id, text, model, rollback } = pending;
    if (id === "threads.place" && rpc.interrupted(frame.error) && retryLater(pending)) return;
    pendings.delete(owner);
    const submission = submissions.get(owner);
    if (frame.error) {
      const interrupted = rpc.interrupted(frame.error);
      const reason = interrupted
        ? unknownOutcome
        : rpc.reason(frame.error, "Command failed. Check the thread before trying again.");
      if (STARTS.has(id) || SENDS.has(id)) {
        const restore = recover(submission, reason, interrupted);
        if (STARTS.has(id)) created = null;
        return restore;
      }
      if (id === "threads.rollback" && rollbackDialog?.threadId === owner) {
        rollbackDialog = { ...rollbackDialog, pending: false, error: reason };
        return;
      }
      if (QUEUE_COMMANDS.has(id)) {
        queue.recordResult(owner, id, reason, text);
        return;
      }
      commandErrors.set(owner, { reason, text });
      if (id === "threads.setModel" && active === owner) modelChoice = null;
    } else if (id === "threads.rollback" && rollback.undoFiles) {
      rollbackNotice = { ...rollbackNotice, threadId: owner, restoredBefore: true };
      reloadChanges(owner);
    } else if (id === "threads.rollback") {
      rewinding = { ...rollback, threadId: owner, beforeRollback: frame.result?.beforeRollback };
    } else if (QUEUE_COMMANDS.has(id)) {
      queue.recordResult(owner, id, null);
    } else if (id === "threads.setModel") {
      if (active === owner && modelChoice && !sameModel(modelChoice, model))
        chooseModel(modelChoice);
    } else if (STARTS.has(id)) {
      const { threadId, machine: chosen } = frame.result;
      if (chosen && chosen !== "here") {
        placed.set(threadId, chosen);
        timeline.patch(threadId, { placed: chosen });
        if (frame.result.attachments)
          submission.attachments = attachments.pending(frame.result.attachments);
      }
      const source = submission.draftId;
      const choiceKey = submission.choiceKey;
      recoveries.delete(source);
      if (choiceKey) keepLastPick(source, choiceKey, created.configured);
      created.threadId = threadId;
      submissions.delete(owner);
      submissions.set(threadId, submission);
      submission.threadId = threadId;
      submission.draftId = null;
      submission.choiceKey = null;
      sendNow(submission, false);
      if (!active && activeDraft === submission.draftVersion && source === draftId)
        return { createdThread: threadId, source };
    } else if (id === "threads.fork") {
      const forkedId = frame.result?.threadId;
      if (forkedId && (!active || active === owner)) {
        if (placed.has(owner)) {
          placed.set(forkedId, placed.get(owner));
          timeline.patch(forkedId, { placed: placed.get(owner) });
        }
        timeline.patch(owner, { openThread: forkedId });
      }
    } else if (SENDS.has(id)) {
      if (frame.result.state === "waiting") {
        submissions.delete(owner);
        return refresh();
      }
      const { delivery, runId, messageId } = frame.result;
      botReached(submission, frame.result);
      if (delivery === "started" || delivery === "steered" || delivery === "queued")
        markOccupied(submission.threadId);
      if (delivery === "started" && active === submission.threadId) awaitingRun = runId;
      submission.queued = delivery === "queued";
      if (submission.queued) submission.launch = null;
      if (messageId) submission.messageId = messageId;
      else submissions.delete(owner);
      const awaitsBotThread = !active && submission.bot;
      if (!awaitsBotThread) refresh();
    }
  }
}

/** Whether a lost start goes out again: it keeps its request id, which starts one thread. */
function retryLater(pending) {
  if ((pending.retries ?? 0) >= RESENDS_MOST) return false;
  pending.retries = (pending.retries ?? 0) + 1;
  pending.lost = true;
  pending.key = null;
  return true;
}

function offline() {
  changeCards.disconnect();
  shownFiles.disconnect();
  draftCheckout.disconnect();
  for (const start of sideStarts.values()) start.key = null;
  remote.clear();
  away.clear();
  catalogs.clear();
  placing = null;
  machine = null;
  folderApps = null;
  details = null;
  ctxDeletion = null;
  ctxMeta = null;
  pendingFind = null;
  header.closeContext();
  terminal?.detach();
  terminal = null;
  pullRequest?.detach();
  pullRequest = null;
  browser?.detach();
  browser = null;
  float?.detach();
  float = null;
  device?.detach();
  device = null;
  linked = null;
  reader = null;
  previewed = null;
  if (media) {
    media.lists.disconnect();
    media.locating.clear();
    Object.assign(media, { stale: true, asked: new Set() });
  }
  if (filling) filling.key = null;
  leaveContext();
  comparison?.offline();
  issue?.detach();
  issue = null;
  avatars.offline();
  issueView.offline();
  pullRequestSession.offline();
  backgroundWork.offline();
  waitingForBots.offline();
  botMoving.offline();
  cloudStart.offline();
  commits.offline();
  attachments.offline();
  references.offline();
  answering.clear();
  for (const [id, edit] of edits) {
    if (edit.key) finishEdit(id, edit, unknownOutcome, true);
  }
  let restore;
  for (const id of secrets.keeping.keys()) restore = settleSecret(id, KEY_LOST) ?? restore;
  for (const [threadId, pending] of pendings) {
    const { id, text } = pending;
    if (STARTS.has(id) && retryLater(pending)) continue;
    pendings.delete(threadId);
    if (SENDS.has(id) || STARTS.has(id))
      restore = recover(submissions.get(threadId), unknownOutcome, true);
    else if (id === "threads.rollback" && rollbackDialog?.pending) {
      rollbackDialog = { ...rollbackDialog, pending: false, error: unknownOutcome };
    } else if (QUEUE_COMMANDS.has(id)) queue.recordResult(threadId, id, unknownOutcome, text);
    else commandErrors.set(threadId, { reason: unknownOutcome, text });
  }
  for (const send of [...recoveries.values(), ...overtaken]) {
    send.key = null;
    send.checkOnReconnect = !!send.clientId;
  }
  buildingIssue = null;
  if (!pendings.has("new")) created = null;
  for (const [threadId, submission] of submissions) {
    if (submission.messageId) submission.reconnected = true;
    else if (!pendings.has(threadId)) submissions.delete(threadId);
  }
  catalog = null;
  agentChanges = null;
  catalogPending = false;
  catalogError = null;
  presetCalls.clear();
  pendingPresets = null;
  seenModelPresets = null;
  stream = null;
  for (const thread of kept.values()) unfollow(thread);
  outgoing.length = 0;
  resetThread(active);
  return restore;
}

function namedAgents(list) {
  for (const provider of list ?? []) {
    provider.name ??= provider.id;
    provider.models ??= [];
  }
  return list ?? [];
}

function listAgents(list) {
  providers = namedAgents(list);
}

function followAgents() {
  catalogPending = true;
  agentChanges = call("stream.subscribe", "threads.providerChanges", {});
}

function refreshModels() {
  catalogError = null;
  catalogPending = true;
  catalog = call("command.invoke", "threads.providers", {});
}

function draftInput({
  project,
  projects,
  draftId: id,
  draftVersion,
  group,
  draftDetached,
  defaultWorkspace,
}) {
  const target =
    projects?.find((p) => p.id === project?.id) ?? (group && project ? project : noProject);
  return {
    group,
    draftDetached,
    defaultWorkspace,
    draftVersion,
    chosen: draftChoices.get(pickKey(id, draftChoiceKey(project?.id, group?.id))),
    project: projects ? target : project,
    projects: projects ? [noProject, ...projects] : [],
  };
}

function resolvePresets(input) {
  if (input.modelPresets !== seenModelPresets) {
    seenModelPresets = input.modelPresets;
    if (presetCalls.size === 0) pendingPresets = null;
  }
  return pendingPresets ?? (Array.isArray(input.modelPresets) ? input.modelPresets : []);
}

function presetActionsFor({ connected, hasSpacePresets }, currentPresets) {
  return {
    canReset: hasSpacePresets,
    save(preset) {
      if (!connected) return;
      const key = call("command.invoke", "threads.savePreset", preset);
      presetCalls.set(key, "save");
      if (preset.id) {
        const index = currentPresets.findIndex((p) => p.id === preset.id);
        pendingPresets =
          index >= 0 ? currentPresets.with(index, preset) : [...currentPresets, preset];
      } else {
        pendingPresets = [...currentPresets, { ...preset, id: "pending-" + key }];
      }
    },
    reorder(ids) {
      if (!connected) return;
      const byId = new Map(currentPresets.map((p) => [p.id, p]));
      const next = ids.map((id) => byId.get(id)).filter(Boolean);
      if (next.length !== currentPresets.length) return;
      const key = call("command.invoke", "threads.reorderPresets", { ids });
      presetCalls.set(key, "reorder");
      pendingPresets = next;
    },
    remove(id) {
      if (!connected) return;
      const key = call("command.invoke", "threads.removePreset", { id });
      presetCalls.set(key, "remove");
      pendingPresets = currentPresets.filter((p) => p.id !== id);
    },
    reset() {
      if (!connected) return;
      const key = call("command.invoke", "threads.resetPresets", {});
      presetCalls.set(key, "reset");
    },
  };
}

function draftChoiceKey(projectId, groupId) {
  if (groupId) return "new-group@" + JSON.stringify([projectId ?? null, groupId]);
  return projectId ? "new@" + projectId : "new";
}

/** What one draft chose for itself. The key without a draft holds the last pick a thread started on. */
function pickKey(id, choiceKey) {
  return "draft:" + id + " " + choiceKey;
}

function choiceFor(id, choiceKey) {
  const own = draftChoices.get(pickKey(id, choiceKey));
  if (own?.modelSelection) return own;
  return { ...draftChoices.get(choiceKey), ...own };
}

function parseModelSelection(value) {
  if (!value || typeof value !== "object") return undefined;
  if (!nonblank(value.instanceId) || !nonblank(value.model)) return undefined;
  let options;
  if (Array.isArray(value.options)) {
    const valid = [];
    for (const option of value.options.slice(0, 32)) {
      if (
        option &&
        typeof option === "object" &&
        nonblank(option.id) &&
        (typeof option.value === "string" ||
          typeof option.value === "boolean" ||
          (typeof option.value === "number" && Number.isFinite(option.value)))
      ) {
        valid.push({ id: option.id, value: option.value });
      }
    }
    if (valid.length) options = valid;
  }
  return {
    instanceId: value.instanceId,
    model: value.model,
    ...(options ? { options } : {}),
  };
}

/** What the details and the hover card call the machine a thread runs on. */
function machineOf({ threadId, machine: link = placed.get(threadId), machineLabel }) {
  return link ? { name: machineLabel ?? labelOf(link) } : machine;
}

function parseRuntimeMode(value) {
  return typeof value === "string" && ACCESS_MODES.has(value) ? value : undefined;
}

function setDraftChoice(key, patch) {
  const next = { ...draftChoices.get(key), ...patch };
  const modelSelection = parseModelSelection(next.modelSelection);
  const runtimeMode = parseRuntimeMode(next.runtimeMode);
  const choice = {};
  if (modelSelection) choice.modelSelection = modelSelection;
  if (modelSelection && typeof next.pickedOver === "string") choice.pickedOver = next.pickedOver;
  if (runtimeMode) choice.runtimeMode = runtimeMode;
  if (typeof next.worktree === "boolean") choice.worktree = next.worktree;
  if (nonblank(next.baseBranch)) choice.baseBranch = next.baseBranch;
  if (nonblank(next.machine)) choice.machine = next.machine;
  if (Object.keys(choice).length) draftChoices.set(key, choice);
  else draftChoices.delete(key);
}

function keepLastPick(id, key, configured) {
  const { modelSelection, pickedOver = configured } = choiceFor(id, key);
  draftChoices.delete(pickKey(id, key));
  draftChoices.delete(key);
  setDraftChoice(key, { modelSelection, pickedOver });
}

function draftComposer(view, input) {
  const { source, connected, projectReady } = input;
  const base = draftInput(input);
  if (draftFallbackVersion !== input.draftVersion) {
    draftFallbackVersion = input.draftVersion;
    draftFallbackDismissed = false;
  }
  let activeChoiceKey = draftChoiceKey(
    base.project ? timeline.draftProject(base, true)?.id : input.draftProjectId,
    base.group?.id,
  );
  const orderedProviders = orderProviders(providers, input.modelOrder);
  const shownProviders = visibleProviders(orderedProviders, input.hiddenModels);
  const currentPresets = resolvePresets(input);
  let activeFallback = null;
  let activeConfigured;
  const locked = !connected || pendings.has("new");
  const files = attachments.controls(draftId, call, locked);
  return timeline.draft(view, base, shownProviders, {
    loadError: input.projectError,
    refreshModels,
    allProviders: orderedProviders,
    presets: currentPresets,
    presetActions: presetActionsFor(input, currentPresets),
    catalogPending,
    catalogError,
    recovery: recoveries.get(draftId)?.groupId === draftGroup ? recoveryFor(draftId) : undefined,
    chooseGroup(group) {
      draftGroup = group?.id;
      timeline.patch("new", { draftDetached: !group });
      if (group) return;
      if (recoveries.get(draftId)?.groupId === base.group?.id && base.group)
        recoveries.delete(draftId);
    },
    draftId,
    refer: (selected, selection) =>
      placeOf(
        "new",
        selected?.noProject ? undefined : selected?.workspaceRoot,
        selection,
        [],
        input,
      ),
    ...files,
    ...pastesKeys("new", connected, "composer-" + draftId),
    commandError: commandErrorFor("new"),
    busy: files.busy || !projectReady,
    choicesLocked: locked || !base.project,
    previewFile,
    template(selected) {
      const key = draftChoiceKey(selected.id, base.group?.id);
      activeChoiceKey = key;
      if (draftFallbackKey !== key) {
        draftFallbackKey = key;
        draftFallbackDismissed = false;
      }
      const saved = choiceFor(draftId, key);
      const inherited =
        selected.noProject || selected.id === source?.projectId ? source?.modelSelection : null;
      const configured = selected.defaultModelSelection ?? input.defaultModel ?? null;
      activeConfigured = JSON.stringify(configured);
      const started = saved.pickedOver !== undefined;
      const lastPick = saved.pickedOver === activeConfigured ? saved.modelSelection : null;
      const resolved = resolveNewThreadModelSelection({
        defaultSelection: lastPick ?? configured ?? inherited,
        explicitSelection: (!started && saved.modelSelection) || null,
        fallbackSelection: input.fallbackModel ?? null,
        providers,
      });
      activeFallback =
        !draftFallbackDismissed && resolved.fallback
          ? {
              ...resolved.fallback,
              onUseDefault: () => {
                setDraftChoice(pickKey(draftId, key), {
                  modelSelection: resolved.fallback.defaultSelection,
                });
                draftFallbackDismissed = true;
              },
              onDismiss: () => {
                draftFallbackDismissed = true;
              },
            }
          : null;
      return {
        threadId: "new",
        runtimeMode: saved.runtimeMode ?? input.defaultPermissions ?? "approval-required",
        modelSelection: resolved.selection,
      };
    },
    fallbackNotice: () => activeFallback,
    access(mode) {
      setDraftChoice(pickKey(draftId, activeChoiceKey), { runtimeMode: mode });
    },
    model(selection) {
      setDraftChoice(pickKey(draftId, activeChoiceKey), { modelSelection: selection });
    },
    place(choice) {
      setDraftChoice(pickKey(draftId, activeChoiceKey), choice);
    },
    machines: base.group ? undefined : placements(input),
    checkout(selected, runsOn) {
      const place = connected ? checkoutOn(selected, runsOn) : null;
      draftCheckout.follow(place);
      const status = draftCheckout.status(place);
      return {
        ...status,
        isRepo: !!status,
        machine: likelyOn(runsOn),
        branches: draftCheckout.branches,
        forgetBranches: draftCheckout.forgetBranches,
      };
    },
    create(selected, workspace, text, { modelSelection, runtimeMode }, groupId, runsOn) {
      if (pendings.has("new") || !projectReady || !base.projects.includes(selected)) return;
      created = {
        threadId: "new",
        modelSelection,
        runtimeMode,
        project: selected,
        choiceKey: draftChoiceKey(selected.id, base.group?.id),
        configured: activeConfigured,
        input: {
          folder: selected.noProject ? null : selected.workspaceRoot,
          requestId: crypto.randomUUID(),
          ...(groupId && { groupId }),
          modelSelection,
          accessMode: runtimeMode,
          ...(!selected.noProject && workspace && { workspace }),
          ...(runsOn && runsOn !== "here" && { machine: runsOn }),
        },
      };
      submit({ threadId: "new" }, text, false);
    },
  });
}

/** The machine a new thread would run on now: the one Auto would choose, or the one picked. */
const likelyOn = (runsOn) => (runsOn === "auto" ? placing?.auto : runsOn);

/** The folder a new thread of `project` starts from on `runsOn`, once one is known. */
function checkoutOn(project, runsOn) {
  const link = likelyOn(runsOn);
  if (project.noProject || !link) return null;
  if (link === "here") return { folder: project.workspaceRoot };
  const candidate = placing?.candidates?.find((each) => each.machine === link);
  return candidate?.folder ? { folder: candidate.folder, link } : null;
}

/** What the header says a new thread starts from. */
function startOf(project, input) {
  const places = input.group ? undefined : placements(input);
  const {
    worktree,
    baseBranch,
    machine: runsOn,
  } = timeline.draftStart(
    project,
    input.defaultWorkspace,
    places,
    secrets.loose("composer-" + input.draftId).length > 0,
  );
  const name = runsOn === "here" ? machine?.name : machineTitle(runsOn, places.labels);
  const status = draftCheckout.status(checkoutOn(project, runsOn));
  return {
    room: input.room,
    machine: name && { name, icon: machineSymbol(runsOn, input.machineIcons ?? {}) },
    worktree: project.noProject ? undefined : worktree,
    branch: worktree ? (baseBranch ?? status?.branch) : status?.branch,
    changes: status?.changes,
  };
}

/** Where a new thread can run, or nothing when no machine is linked. */
function placements({
  machines,
  machineLabels = {},
  machineIcons = {},
  machinesAway,
  placement = {},
  draftVersion,
  projectReady,
}) {
  if (!machines?.length) return undefined;
  const uses = (name) => (placement[name] ?? "chosen") !== "chosen";
  return {
    names: machines,
    labels: machineLabels,
    icons: machineIcons,
    preferred: machines.some(uses) ? "auto" : "here",
    look(input) {
      const wanted = JSON.stringify(input);
      const asked = JSON.stringify([wanted, draftVersion, machines, machinesAway, placement]);
      if (projectReady && placing?.asked !== asked)
        placing = {
          ...(placing?.wanted === wanted && placing),
          wanted,
          asked,
          key: call("command.invoke", "threads.placeOptions", input),
        };
      return placing?.wanted === wanted ? placing : null;
    },
  };
}

function commandErrorFor(threadId) {
  const failure = commandErrors.get(threadId);
  if (!failure) return null;
  const dismiss = () => {
    if (commandErrors.get(threadId) === failure) commandErrors.delete(threadId);
  };
  return {
    key: "command-error",
    reason: failure.reason,
    dismiss,
    copy: failure.text ? copySubmission(failure.text, dismiss) : null,
    action: failure.action ?? null,
  };
}

function steeringCapability(provider) {
  let turns = null;
  for (const s of providerSessions.values()) {
    if (s.status !== "stopped" && s.status !== "error" && s.capabilities?.turns) {
      turns = s.capabilities.turns;
    }
  }
  turns ??= provider?.capabilities?.turns;
  if (!turns) return undefined;
  return (
    turns.supportsActiveSteering === true ||
    (turns.supportsInterrupt === true && turns.supportsSteeringByInterruptRestart === true)
  );
}

function content(view, input, drawing) {
  subagentsView.knowComputers(input.computers);
  const { thread, connected, draft, cwd } = input;
  if (draft && !(pendings.has("new") && activeDraft === submissions.get("new")?.draftVersion))
    return draftComposer(view, input);
  const bot = input.bot;
  const threadId = thread?.threadId ?? bot?.id ?? "new";
  const composer = bot?.id ?? (draft ? draftId : threadId);
  const pending = pendings.get(threadId);
  const submission = submissions.get(threadId);
  const unavailable = !connected || (!loaded && !!thread);
  const isHeld = !!bot?.isAway || !!bot?.moving;
  /** A message to a bot elsewhere is kept here until its machine takes it. */
  const cannotSend = !!bot?.moving || (bot?.machine ? !connected : unavailable);
  const running = unavailable || isHeld ? null : activeRun();
  const current =
    created?.threadId === threadId ? { ...created, ...thread } : (thread ?? { threadId });
  const savingModel = pending?.id === "threads.setModel" && !!modelChoice;
  const activeSelection = bot?.modelSelection ?? current.modelSelection;
  if (!savingModel && modelChoice && sameModel(modelChoice, activeSelection)) modelChoice = null;
  if (sameModel(nextModels.get(threadId), activeSelection)) nextModels.delete(threadId);
  const nextModel = nextModels.get(threadId);
  const modelSelection = nextModel ?? modelChoice ?? activeSelection ?? running?.modelSelection;
  const pickModel = (selection) => {
    if (running && selection.instanceId !== activeSelection?.instanceId)
      nextModels.set(threadId, selection);
    else chooseModel(selection);
  };
  const agents = agentsOf(threadId);
  const runsOn = running?.providerInstanceId ?? activeSelection?.instanceId;
  const waitsForRun = !!running && modelSelection?.instanceId !== runsOn;
  const steering = steeringCapability(agents.find((p) => p.id === runsOn));
  const recovery = recoveries.get(bot?.id ?? threadId);
  const holdingSnapshot = !!recovery?.preview && !recovery.canonical;
  const hasPendingRequest =
    !unavailable && !!requestCard.pending(Array.from(items.values()), decisions, runtimeRequests);
  const queueState = queue.derive({
    threadId,
    runs,
    messages,
    items,
    running,
    steering,
    selectedThread,
    departed: current?.move?.state === "departed",
    hasPendingRequest,
    bot,
  });
  const queueBusy = () => pendings.has(threadId);
  const waits = (runId) => !queueBusy() && runs.get(runId)?.status === "queued";
  if (!unavailable) {
    const ended = queuedEdit.follow(threadId, queueState.entries);
    if (ended) closeQueuedEdit(threadId, ended === "gone");
  }
  const queueRows = queue.render({
    threadId,
    state: queueState,
    sent: timeline.waiting(threadId),
    kept: bot?.machine && {
      rows: waitingForBots.of(bot.home, bot.botId, (submission ?? recovery?.preview)?.clientId),
      remove: waitingForBots.remove,
      again: waitingForBots.again,
    },
    running,
    busy: !!pending,
    unavailable: unavailable || isHeld,
    actions: {
      edit(entry) {
        if (!waits(entry.runId)) return;
        if (!queuedEdit.of(threadId)) timeline.parkDraft(threadId);
        queuedEdit.begin(threadId, entry);
      },
      move(runId, beforeRunId) {
        if (!waits(runId) || (beforeRunId !== null && !waits(beforeRunId))) return false;
        command("threads.moveQueued", { threadId, runId, beforeRunId });
        return true;
      },
      cancel(runId) {
        if (waits(runId)) command("threads.cancelQueued", { threadId, runId });
      },
      steer(runId) {
        const targetRunId = activeRun()?.id;
        if (targetRunId && waits(runId))
          command("threads.steerQueued", { threadId, runId, targetRunId });
      },
      start(runId) {
        if (!activeRun() && waits(runId)) command("threads.startQueued", { threadId, runId });
      },
      resume() {
        if (unavailable || pending || running || !queueState.paused) return;
        command("threads.startQueued", { threadId });
      },
    },
  });
  const edit = queuedEdit.of(threadId);
  const sendNew = (text, primary, reply, filesKey) =>
    submit(
      { threadId, bot },
      text,
      primary || waitsForRun,
      reply,
      !!running && steering === false,
      filesKey,
    );
  const editing = edit && {
    ...edit,
    onChange({ text }) {
      edit.text = text;
    },
    cancel() {
      closeQueuedEdit(threadId);
      timeline.focusComposer(threadId);
    },
    submit(text, primary) {
      if (queueBusy()) return;
      if (edit.left) {
        sendNew(text, primary, undefined, edit.files);
        return closeQueuedEdit(threadId);
      }
      const changes = queuedEdit.save(threadId, text);
      if (!changes) return closeQueuedEdit(threadId);
      command("threads.editQueued", { threadId, ...changes });
    },
  };
  const canCenterEmpty =
    !occupiedThreads.has(threadId) &&
    (loaded || emptyThreads.has(threadId) || !!thread?.empty) &&
    !submission &&
    !recovery?.preview;
  const orderedProviders = orderProviders(agents, input.modelOrder);
  const shownProviders = visibleProviders(orderedProviders, input.hiddenModels);
  const currentPresets = resolvePresets(input);
  const rewindBusy = unavailable || !!pending || !!running || !!rewinding;
  const shown = { thread: { ...current, modelSelection }, cwd };
  if (jump?.hit) jump.drawn = true;
  drawnAnswered = botAnswered();
  const actions = {
    drawing,
    dock: (node) => measure("composer", node),
    answered: drawnAnswered,
    refreshModels,
    allProviders: orderedProviders,
    presets: currentPresets,
    presetActions: presetActionsFor(input, currentPresets),
    find,
    jump: jump?.hit ? jump : null,
    catalogPending,
    catalogError,
    bot,
    rewind: bot
      ? null
      : {
          busy: rewindBusy,
          dialog: rollbackDialog?.threadId === threadId ? rollbackDialog : null,
          notice: rollbackNotice?.threadId === threadId ? rollbackNotice : null,
          version: checkpointStore.version,
          edit(target) {
            if (rewindBusy) return;
            rollbackDialog = { threadId, ...target, focusReturn: "rewind-" + target.messageItemId };
          },
          cancel() {
            if (!rollbackDialog?.pending) rollbackDialog = null;
          },
          confirm(restoreFiles) {
            if (!rollbackDialog || rewindBusy) return;
            const { turn, prompt } = rollbackDialog;
            rollbackDialog = { ...rollbackDialog, pending: true, error: null };
            const rolledBack = new Set();
            for (const candidate of runs.values())
              if (candidate.status === "rolled_back") rolledBack.add(candidate.id);
            command("threads.rollback", { threadId, turn, restoreFiles }, undefined, {
              turn,
              restoreFiles,
              prompt,
              rolledBack,
              failure: selectedThread?.rollbackFailure?.requestId,
            });
          },
          undoFiles() {
            if (rewindBusy || !rollbackNotice?.beforeRollback) return;
            command("threads.rollback", { threadId, turn: "beforeRollback" }, undefined, {
              undoFiles: true,
            });
          },
          dismiss() {
            rollbackNotice = null;
          },
        },
    activities: input.activities,
    commandError: commandErrorFor(threadId) ?? waitingError() ?? botMoving.error(bot),
    threadError:
      botHeld(bot, connected) ??
      threadError(threadId, connected, input.thread?.machineIcon) ??
      (bot || input.sideChatOf ? (editError(threadId) ?? historyError(threadId)) : null),
    fallbackNotice: bot
      ? null
      : liveFallback(threadId, modelSelection, input.defaultModel, input.fallbackModel, pickModel),
    background: () =>
      backgroundWork.state(threadId, running || unavailable || bot ? [] : leftRunning()),
    stopSubagent: unavailable ? null : backgroundWork.stopSubagent(threadId),
    failedRun: run?.status === "failed" && !submission ? run.id : null,
    limited: !run?.modelSelection || run.modelSelection.instanceId === modelSelection?.instanceId,
    limitRecovery:
      !bot && run?.status === "failed" && !submission && selectedThread
        ? {
            runId: run.id,
            resetAt: selectedThread.usageLimitResetAt ?? null,
            stoppedAt: run.completedAt ?? run.updatedAt ?? selectedThread.updatedAt ?? null,
            settled: !!selectedThread.settledAt,
            requestPending: hasPendingRequest,
            snoozedUntil: selectedThread.snoozedUntil ?? null,
            recovery: selectedThread.limitRecovery ?? null,
            pending: pending?.id === "threads.setLimitRecovery",
            onChange(update) {
              if (unavailable || pending) return;
              command("threads.setLimitRecovery", { threadId, ...update });
            },
          }
        : null,
    unavailable,
    refer: bot
      ? {
          ...placeOf(threadId, undefined, modelSelection, null),
          isBot: true,
          known: edit ? undefined : input.mentionTargets,
        }
      : edit
        ? { ...placeOf(threadId, cwd, modelSelection, [], input), commands: [] }
        : placeOf(
            threadId,
            cwd,
            modelSelection,
            [
              ...(agents.find(({ id }) => id === modelSelection?.instanceId)?.compactsContext
                ? ["compact"]
                : []),
              ...(input.sideChatOf ? [] : ["btw"]),
            ],
            input,
          ),
    editing,
    recovery: recoveryFor(bot?.id ?? threadId),
    draftId: draft ? draftId : undefined,
    ...attachments.controls(
      edit?.files ?? composer,
      bot && !edit ? call : callFor(threadId),
      !!pending || !!awaitingRun || cannotSend,
      cannotSend,
    ),
    ...pastesKeys(threadId, !unavailable && !isHeld, edit?.field ?? "composer-" + composer),
    ...(edit && secrets.loose(edit.field).length ? { busy: true } : {}),
    secretRequest: secretCard(threadId, unavailable),
    previewFile,
    previewStaged: bot && !edit ? previewStaged : undefined,
    follow: ({ href }) => timeline.patch(threadId, { openPanel: { kind: "link", url: href } }),
    openHere: input.browser
      ? ({ href }) =>
          timeline.patch(threadId, { openPanel: { kind: "link", url: href, here: true } })
      : undefined,
    show: jumpTo,
    running,
    older: older?.cursor && !holdingSnapshot ? older : null,
    steering: waitsForRun ? false : steering,
    queue: queueRows,
    hasQueue: queueRows.count > 0 || queueRows.errors.length > 0,
    elsewhere: !!current.machine,
    canCenterEmpty: !bot?.isCard && !bot?.hasRoutines && (!thread || canCenterEmpty),
    send: (text, primary, reply) => sendNew(text, primary, reply),
    sent: sentMessages,
    stop: pending ? undefined : () => command("threads.interrupt", { threadId, runId: running.id }),
    drawChange: changeCards.draw,
    sideChat:
      bot || input.sideChatOf
        ? null
        : (side) => {
            const files = side.text ? attachments.take(threadId, side.text) : null;
            const open = (asked) =>
              timeline.patch(threadId, {
                openPanel: {
                  kind: "side-chat",
                  side: files?.length
                    ? { ...asked, attachments: files.map(({ id }) => id) }
                    : asked,
                },
              });
            const holds = secrets.hold(side.text ?? "", {
              kept: (fill) => open({ ...side, text: fill(side.text) }),
              refused(reason, fill) {
                const text = "/btw " + fill(side.text);
                commandErrors.set(threadId, { reason, text });
                attachments.restore({ threadId, attachments: files });
                return { restoreDraft: threadId, text };
              },
            });
            if (!holds) open(side);
          },
    addToChat:
      input.sideChatOf && !input.isTask
        ? (message) => {
            timeline.patch(input.sideChatOf, {
              quoted: timeline.quoteOf(message),
              openPanel: { uncoverThread: true },
            });
          }
        : null,
    mostAccess: input.mostAccess,
    readOnly: runsOnItsOwn(selectedThread)
      ? {
          subagent: subagentsView.ordered(worksAs)[0] ?? {
            driver: agentsOf(threadId).find(
              ({ id }) => id === selectedThread.modelSelection.instanceId,
            )?.driver,
            providerInstanceId: selectedThread.modelSelection.instanceId,
            modelSelection: selectedThread.modelSelection,
          },
          providers: agentsOf(threadId),
          openParent: input.sideChatOf
            ? undefined
            : () => timeline.patch(threadId, { openThread: selectedThread.lineage.parentThreadId }),
          stop: backgroundWork.stopSubagent(threadId),
        }
      : null,
    fork: bot
      ? null
      : (runId) => {
          if (unavailable || pendings.has(threadId) || !runId) return;
          command("threads.fork", { threadId, runId });
        },
    forking: pending?.id === "threads.fork",
    savingModel,
    model: pickModel,
    access: (accessMode) => command("threads.setAccessMode", { threadId, accessMode }),
    answer(request) {
      if (pending) return null;
      const base = { threadId, requestId: request.requestId };
      return (payload) => {
        if (payload.kind === "approval") {
          command(
            "threads.respond",
            {
              ...base,
              decision: payload.decision,
              ...(payload.feedback ? { feedback: payload.feedback } : {}),
            },
            payload.feedback,
          );
        } else if (payload.cancel) {
          command("threads.respond", { ...base, decision: "cancel" });
        } else if (payload.skip) {
          command("threads.respond", { ...base, answers: {} });
        } else {
          command("threads.respond", { ...base, answers: payload.answers }, payload.note);
        }
      };
    },
  };
  const draw = (onto) => timeline.render(onto, shown, shownProviders, actions);
  if (drawing !== undefined) drawnThread = { drawing, draw };
  return draw(view);
}

function editError(threadId) {
  const edit = edits.get(threadId);
  return edit?.error
    ? { key: "edit-error", reason: edit.error, dismiss: () => edits.delete(threadId) }
    : null;
}

function threadError(threadId, connected, symbol = "machines") {
  if (active === threadId && loadError)
    return {
      key: "thread-error",
      reason: loadError,
      action: {
        key: "retry",
        title: "Reconnect",
        disabled: !connected,
        onPress: () => subscribe(threadId),
      },
    };
  if (active === threadId && away.has(threadId))
    return {
      key: "machine-away",
      symbol,
      reason:
        labelOf(placed.get(threadId)) + " isn’t answering. This thread continues when it does.",
    };
  return null;
}

function waitingError() {
  const reason = waitingForBots.error();
  return reason && { key: "waiting-error", reason, dismiss: waitingForBots.dismiss };
}

/** Says that the machine `bot` is on doesn't answer, and starts it when that can be done from here. */
function botAway(bot, connected) {
  const { machine: link, machineName, machineIcon, name } = bot;
  const reason = connected ? cloudStart.error(link) : null;
  if (reason) return { key: "start-error", reason, dismiss: () => cloudStart.dismiss(link) };
  const offer = connected ? cloudStart.offer(link) : null;
  return {
    key: "machine-away",
    symbol: machineIcon,
    reason: machineName + " isn’t answering. " + name + " continues when it does.",
    action: offer && {
      key: "machine-start",
      title: offer.isStarting ? "Starting…" : "Start",
      disabled: offer.isStarting,
      onPress: offer.ask,
    },
  };
}

/** Why `bot` can't work now, when it can't. */
function botHeld(bot, connected) {
  if (bot?.isAway) return botAway(bot, connected);
  return bot?.moving ? botMoving.state(bot, connected) : null;
}

/** What failed at the top of the thread, where the island above the composer would not be seen. */
function historyError(threadId) {
  if (active === threadId && older?.error && !find?.result?.history)
    return {
      key: "history-error",
      reason: older.error,
      action: {
        key: "history-retry",
        title: "Retry",
        disabled: !loaded || !!older.key,
        onPress: older.load,
      },
    };
  return null;
}

function headerFeedback(threadId) {
  const error = editError(threadId) ?? historyError(threadId);
  if (!error) return null;
  const { key, title, disabled, onPress } = error.action ?? {};
  return feedback(error.key, error.reason, {
    inline: true,
    dismiss: error.dismiss,
    action: error.action ? button({ key, title, compact: true, disabled, onPress }) : null,
  });
}

function liveFallback(threadId, modelSelection, defaultModel, fallbackModel, pickModel) {
  if (fallbackDismissed.has(threadId) || !fallbackModel || !modelSelection) return null;
  if (
    modelSelection.instanceId !== fallbackModel.instanceId ||
    modelSelection.model !== fallbackModel.model
  )
    return null;
  const { fallback } = resolveNewThreadModelSelection({
    defaultSelection: defaultModel ?? null,
    explicitSelection: null,
    fallbackSelection: fallbackModel,
    providers,
  });
  if (!fallback) return null;
  return {
    ...fallback,
    onUseDefault: () => {
      fallbackDismissed.add(threadId);
      pickModel(fallback.defaultSelection);
    },
    onDismiss: () => {
      fallbackDismissed.add(threadId);
    },
  };
}

function startSideChat({ threadId, tab: { id: tabId, side } }) {
  const { requestId, text, attachments: files, quote } = side;
  const start = sideStarts.get(requestId) ?? { threadId, tabId, requestId, quote, text, tries: 0 };
  sideStarts.set(requestId, start);
  if (start.key || start.error) return start;
  if (start.tries++ > RESENDS_MOST) {
    start.error = unknownOutcome;
    return start;
  }
  start.key = call("command.invoke", "threads.sideChat", {
    threadId,
    requestId,
    ...(text && { text }),
    ...(files?.length && { attachments: files }),
  });
  return start;
}

function sideChatStarted(start, { result, error }) {
  start.key = null;
  if (error) {
    if (!rpc.interrupted(error)) start.error = rpc.reason(error, "Try again.");
    return;
  }
  const { threadId, requestId, tabId, quote, text } = start;
  sideStarts.delete(requestId);
  if (placed.has(threadId)) placed.set(result.threadId, placed.get(threadId));
  if (quote) timeline.restoreReply(result.threadId, quote);
  if (!text) timeline.focusComposer(result.threadId);
  timeline.patch(threadId, { sideChat: { tabId, chat: result.threadId } });
}

/** What the side chat's tab shows until its chat is there: nothing, or why it couldn't start. */
function startingSideChat(input) {
  const start = input.connected ? startSideChat(input) : null;
  if (!start?.error) return box({ grow: 1 });
  return emptyState({
    key: "side-chat-failed",
    symbol: "comment",
    title: "Couldn’t start this side chat",
    detail: start.error,
    action: button({
      key: "side-chat-retry",
      title: "Try again",
      onPress() {
        start.error = null;
        start.tries = 0;
      },
    }),
  });
}

module.exports = {
  setRadius: require("./view").setRadius,
  setTypography: require("./view").setTypography,
  shortcuts: keymap.receive,
  render(view, input) {
    const driver = input.byProject
      ? providers.find((p) => p.id === input.thread.providerInstanceId)?.driver
      : null;
    return threadRow(view, { ...input, driver });
  },
  preview(view, input) {
    const there = catalogs.get(input.thread.machine)?.providers;
    return threadPreview(view, input, machineOf(input.thread), there ?? providers);
  },
  changes(since) {
    tellHeld();
    return timeline.changes(since);
  },
  panel,
  offline,
  receive,
  /** What this window shows, for the next one to draw before the kernel answers. */
  remember: () => JSON.stringify({ providers, thread: latestOfThread() }),
  recall(saved) {
    providers = [...saved.providers];
    recalled = saved.thread;
  },
  /** Asks for the open thread without waiting for the thread list to arrive. */
  connected() {
    if (active && !stream) subscribe(active);
  },
  draftState() {
    const sends = [];
    for (const [key, send] of recoveries) {
      if (send.recorded) continue;
      const { threadId, bot, text, clientId, edited, reattach, groupId } = send;
      const reply =
        send.preview || timeline.replyTarget(threadId) === send.reply?.target
          ? send.reply
          : undefined;
      sends.push({
        key,
        ...(bot && { bot, threadId }),
        machine: placed.get(threadId),
        text,
        clientId,
        edited,
        reattach,
        groupId,
        reply,
        preview: !!send.preview,
      });
    }
    for (const { threadId, bot, id, text, clientId, reattach } of overtaken)
      sends.push({
        key: threadId + "#" + id,
        machine: placed.get(threadId),
        threadId,
        bot,
        id,
        text,
        clientId,
        reattach,
      });
    for (const submission of submissions.values()) {
      if (submission.messageId) continue;
      const { bot, threadId } = submission;
      sends.push({
        key: submission.draftId ?? threadId,
        ...(bot && { bot, threadId }),
        machine: placed.get(submission.threadId),
        text: secrets.settled(submission.text),
        reply: submission.reply && {
          ...submission.reply,
          text: secrets.settled(submission.reply.text),
        },
        clientId: submission.clientId,
        groupId: submission.draftId ? created?.input.groupId : undefined,
        preview: true,
        reattach: submission.attachments?.map((file) => file.name),
      });
    }
    const choices = [...draftChoices].map(([key, choice]) => ({ key, ...choice }));
    return { sends, files: attachments.snapshot(), choices };
  },
  /** Moves what was being written to a bot along with it, from what the window called it before. */
  botMoved(from, to) {
    attachments.rename(from, to);
    const recovery = recoveries.has(to) ? null : recoveries.get(from);
    if (recovery) {
      recoveries.delete(from);
      recoveries.set(to, recovery);
    }
    for (const send of [recovery, ...overtaken]) if (send?.bot === from) send.bot = to;
    refresh();
  },
  /** Clears the draft `id`. Of those discarded before it, the ones `offered` can still come back. */
  discardDraft(id, offered) {
    for (const old of discarded.keys()) if (!offered.includes(old)) discarded.delete(old);
    const prefix = pickKey(id, "");
    const choices = [...draftChoices].filter(([key]) => key.startsWith(prefix));
    discarded.set(id, { files: attachments.discard(id), send: recoveries.get(id), choices });
    recoveries.delete(id);
    for (const [key] of choices) draftChoices.delete(key);
  },
  undoDiscard(id) {
    const { files, send, choices } = discarded.get(id);
    discarded.delete(id);
    attachments.load(files);
    if (send) recoveries.set(id, send);
    for (const [key, choice] of choices) draftChoices.set(key, choice);
  },
  restoreDrafts(state) {
    attachments.load(state?.files);
    draftChoices.clear();
    if (Array.isArray(state?.choices)) {
      for (const entry of state.choices) {
        if (typeof entry?.key !== "string" || !entry.key) continue;
        setDraftChoice(entry.key, entry);
      }
    }
    const restore = [];
    if (!Array.isArray(state?.sends)) return restore;
    for (const send of state.sends) {
      if (typeof send?.key !== "string" || !send.key || typeof send.text !== "string") continue;
      const { key, text } = send;
      if (typeof send.machine === "string") placed.set(send.threadId ?? key, send.machine);
      const reply =
        typeof send.reply?.text === "string" &&
        typeof send.reply.target?.quote === "string" &&
        typeof send.reply.target.preview === "string"
          ? send.reply
          : undefined;
      const clientId = typeof send.clientId === "string" ? send.clientId : null;
      const bot = typeof send.bot === "string" ? send.bot : undefined;
      const threadId = typeof send.threadId === "string" ? send.threadId : key;
      const reattach = Array.isArray(send.reattach)
        ? send.reattach.filter((name) => typeof name === "string").slice(0, 100)
        : send.reattach === true
          ? [""]
          : [];
      if (typeof send.threadId === "string" && typeof send.id === "string") {
        const { id } = send;
        const preview = clientId ? { text, threadId, clientId } : null;
        overtaken.push({
          threadId,
          bot,
          id,
          text,
          clientId,
          preview,
          reattach,
          checkOnReconnect: !!clientId,
          reason: unknownOutcome,
        });
        continue;
      }
      if (send.preview && !clientId) {
        if (reattach.length) attachments.requireFiles(key, reattach);
        restore.push(restoreDraft(key, { threadId, text, reply }));
      } else if (!send.preview && reply) timeline.restoreReply(threadId, reply.target);
      recoveries.set(key, {
        threadId,
        bot,
        text,
        reply,
        clientId,
        groupId: typeof send.groupId === "string" ? send.groupId : undefined,
        preview: send.preview && clientId ? { text, threadId, clientId } : null,
        reattach,
        edited: !!send.edited,
        checkOnReconnect: !!clientId,
        reason: unknownOutcome,
      });
    }
    return restore;
  },
  keepDraft,
  drain() {
    if (watched !== comparison) watched?.detach();
    watched = comparison;
    return outgoing.splice(0);
  },
  header(view, input) {
    if (input.thread?.machine) placed.set(input.thread.threadId, input.thread.machine);
    if (!input.thread) {
      details = null;
      header.reset();
      const base = draftInput(input);
      const project =
        created?.threadId === input.selected
          ? created.project
          : base.project
            ? timeline.draftProject(base, true)
            : input.project;
      const starting = project && created?.threadId !== input.selected;
      return header.draft(project, input.compact, starting ? startOf(project, input) : null);
    }
    const {
      thread: { threadId },
      connected,
    } = input;
    const project = input.project ?? (created?.threadId === threadId ? created.project : null);
    const folder = input.thread.worktreePath ?? project?.workspaceRoot;
    if (
      active !== threadId ||
      !connected ||
      (details && (details.threadId !== threadId || details.folder !== folder))
    ) {
      details = null;
      header.reset();
    }
    const ready = connected && loaded && active === threadId;
    const current = ready && selectedThread?.id === threadId;
    const subscription = stream;
    const idle =
      current &&
      !input.thread.working &&
      !activeRun() &&
      !awaitingRun &&
      pendings.get(threadId)?.id !== "threads.send";
    if (!idle || deletion?.folder !== folder || deletion?.branch !== input.thread.branch)
      deletion = null;
    if (idle && !deletion && !edits.get(threadId)?.key) checkDelete(input.thread, folder, true);
    const check = deletion;
    const latestChanges = ready
      ? checkpoints.derive({ thread: selectedThread, runs, store: checkpointStore }).latest
      : null;
    const openDiff =
      connected && folder
        ? (turn) => {
            requestedTurnDiff = { threadId, turn };
            timeline.patch(threadId, { openPanel: "diff" });
          }
        : undefined;
    return header(view, { ...input, project }, machineOf(input.thread), {
      details,
      scripts: input.terminal !== false && project?.scripts?.length ? project.scripts : [],
      addScript:
        input.terminal !== false && project && !input.thread.noProject && !input.thread.machine
          ? () => timeline.patch(threadId, { openProjectScripts: project.id })
          : undefined,
      providers: agentsOf(threadId),
      compactContext: idle ? () => compactContext(threadId) : undefined,
      folderApps: details?.folder && !input.thread.machine ? folderApps : null,
      branches: details?.folder && !details.noProject ? branchesOf(threadId) : undefined,
      openIn(app) {
        if (!details || details.openKey) return;
        details.openError = null;
        details.openKey = call("command.invoke", "projects.openIn", { cwd: details.folder, app });
      },
      notice: headerFeedback(threadId),
      changes: latestChanges,
      onOpenDiff: openDiff,
      context: ready ? meter?.usage : null,
      canDelete: idle && !check?.deleted,
      deletion: check,
      autoSettle: current ? selectedThread.autoSettleDisabledAt == null : null,
      find: connected ? openFind : undefined,
      subagents: ready
        ? {
            records: subagentsView.remaining(subagents),
            providers: agentsOf(threadId),
            open: (subagent) => openSubagent(threadId, subagent),
            openList: () =>
              timeline.patch(threadId, { openPanel: { kind: "subagents", side: null } }),
          }
        : null,
      loadDetails() {
        if (details) details.openError = null;
        refreshDetails();
        if (ready && older?.cursor) followFamily(threadId);
        rereadLinkedAgents(threadId);
        if (input.thread.unlisted && details && !details.chatsKey)
          details.chatsKey = call(
            "command.invoke",
            "threads.list",
            { sideChatsOf: threadId },
            undefined,
            placed.get(threadId),
          );
      },
      busy: !connected || !!edits.get(threadId)?.key,
      invoke(id, fields, done) {
        if (!connected || active !== threadId || edits.get(threadId)?.key) return;
        if (stream !== subscription) return;
        if (id === "threads.checkDelete") {
          if (!idle || !loaded || check !== deletion) return;
          if (check?.prefetch && check.key) check.prefetch = false;
          else checkDelete(input.thread, folder, false);
        } else if (id === "threads.delete") {
          if (!idle || !loaded || check !== deletion || !check || check.key) return;
          const { discardWorktree } = check;
          if ((!check.allowed && !discardWorktree) || fields?.discardWorktree !== discardWorktree)
            return;
          timeline.patch(threadId, { deleteError: null, deleting: true });
          check.allowed = false;
          const params = discardWorktree ? { threadId, discardWorktree } : { threadId };
          edits.set(threadId, {
            key: call("command.invoke", id, params),
            deletion: check,
            worktreePath: input.thread.worktreePath,
          });
        } else {
          if (id === "threads.setAutoSettle" && (!current || !loaded)) return;
          edits.set(threadId, {
            key: call("command.invoke", id, { threadId, ...fields }),
            done,
          });
        }
      },
    });
  },
  contextMenu(view, input) {
    if (!input.thread || !input.connected) {
      header.closeContext();
      return null;
    }
    const { thread, connected } = input;
    const { threadId } = thread;
    if (thread.machine) placed.set(threadId, thread.machine);
    const project = input.project ?? (created?.threadId === threadId ? created.project : null);
    const folder = thread.worktreePath ?? project?.workspaceRoot;
    const isActive = active === threadId;
    const current = isActive && loaded && selectedThread?.id === threadId;
    const idle = isActive
      ? current &&
        !thread.working &&
        !activeRun() &&
        !awaitingRun &&
        pendings.get(threadId)?.id !== "threads.send"
      : !thread.working;
    let check;
    if (isActive) {
      if (!idle || deletion?.folder !== folder || deletion?.branch !== thread.branch)
        deletion = null;
      if (idle && !deletion && !edits.get(threadId)?.key) checkDelete(thread, folder, true);
      check = deletion;
    } else {
      if (
        !idle ||
        ctxDeletion?.threadId !== threadId ||
        ctxDeletion?.folder !== folder ||
        ctxDeletion?.branch !== thread.branch
      )
        ctxDeletion = null;
      if (idle && !ctxDeletion && !edits.get(threadId)?.key)
        ctxDeletion = checkDeleteInto(null, thread, folder, true);
      check = ctxDeletion;
    }
    let autoSettle = null;
    if (current) {
      autoSettle = selectedThread.autoSettleDisabledAt == null;
    } else {
      if (!ctxMeta || ctxMeta.threadId !== threadId) {
        ctxMeta = {
          threadId,
          autoSettle: null,
          key: call("command.invoke", "threads.get", { threadId }),
        };
      }
      autoSettle = ctxMeta.autoSettle;
    }
    return header.contextMenu(
      view,
      { ...input, project },
      {
        canDelete: idle && !check?.deleted,
        deletion: check,
        autoSettle,
        find: connected
          ? () => {
              if (active === threadId) openFind();
              else {
                pendingFind = threadId;
                timeline.patch(threadId, { selectThread: true });
              }
            }
          : undefined,
        busy: !connected || !!edits.get(threadId)?.key,
        invoke(id, fields, done) {
          if (!connected || edits.get(threadId)?.key) return;
          if (id === "threads.checkDelete") {
            if (!idle) return;
            if (isActive) {
              if (!loaded || check !== deletion) return;
              if (check?.prefetch && check.key) check.prefetch = false;
              else checkDelete(thread, folder, false);
            } else {
              if (check !== ctxDeletion) return;
              if (check?.prefetch && check.key) check.prefetch = false;
              else ctxDeletion = checkDeleteInto(ctxDeletion, thread, folder, false);
            }
          } else if (id === "threads.delete") {
            const target = isActive ? deletion : ctxDeletion;
            if (!idle || check !== target || !check || check.key) return;
            const { discardWorktree } = check;
            if ((!check.allowed && !discardWorktree) || fields?.discardWorktree !== discardWorktree)
              return;
            timeline.patch(threadId, { deleteError: null, deleting: true });
            check.allowed = false;
            const params = discardWorktree ? { threadId, discardWorktree } : { threadId };
            edits.set(threadId, {
              key: call("command.invoke", id, params),
              deletion: check,
              worktreePath: thread.worktreePath,
            });
            header.closeContext();
            timeline.patch(threadId, { closeThreadMenu: input.token });
          } else {
            if (id === "threads.setAutoSettle" && ctxMeta?.threadId === threadId)
              ctxMeta.autoSettle = fields?.enabled ?? ctxMeta.autoSettle;
            edits.set(threadId, {
              key: call("command.invoke", id, { threadId, ...fields }),
              done,
              elsewhere: !isActive,
            });
          }
        },
      },
    );
  },
  quote: timeline.quote,
  /** Stops following the thread on screen, keeping what it showed for its return. */
  rest() {
    drawnThread = null;
    subscribe(null);
  },
  /** The side chat a tab of `input.threadId`'s panel shows, beside that thread. */
  sideChat(view, input, drawing) {
    if (drawnThread && drawnThread.drawing === drawing)
      return module.exports.thread(view, null, drawing);
    const { thread: parent, tab, ...rest } = input;
    if (parent.machine) placed.set(input.threadId, parent.machine);
    const { chat } = tab.side;
    if (!chat) {
      if (active) module.exports.rest();
      return startingSideChat(input);
    }
    const isTask = tab.kind === "subagents";
    const own = selectedThread?.id === chat ? selectedThread : parent;
    const thread = {
      ...parent,
      threadId: chat,
      title: tab.title,
      settledAt: null,
      branch: own.branch,
      worktreePath: own.worktreePath,
      modelSelection: own.modelSelection,
      providerInstanceId: own.providerInstanceId,
      runtimeMode: own.runtimeMode,
    };
    return module.exports.thread(
      view,
      {
        ...rest,
        ...(isTask && own.worktreePath && { cwd: own.worktreePath }),
        thread,
        sideChatOf: input.threadId,
        isTask,
        mostAccess: isTask ? undefined : parent.runtimeMode,
      },
      drawing,
    );
  },
  thread(view, input, drawing) {
    if (drawnThread && drawnThread.drawing === drawing)
      return underFloat([drawnThread.draw(view), filePreview(), timeline.fullPage(active, room)]);
    drawnThread = null;
    const { thread, connected, draft } = input;
    for (const [link, called] of Object.entries(input.machineLabels ?? {}))
      linkLabels.set(link, called);
    if (input.bot?.machine) linkLabels.set(input.bot.machine, input.bot.machineName);
    if (input.bot && thread) followBot(thread);
    else if (thread?.machine) placed.set(thread.threadId, thread.machine);
    if (
      terminal &&
      (!connected ||
        input.panel !== "terminal" ||
        thread?.threadId !== terminal.threadId ||
        input.cwd !== terminal.cwd)
    ) {
      terminal.detach();
      terminal = null;
    }
    if (
      pullRequest &&
      (!connected ||
        input.panel !== "pull-request" ||
        thread?.threadId !== pullRequest.threadId ||
        input.cwd !== pullRequest.cwd)
    ) {
      pullRequest.detach();
      pullRequest = null;
    }
    if (
      device &&
      (!connected || input.panel !== "device" || thread?.threadId !== device.threadId)
    ) {
      device.detach();
      device = null;
    }
    if (
      browser &&
      (!connected || input.panel !== "browser" || thread?.threadId !== browser.threadId)
    ) {
      browser.detach();
      browser = null;
    }
    if (
      issue &&
      (!connected ||
        input.panel !== "issue" ||
        thread?.threadId !== issue.threadId ||
        input.cwd !== issue.cwd)
    ) {
      issue.detach();
      issue = null;
    }
    if (
      !connected ||
      linked?.threadId !== thread?.threadId ||
      (input.panel !== "linked" && input.panel !== "issue" && input.panel !== "pull-request")
    )
      linked = null;
    if (media && input.panel !== "gallery") media.open = false;
    if (input.panel !== "context") leaveContext();
    if (input.panel !== "diff" || comparison?.threadId !== thread?.threadId) comparison = null;
    if (
      (input.panel !== "files" && input.panel !== "code" && input.panel !== "gallery") ||
      reader?.threadId !== thread?.threadId
    )
      reader = null;
    const left = activeBot ?? active ?? draftId;
    const botChanged = activeBot !== input.bot?.id;
    activeBot = input.bot?.id;
    if (input.bot?.machine) {
      placed.set(activeBot, input.bot.machine);
      if (connected) waitingForBots.follow();
    }
    if (!input.bot?.isAway) cloudStart.leave();
    if (activeBot && thread) botThreadStarted(activeBot, thread.threadId);
    if (active !== thread?.threadId || (connected && thread && !stream)) {
      if (active !== thread?.threadId) attachments.dismiss(left);
      if (connected) subscribe(thread?.threadId);
      else {
        resetThread(thread?.threadId);
        drawRecalled();
      }
    } else if (botChanged && !active) refresh();
    if (connected && pendingFind && active === pendingFind) {
      pendingFind = null;
      openFind();
    }
    if (connected && !agentChanges) followAgents();
    else if (connected && draft && activeDraft !== input.draftVersion) refreshModels();
    if (activeDraft !== input.draftVersion) {
      draftFallbackKey = undefined;
      if (draft) draftGroup = input.draftDetached ? undefined : input.group?.id;
    }
    activeDraft = input.draftVersion;
    if (draft) {
      if (input.draftId !== draftId) attachments.dismiss(draftId);
      draftId = input.draftId;
    }
    room = input.room;
    if (previewed && previewed.threadId !== (thread?.threadId ?? draftId)) previewed = null;
    if (connected && draft) machine ??= { key: call("command.invoke", "machines.status", {}) };
    if (!draft) draftCheckout.follow(null);
    if (connected && thread && !details && !draft && !input.bot && !input.sideChatOf) {
      machine ??= { key: call("command.invoke", "machines.status", {}) };
      folderApps ??= { key: call("command.invoke", "projects.apps", {}) };
      details = { threadId: thread.threadId, folder: input.cwd, noProject: thread.noProject };
      refreshDetails();
    }
    if (connected && thread && !draft) changeCards.follow();
    if (!draft) timeline.resetDraft();
    if (connected) reconnected();
    followFloat(thread?.threadId, input.floating);
    return underFloat([
      content(view, input, drawing),
      filePreview(),
      timeline.fullPage(active, room),
      cloudStart.dialog(),
    ]);
  },
};
