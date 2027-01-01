const onlyPage = require("@unblock/onlyPage");
const rpc = require("./rpc");
const { ago } = require("./time");
const {
  machineMenu,
  machineSymbol,
  machineTitle,
  settingsModelPicker,
  worksUnattended,
} = require("./pickers");
const {
  choiceMenu,
  choiceRow,
  createTriggerEditor,
  createTriggerKinds,
  describe,
  graceMenu,
  graceTitle,
  group,
  limitMenu,
  limitTitle,
  projectNames,
  sourceSymbol,
  startsWhen,
  triggerSymbol,
  until,
  waitingTitle,
} = require("./automation-triggers");
const {
  createRunHistory,
  createScheduling,
  historyChanged,
  isRunning,
  stateOf,
} = require("./automation-runs");
const createAgentRequest = require("./ask-agent");
const { categories, templates } = require("./automation-templates");
const {
  accessLevels,
  afterFrame,
  anchored,
  box,
  button,
  col,
  confirmDialog,
  divider,
  emptyState,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  input,
  label,
  menu,
  menuDivider,
  menuItem,
  pageHeader,
  radius,
  rich,
  row,
  rowPace,
  scrollStrip,
  segments,
  select,
  selectTrigger,
  settingsSwitch,
  textarea,
  tile,
  settingsControls,
  virtualRows,
  windowDrag,
} = require("./view");

const LIST_WIDTH = 440;
const MIN_LIST_WIDTH = 320;
const MIN_DETAIL_WIDTH = 400;
const ROW_HEIGHT = 77;
const DESCRIBE_HEIGHT = 48;
const LEVELS = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const WORKSPACES = [
  { value: "worktree", title: "New worktree" },
  { value: "folder", title: "Project folder" },
];
const THREADS = [
  { value: "new", title: "New each run" },
  { value: "continue", title: "Same thread" },
];
const titleOf = (options, value) => options.find((each) => each.value === value)?.title ?? value;
const lost = "Connection lost. Check the automation before trying again.";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const commandOf = (automation) =>
  automation.action?.kind === "command" ? automation.action : undefined;
const botOf = (automation) => {
  const action = commandOf(automation);
  return action?.command.startsWith("bots.") ? action.input.bot : undefined;
};

/** The name of the workflow an automation starts, or undefined. */
const workflowOf = (automation) => {
  const action = commandOf(automation);
  return action?.command === "workflows.start" ? action.input.workflow : undefined;
};

const dirty = (entry) => Object.keys(entry.edits).length > 0 || entry.triggers.changed();

const statusText = (content, color = "text-weaker") =>
  label(content, "count", { color, truncate: true, minW: 0 });

const dotted = (color, content) =>
  row({ align: "center", gap: 6, minW: 0 }, [
    box({ w: 6, h: 6, radius: 3, shrink: false, fill: color }),
    statusText(content, "text-weak"),
  ]);

function statusLine(automation, on, now) {
  if (!on) return statusText("Off");
  if (automation.waiting && !isRunning(automation)) {
    return dotted("status-warning", waitingTitle(automation));
  }
  const run = automation.lastRun;
  if (!run) {
    return statusText(automation.nextRunAt ? "Next run " + until(automation.nextRunAt, now) : "No runs yet"); // prettier-ignore
  }
  const state = stateOf(run);
  const active = run.status === "pending" || run.status === "running";
  const age = ago(run.finishedAt ?? run.createdAt).replace(/^J/, "j");
  return dotted(state.color, active ? state.title : (state.past ?? state.title) + " " + age);
}

const symbolTile = (symbol, color = "icon-strong") =>
  row(
    {
      w: 26,
      h: 26,
      center: true,
      shrink: false,
      radius: radius.md,
      fill: "bg-weak",
      shadow: "track",
    },
    [icon(symbol, color, 14)],
  );

function promptField(entry, text, placeholder, onText) {
  return box({ w: "full", px: 12, pt: 10, pb: 10, shrink: false }, [
    textarea({
      id: "automation-prompt-" + (entry.id ?? "new") + "-" + entry.version,
      name: "Prompt",
      plain: true,
      minH: 44,
      maxLines: 12,
      initial: text,
      transient: true,
      placeholder,
      onChange: ({ text: next }) => onText(next),
    }),
  ]);
}

module.exports = function createPage({
  invoke,
  subscribe,
  unsubscribe,
  enabled,
  ctx,
  open: openPage,
  openSettings,
  openThread: showThread,
}) {
  let stream = null;
  let synced = false;
  const automations = new Map();
  const revisions = new Map();
  let revision = 0;

  const kinds = createTriggerKinds(invoke);
  const scheduling = createScheduling({ prefix: "automation", invoke, ctx });
  const history = createRunHistory({
    prefix: "automation",
    invoke,
    openThread: (threadId, machine) => showThread(threadId, linkTo(machine)?.name),
    working: (threadId) => !!ctx.threads.get(threadId)?.working,
  });
  const nameProject = projectNames(ctx);

  const botById = (id) => ctx.bots.find((bot) => bot.id === id);
  let providers = null;
  let providersKey = null;
  let providersError = null;
  let machine = null;
  let machineKey = null;
  let links = [];
  let linksKey = null;
  /** What threads.placeOptions said of the machines the open automation could run on. */
  let places = null;

  let area = "tasks";
  let screen = "list";
  let selectedId = null;
  let shownId = null;
  let detailVersion = 0;
  let opened = false;
  const pace = rowPace({ first: 4, next: Infinity, height: ROW_HEIGHT });
  let reading = false;
  let tab = "settings";
  let category = categories[0];
  let openMenu = null;
  let renaming = false;
  let removing = null;
  let error = null;

  const forms = new Map();
  let formVersion = 0;
  let created = null;
  const toggles = new Map();
  let starting = null;
  let duplicating = null;
  let request = "";
  let requestVersion = 0;
  const agent = createAgentRequest({ invoke, openThread: showThread });
  let workflows = null;
  /** The names of the workflows there are, for telling an automation whose workflow is gone. */
  const listed = { names: null, key: null, stale: false };

  /** The Workflows tab, whose code loads the first time it is opened. */
  const workflowsTab = () =>
    (workflows ??= require("./workflows")({
      invoke,
      subscribe,
      unsubscribe,
      enabled,
      ctx,
      openPage,
      openThread: showThread,
      openSettings,
      kinds,
      nameProject,
      chatModel,
      readyAccess,
      setup: {
        controls: workControls,
        readyModel,
        readyProviders,
        startingAccess,
        startingProject,
        repositoryOn,
        readMachine,
      },
      automations: {
        all: () => [...automations.values()],
        workflowOf,
        named: (names) => {
          listed.names = names;
          listed.key = null;
        },
        version: () => revision + "," + toggles.size,
        on: (automation) => toggles.get(automation.id)?.enabled ?? automation.enabled,
        turn: setEnabled,
        answered,
        drop,
        modelsRead: () => !!providers,
        readModels: () => {
          if (!providers) readProviders();
        },
      },
    }));

  function closeMenus() {
    openMenu = null;
    renaming = false;
    form()?.triggers.closeMenus();
  }

  function follow() {
    if (!ctx.connected) return;
    if (!stream) stream = subscribe("automations.all", {});
    kinds.load();
    if (area === "workflows") workflowsTab().follow();
    else readWorkflows();
    if (opened) readForDetail();
    scheduling.follow(automations.get(selectedId));
    if (selectedId) history.follow(selectedId);
  }

  function readForDetail() {
    if (!ctx.connected) return;
    readMachine();
    if (!providers) readProviders();
  }

  function readMachine() {
    if (!ctx.connected || !enabled("machines")) return;
    machineKey = invoke("machines.status", {});
    linksKey = invoke("machines.links", {});
  }

  function readProviders() {
    if (providersKey) return;
    providersError = null;
    providersKey = invoke("threads.providers", {});
  }

  function start(target) {
    if (target?.automationId) {
      area = "tasks";
      workflows?.hide();
      screen = "list";
      choose(target.automationId);
    } else if (target?.create) {
      area = "tasks";
      workflows?.hide();
      startNew();
    }
    follow();
  }

  function hide() {
    scheduling.follow(null);
    closeMenus();
    removing = null;
    if (stream) unsubscribe(stream);
    stream = null;
    synced = false;
    opened = false;
    pace.reset();
    shownId = null;
    workflows?.hide();
  }

  function disconnect() {
    scheduling.follow(null);
    stream = providersKey = machineKey = linksKey = places = null;
    kinds.disconnect();
    history.disconnect();
    if (toggles.size || starting || duplicating || removing?.key) error = lost;
    toggles.clear();
    starting = null;
    duplicating = null;
    removing = null;
    agent.disconnect();
    workflows?.disconnect();
    listed.key = null;
    for (const each of [...forms.values(), created]) {
      if (!each) continue;
      each.triggers.disconnect();
      if (each.saving) {
        each.saving = null;
        each.error = lost;
      }
    }
  }

  /** The tasks: an automation that starts a workflow belongs to it, on the other tab. */
  const ordered = () => [...automations.values()].filter((each) => !ownedByWorkflow(each));

  function ownedByWorkflow(automation) {
    const name = workflowOf(automation);
    if (name === undefined || !enabled("workflows")) return false;
    return !listed.names || listed.names.has(name);
  }

  function readWorkflows() {
    if (!ctx.connected || !enabled("workflows")) return;
    if (listed.key) {
      listed.stale = true;
      return;
    }
    listed.stale = false;
    if ([...automations.values()].some((each) => workflowOf(each) !== undefined))
      listed.key = invoke("workflows.list", {});
  }

  function put(automation) {
    const before = automations.get(automation.id);
    automations.set(automation.id, automation);
    revisions.set(automation.id, ++revision);
    const workflow = workflowOf(automation);
    if (workflow !== undefined && !listed.key && !listed.names?.has(workflow)) readWorkflows();
    const open = forms.get(automation.id);
    if (open && !open.triggers.changed() && !same(before?.triggers, automation.triggers)) {
      open.triggers.set(automation.triggers);
    }
    if (open && before?.prompt !== automation.prompt) open.version = ++formVersion;
    if (automation.id === selectedId) {
      scheduling.follow(automation);
      if (historyChanged(before, automation)) history.follow(automation.id);
    }
  }

  function drop(id) {
    const gone = automations.get(id);
    if (!gone) return;
    const at = ordered().findIndex((each) => each.id === id);
    automations.delete(id);
    revisions.delete(id);
    revision++;
    toggles.delete(id);
    if (forms.get(id) && dirty(forms.get(id))) {
      error = "“" + gone.name + "” was deleted, along with the changes you hadn’t saved.";
    }
    forms.delete(id);
    if (removing?.automation.id === id) removing = null;
    if (selectedId !== id) return;
    closeMenus();
    reading = false;
    choose((ordered()[at] ?? ordered()[at - 1])?.id ?? null, false);
  }

  function change(item) {
    if (item._tag === "Snapshot") {
      const kept = new Set(item.documents.map((each) => each.id));
      for (const id of automations.keys()) if (!kept.has(id)) drop(id);
      const documents = item.documents.toSorted((a, b) => a.createdAt - b.createdAt);
      for (const document of documents) put(document);
      synced = true;
      settleSelection();
    } else if (item._tag === "Put") {
      put(item.document);
      settleSelection();
    } else if (item._tag === "Deleted") drop(item.key);
  }

  function settleSelection() {
    const tasks = ordered();
    if (tasks.some((each) => each.id === selectedId)) return;
    const first = tasks[0]?.id ?? null;
    if (first !== selectedId) choose(first, false);
  }

  /** Takes a command's answer unless the stream already showed something newer. */
  function answered(automation) {
    if (!automation) return;
    const known = automations.get(automation.id);
    if (!known || automation.updatedAt > known.updatedAt) put(automation);
  }

  function choose(id, show = true) {
    if (id !== selectedId) {
      const left = forms.get(selectedId);
      if (left && !dirty(left) && !left.saving) forms.delete(selectedId);
      selectedId = id;
      scheduling.follow(automations.get(id));
      tab = automations.get(id)?.lastRun?.status === "failed" ? "runs" : "settings";
      if (ctx.connected) history.follow(id);
    }
    closeMenus();
    if (show) reading = true;
  }

  const projectOf = (id) => ctx.projects.get(id);
  const projectTitle = (id) => projectOf(id)?.title ?? (ctx.projectsReady ? "Deleted project" : "");

  function readyModel(projectId, suits = worksUnattended) {
    const chosen = [
      projectOf(projectId)?.defaultModelSelection,
      ctx.preferences["threads.defaultModel"],
    ].find(
      (each) =>
        each?.instanceId &&
        each.model &&
        suits(providers?.find(({ id }) => id === each.instanceId)),
    );
    if (chosen) return chosen;
    const [provider] = readyProviders(suits);
    return provider ? { instanceId: provider.id, model: provider.models[0].slug } : null;
  }

  /** For a chat with the person, who asks an agent to write something. */
  const chatModel = () => readyModel(null, () => true);

  function readyAccess(projectId) {
    return (
      projectOf(projectId)?.defaultAccessMode ??
      ctx.preferences["threads.defaultPermissions"] ??
      "approval-required"
    );
  }

  /** A new automation works unattended, so it gets full access only when someone picks it. */
  const startingAccess = (projectId) => {
    const access = readyAccess(projectId);
    return access === "full-access" ? "auto" : access;
  };

  const repositoryOn = (projectId) => (host) => {
    const identity = projectOf(projectId)?.repositoryIdentity;
    return identity?.canonicalKey?.startsWith(host + "/") ? identity.displayName : undefined;
  };

  /** What the user is changing: `edits` over `base`, which for a saved automation is the live one. */
  function newForm(id, base) {
    const entry = {
      id,
      base,
      edits: {},
      saving: null,
      error: null,
      version: ++formVersion,
      triggers: createTriggerEditor({
        prefix: "automation",
        invoke,
        kinds,
        name: nameProject,
        automationId: () => id,
        repositoryOn: (host) => repositoryOn(valuesOf(entry).projectId)(host),
        connect: openSettings,
        hovered: onlyPage,
        changed: () => {
          entry.error = null;
        },
      }),
    };
    return entry;
  }

  function form(id = selectedId) {
    if (screen === "form") return created;
    const automation = automations.get(id);
    if (!automation) return null;
    let entry = forms.get(id);
    if (!entry) {
      entry = newForm(id, null);
      entry.triggers.set(automation.triggers);
      forms.set(id, entry);
    }
    return entry;
  }

  const valuesOf = (entry) => ({ ...(entry.base ?? automations.get(entry.id)), ...entry.edits });
  function edit(entry, field, value) {
    const saved = entry.id ? automations.get(entry.id)[field] : undefined;
    if (entry.id && same(field === "runsOn" ? (saved ?? "auto") : saved, value))
      delete entry.edits[field];
    else entry.edits[field] = value;
    entry.error = null;
  }

  function startingProject() {
    const active = ctx.activeThread;
    return (
      (active && !active.noProject && projectOf(active.projectId)?.id) ||
      ctx.projects.values().next().value?.id
    );
  }

  function startNew(template) {
    const projectId = startingProject();
    created = newForm(null, {
      name: template?.title ?? "",
      prompt: template?.prompt ?? "",
      projectId,
      modelSelection: readyModel(projectId),
      accessMode: startingAccess(projectId),
      workspace:
        template?.workspace ??
        (projectOf(projectId)?.defaultThreadEnvMode === "local" ? "folder" : "worktree"),
      threadMode: "new",
      missedGraceMinutes: 360,
    });
    if (template) created.triggers.startFrom(template.trigger);
    else created.triggers.startWith("schedule");
    screen = "form";
    closeMenus();
  }

  function openNew() {
    screen = ordered().length ? "new" : "list";
    opened = false;
    error = null;
    closeMenus();
    if (ctx.connected) kinds.recheck();
    onlyPage();
  }

  function backToList() {
    screen = "list";
    created = null;
    error = null;
    shownId = null;
    closeMenus();
  }

  function missing(entry, values) {
    if (!values.name.trim()) return "Enter a name.";
    const action = commandOf(values);
    if (action) {
      return action.command === "bots.send" && !action.input.text?.trim()
        ? "Enter what to tell the bot."
        : null;
    }
    if (!values.prompt.trim()) return "Enter what each thread should do.";
    if (!entry.id && !projectOf(values.projectId)) return "Choose a project.";
    if (elsewhere(values) && values.accessMode !== "full-access")
      return placeTitle(values) + " needs full access.";
    return values.modelSelection ? null : "Choose a model.";
  }

  function save(entry) {
    if (entry.saving || !ctx.connected) return;
    closeMenus();
    const values = valuesOf(entry);
    const { triggers, error: problem } = entry.triggers.result();
    entry.error = problem ?? missing(entry, values);
    if (entry.error) return;
    if (entry.id) {
      const sent = { ...entry.edits };
      entry.saving = {
        sent,
        key: invoke("automations.update", {
          automationId: entry.id,
          ...sent,
          ...(entry.triggers.changed() ? { triggers } : {}),
        }),
      };
      return;
    }
    entry.saving = {
      key: invoke("automations.create", {
        ...values,
        name: values.name.trim(),
        triggers,
      }),
    };
  }

  function finishSave(entry, frame) {
    const { sent } = entry.saving;
    entry.saving = null;
    if (frame.error) {
      entry.error = rpc.reason(
        frame.error,
        entry.id ? "Couldn’t save the automation." : "Couldn’t create the automation.",
      );
      return;
    }
    const { automation } = frame.result;
    const known = new Set((automations.get(automation.id)?.triggers ?? []).map((each) => each.id));
    if (entry.id) {
      for (const [field, value] of Object.entries(sent)) {
        if (same(entry.edits[field], value)) delete entry.edits[field];
      }
      if (Object.hasOwn(sent, "prompt") || Object.hasOwn(sent, "action"))
        entry.version = ++formVersion;
    } else {
      created = null;
      screen = "list";
    }
    answered(automation);
    choose(automation.id);
    const webhook = automation.triggers.findIndex(
      (each) => each.kind === "webhook" && !known.has(each.id),
    );
    const open = form();
    if (webhook >= 0) {
      tab = "settings";
      open.triggers.set(automation.triggers, webhook);
    } else if (entry.id) open.triggers.set(automation.triggers);
  }

  function setEnabled(automation, next = !automation.enabled) {
    if (!ctx.connected || toggles.has(automation.id)) return;
    error = null;
    toggles.set(automation.id, {
      enabled: next,
      key: invoke("automations.setEnabled", { automationId: automation.id, enabled: next }),
    });
  }

  function runNow(automation) {
    if (starting || !ctx.connected) return;
    error = null;
    starting = {
      id: automation.id,
      key: invoke("automations.run", { automationId: automation.id }),
    };
  }

  function duplicate(automation) {
    if (duplicating || !ctx.connected) return;
    error = null;
    duplicating = {
      id: automation.id,
      key: invoke("automations.duplicate", { automationId: automation.id }),
    };
  }

  function remove() {
    const { automation } = removing;
    const bot = botOf(automation);
    removing.error = null;
    removing.key = botById(bot)?.routines?.includes(automation.id)
      ? invoke("bots.removeRoutine", { bot, automationId: automation.id })
      : invoke("automations.remove", { automationId: automation.id });
  }

  function ask() {
    const text = request.trim();
    const modelSelection = chatModel();
    if (!text || !modelSelection || !ctx.connected) return;
    agent.start(
      "Set up a task: " + text,
      "The user wants an automation. Make it with automations.create. automations.triggers lists what can start it, and projects.list the projects it can work in. Use accessMode auto or lower unless they asked for full access. Ask if the project or when it should run isn’t clear.",
      {
        modelSelection,
        accessMode: readyAccess(null),
        onOpen: () => {
          request = "";
          requestVersion++;
          backToList();
        },
      },
    );
  }

  function receive(frame) {
    if (frame.id === stream && stream) {
      if (frame.chunk) for (const { item } of frame.result) change(item);
      else {
        stream = null;
        error = "Couldn’t follow the automations.";
      }
      return true;
    }
    if (
      kinds.receive(frame) ||
      history.receive(frame) ||
      scheduling.receive(frame) ||
      agent.receive(frame)
    )
      return true;
    if (listed.key && frame.id === listed.key) {
      listed.key = null;
      if (listed.stale) readWorkflows();
      if (!frame.error) listed.names = new Set(frame.result.workflows.map((each) => each.name));
      settleSelection();
      return true;
    }
    if (workflows?.receive(frame)) {
      settleSelection();
      return true;
    }
    for (const entry of [...forms.values(), created]) {
      if (!entry) continue;
      if (entry.saving && frame.id === entry.saving.key) {
        finishSave(entry, frame);
        return true;
      }
      if (entry.triggers.receive(frame)) return true;
    }
    if (providersKey && frame.id === providersKey) {
      providersKey = null;
      if (frame.error) providersError = rpc.reason(frame.error, "Couldn’t read the models.");
      else {
        providers = frame.result;
        if (created && !created.base.modelSelection) {
          created.base.modelSelection = readyModel(created.base.projectId);
        }
        workflows?.modelsRead();
      }
      return true;
    }
    if (machineKey && frame.id === machineKey) {
      machineKey = null;
      machine = frame.result ?? null;
      return true;
    }
    if (linksKey && frame.id === linksKey) {
      linksKey = null;
      if (!frame.error) links = frame.result.links.filter((each) => each.machine && !each.ended);
      return true;
    }
    if (places?.key && frame.id === places.key) {
      const { wanted } = places;
      places = frame.error
        ? { wanted, error: rpc.reason(frame.error, "Couldn’t check the machines.") }
        : { wanted, ...frame.result };
      return true;
    }
    for (const [id, toggle] of toggles) {
      if (toggle.key !== frame.id) continue;
      toggles.delete(id);
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t change the automation.");
      else answered(frame.result.automation);
      return true;
    }
    if (starting && frame.id === starting.key) {
      const { id } = starting;
      starting = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t run the automation.");
      else if (id === selectedId) history.follow(id);
      return true;
    }
    if (duplicating && frame.id === duplicating.key) {
      const { id } = duplicating;
      duplicating = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t duplicate the automation.");
      else {
        answered(frame.result.automation);
        if (id === selectedId) choose(frame.result.automation.id);
      }
      return true;
    }
    if (removing?.key && frame.id === removing.key) {
      removing.key = null;
      if (frame.error) removing.error = rpc.reason(frame.error, "Couldn’t delete it.");
      else drop(removing.automation.id);
      return true;
    }
    return false;
  }

  function where(automation) {
    const action = commandOf(automation);
    if (!action) return projectTitle(automation.projectId);
    const bot = botById(botOf(automation));
    if (action.command === "bots.send") return "message " + (bot?.name ?? "a deleted bot");
    if (action.command === "bots.consolidate") {
      return "review the memory of " + (bot?.name ?? "a deleted bot");
    }
    return "run " + action.command;
  }

  function listRow(automation, now, last) {
    const selected = automation.id === selectedId;
    const on = toggles.get(automation.id)?.enabled ?? automation.enabled;
    const [trigger] = automation.triggers;
    return box({ w: "full", px: 10, pt: 1, pb: last ? 10 : 1, shrink: false }, [
      row(
        {
          key: automation.id,
          role: "button",
          label: automation.name,
          selected,
          focusable: true,
          w: "full",
          px: 12,
          py: 10,
          gap: 12,
          align: "start",
          radius: radius.lg,
          fill: selected ? "surface-1" : undefined,
          shadow: selected ? "raised" : undefined,
          hover: selected ? undefined : "surface-hover",
          press: "surface-press",
          hoverTransition: 0.075,
          onPress: () => {
            error = null;
            choose(automation.id);
            onlyPage();
          },
        },
        [
          row({ w: 16, h: 18, center: true, shrink: false }, [
            icon(
              triggerSymbol(trigger, kinds.of(trigger.kind)),
              on ? "icon-strong" : "icon-base",
              14,
            ),
          ]),
          col({ grow: 1, minW: 0, gap: 2 }, [
            label(automation.name, "settingGroup", {
              color: on ? "text-strong" : "text-weak",
              truncate: true,
            }),
            label(
              [
                startsWhen(automation, kinds, {
                  now,
                  name: nameProject,
                  place: commandOf(automation) ? undefined : projectTitle(automation.projectId),
                }),
                where(automation),
              ]
                .filter(Boolean)
                .join(" · "),
              "meta",
              { truncate: true },
            ),
            box({ w: "full", pt: 3 }, [statusLine(automation, on, now)]),
          ]),
          settingsSwitch({
            key: "automation-switch-" + automation.id,
            title: (on ? "Turn off " : "Turn on ") + automation.name,
            compact: true,
            checked: on,
            disabled: !ctx.connected,
            onPress: () => setEnabled(automation),
          }),
        ],
      ),
    ]);
  }

  const versionOf = (automation, minute) =>
    [
      minute,
      ctx.connected,
      kinds.version(),
      revisions.get(automation.id),
      automation.id === selectedId,
      toggles.get(automation.id)?.enabled ?? "",
      where(automation),
    ].join("\0");

  function list(chrome, width) {
    pace.begin();
    const items = ordered();
    const now = Date.now();
    const minute = Math.floor(now / 60000);
    const versions = items.map(
      (each, index) => versionOf(each, minute) + (index === items.length - 1 ? "\0last" : ""),
    );
    return col({ key: "automations-list", w: width, h: "full", pt: 9, shrink: false }, [
      virtualRows(
        { instantHeight: true },
        {
          key: "automation-rows",
          scrollY: false,
          shrink: false,
          count: items.length,
          estimatedRowHeight: ROW_HEIGHT,
          version: [items.length],
          rowKey: (index) => items[index].id,
          rowVersions: items.map(({ id }, index) => pace.version(id, versions[index])),
          renderRow: (index) =>
            pace.row(items[index].id, () =>
              chrome.memo(items[index].id, [versions[index]], () =>
                listRow(items[index], now, index === items.length - 1),
              ),
            ),
        },
      ),
    ]);
  }

  /** Draws the rest of what just opened a frame later, so no one frame draws it all. */
  const afterOpening = () =>
    opened
      ? null
      : afterFrame({
          key: "automations-opened-" + screen,
          next: true,
          onFrame: () => {
            opened = true;
            pace.finish();
            readForDetail();
            onlyPage();
          },
        });

  function menuToggle(name) {
    openMenu = openMenu === name ? null : name;
  }

  const readyProviders = (suits = worksUnattended) =>
    (providers ?? []).filter(
      (each) =>
        each.available !== false &&
        each.installed !== false &&
        each.auth?.status !== "unauthenticated" &&
        each.models?.length &&
        suits(each),
    );

  const linkTo = (id) => links.find((each) => each.machine === id);

  /** Where its threads start as the menu names it, or undefined for a machine not linked here. */
  const placeName = ({ runsOn }) =>
    (runsOn ?? "auto") === "auto"
      ? "auto"
      : runsOn === "here" || runsOn === machine?.machine
        ? "here"
        : linkTo(runsOn)?.name;
  const elsewhere = (values) => !["auto", "here"].includes(placeName(values));
  const machineLabels = () =>
    Object.fromEntries(links.map(({ name, label: called }) => [name, called || name]));
  const machineIcons = () => ({
    here: ctx.machineIcons.here(),
    ...Object.fromEntries(links.map((each) => [each.name, ctx.machineIcons.of(each.machine)])),
  });
  const placeTitle = (values) => {
    const name = placeName(values);
    return name ? machineTitle(name, machineLabels()) : "Another machine";
  };

  /** Asks where it could run as its settings change, so the menu opens with the answers. */
  function lookForPlaces(values) {
    const project = projectOf(values.projectId);
    if (!ctx.connected || !project || !values.modelSelection) return;
    const wantedPlace = {
      folder: project.workspaceRoot,
      modelSelection: values.modelSelection,
      accessMode: values.accessMode,
    };
    const wanted = JSON.stringify([wantedPlace, links.map((each) => each.machine)]);
    if (places?.wanted === wanted) return;
    places = { wanted, key: invoke("threads.placeOptions", wantedPlace) };
  }

  function placePicker(entry, values, busy) {
    if (!machine || (!links.length && !elsewhere(values))) return undefined;
    const key = "automation-machine";
    const here = !entry.id || scheduling.local(automations.get(entry.id));
    if (here) lookForPlaces(values);
    const full = values.accessMode === "full-access";
    const close = () => {
      openMenu = null;
    };
    return row({ shrink: false }, [
      selectTrigger({
        key,
        title: "Runs on",
        symbol: machineSymbol(placeName(values), machineIcons()),
        valueText: placeTitle(values),
        open: openMenu === "machine",
        disabled: busy || !here,
        onPress: () => menuToggle("machine"),
      }),
      openMenu === "machine"
        ? anchored(
            {
              anchor: key,
              side: "bottom",
              align: "start",
              gap: 4,
              focusReturn: key,
              onDismiss: close,
            },
            [
              machineMenu({
                key,
                names: links.map((each) => each.name),
                labels: machineLabels(),
                icons: machineIcons(),
                found: places,
                value: placeName(values),
                autoStays: !full,
                linkedBlocked: !full && "Needs full access",
                onSelect: (name) => {
                  const chosen = links.find((each) => each.name === name);
                  edit(
                    entry,
                    "runsOn",
                    name === "here" ? machine.machine : (chosen?.machine ?? "auto"),
                  );
                  close();
                },
              }),
            ],
          )
        : null,
    ]);
  }

  /** Where new work runs, as whom and what it may do: a project, a model for each agent, access. */
  function workControls({
    prefix,
    busy,
    projectId,
    onProject,
    models,
    access,
    opened: menuName,
    openMenu: open,
    showMachine = true,
    place,
  }) {
    const project = projectOf(projectId);
    const toggle = (name) => () => open(menuName === name ? null : name);
    const dismiss = () => open(null);
    const level = access && accessLevels[access.value];
    const pickers = models.map(({ key, label: prefixed, value, onChange }) =>
      settingsModelPicker({
        key,
        labelPrefix: prefixed,
        unattended: true,
        providers,
        hiddenModels: ctx.preferences["threads.hiddenModels"],
        modelOrder: ctx.preferences["threads.modelOrder"],
        presets: ctx.preferences["threads.modelPresets"],
        value,
        open: menuName === key,
        error: providersError,
        disabled: busy,
        onOpen: () => open(key),
        onDismiss: dismiss,
        refresh: () => {
          if (!providers || providersError) readProviders();
        },
        onChange,
      }),
    );
    const notices = pickers.map(({ shown }) => shown.notice).filter(Boolean);
    const controls = row({ w: "full", px: 12, py: 8, gap: 8, align: "center", wrap: true }, [
      select({
        key: prefix + "-project",
        title: "Project",
        valueText: project?.title ?? projectTitle(projectId) ?? "",
        valueNode: row({ minW: 0, gap: 6, align: "center" }, [
          project ? tile(project, 16) : null,
          label(
            project?.title ?? (projectId ? projectTitle(projectId) : "Choose a project"),
            "control",
            {
              color: project || !projectId ? "text-strong" : "status-danger",
              maxW: 180,
              truncate: true,
            },
          ),
        ]),
        align: "start",
        width: 260,
        open: menuName === "project",
        disabled: busy,
        value: projectId,
        options: [...ctx.projects.values()].map((each) => ({
          value: each.id,
          title: each.title,
          leading: tile(each, 16),
        })),
        emptyText: "No projects",
        onOpen: toggle("project"),
        onDismiss: dismiss,
        onSelect: onProject,
      }),
      ...pickers.flatMap(({ trigger, overlay, options: chosen }) => [trigger, overlay, chosen]),
      access
        ? select({
            key: prefix + "-access",
            title: "Permissions",
            symbol: level.symbol,
            symbolColor: level.warning ? "status-warning" : "icon-base",
            valueText: level.title,
            valueColor: level.warning ? "status-warning" : "text-strong",
            width: 204,
            open: menuName === "access",
            disabled: busy,
            value: access.value,
            options: access.levels.map((value) => ({ value, ...accessLevels[value] })),
            onOpen: toggle("access"),
            onDismiss: dismiss,
            onSelect: access.onChange,
          })
        : null,
      place
        ? place
        : showMachine && machine?.name
          ? row({ align: "center", gap: 6, px: 4, minW: 0 }, [
              icon(ctx.machineIcons.here(), "icon-weak", 14),
              label(machine.name, "control", { truncate: true }),
            ])
          : null,
    ]);
    return notices.length
      ? col({ w: "full" }, [controls, col({ w: "full", px: 12, pb: 10, gap: 4 }, notices)])
      : controls;
  }

  const contextRow = (entry, values, busy) =>
    workControls({
      prefix: "automation",
      busy,
      showMachine: !entry.id || !scheduling.shared(),
      place: placePicker(entry, values, busy),
      projectId: values.projectId,
      onProject: (id) => {
        const before = repositoryOn(values.projectId);
        edit(entry, "projectId", id);
        if (!entry.id) entry.triggers.movedFrom(before);
      },
      models: [
        {
          key: "automation-model",
          label: "Model: ",
          value: values.modelSelection,
          onChange: (next) => edit(entry, "modelSelection", next),
        },
      ],
      access: {
        value: values.accessMode,
        levels: LEVELS,
        onChange: (level) => edit(entry, "accessMode", level),
      },
      opened: openMenu,
      openMenu: (next) => {
        openMenu = next;
      },
    });

  function actionGroup(entry, values, busy) {
    const action = commandOf(values);
    if (!action) {
      return group("Then start a thread", [
        promptField(entry, values.prompt, "What each thread should do", (text) =>
          edit(entry, "prompt", text),
        ),
        contextRow(entry, values, busy),
      ]);
    }
    const bot = botById(botOf(values));
    if (action.command === "bots.send") {
      return group("Then message " + (bot?.name ?? "a deleted bot"), [
        promptField(entry, action.input.text ?? "", "What to tell it", (text) =>
          edit(entry, "action", { ...action, input: { ...action.input, text } }),
        ),
      ]);
    }
    const consolidating = action.command === "bots.consolidate";
    return group(consolidating ? "Then review its memory" : "Then run a command", [
      row({ w: "full", minH: 40, px: 12, py: 8, gap: 10, align: "center" }, [
        icon(consolidating ? "book" : "terminal", "icon-base", 14),
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(
            consolidating ? (bot?.name ?? "A deleted bot") : action.command,
            consolidating ? "control" : "reference",
            { color: "text-strong", truncate: true },
          ),
          consolidating || !Object.keys(action.input).length
            ? null
            : label(JSON.stringify(action.input), "reference", { wrap: true }),
        ]),
      ]),
    ]);
  }

  function eachRunGroup(entry, values, busy) {
    const setting = (name, symbol, title, value) =>
      choiceRow({
        key: "automation-" + name,
        symbol,
        title,
        value,
        disabled: busy,
        onPress: () => menuToggle(name),
      });
    const thread = !commandOf(values);
    return group("Each run", [
      thread
        ? setting("workspace", "branch", "Working copy", titleOf(WORKSPACES, values.workspace))
        : null,
      thread ? setting("thread", "comment", "Thread", titleOf(THREADS, values.threadMode)) : null,
      setting("grace", "revert", "Missed while off", graceTitle(values.missedGraceMinutes)),
      entry.triggers.followEvents()
        ? setting("limit", "usage", "Limit for events", limitTitle(values.eventRunsPerHour))
        : null,
    ]);
  }

  function runMenu(entry, values) {
    const common = (name, field) => ({
      key: "automation-" + name + "-menu",
      anchor: "automation-" + name,
      onDismiss: () => {
        openMenu = null;
      },
      onSelect: (value) => {
        edit(entry, field, value);
        openMenu = null;
      },
    });
    if (openMenu === "workspace") {
      return choiceMenu({
        ...common("workspace", "workspace"),
        title: "Working copy",
        options: WORKSPACES,
        value: values.workspace,
      });
    }
    if (openMenu === "thread") {
      return choiceMenu({
        ...common("thread", "threadMode"),
        title: "Thread",
        options: THREADS,
        value: values.threadMode,
      });
    }
    if (openMenu === "limit") {
      return limitMenu({ ...common("limit", "eventRunsPerHour"), runs: values.eventRunsPerHour });
    }
    return openMenu === "grace"
      ? graceMenu({ ...common("grace", "missedGraceMinutes"), minutes: values.missedGraceMinutes })
      : null;
  }

  function settingsGroups(entry, values, busy) {
    return [
      group(
        "When",
        entry.triggers.rows({
          disabled: busy,
          now: Date.now(),
          nextRuns: entry.id && values.enabled ? values.nextRuns : undefined,
        }),
        { key: "automation-when" },
      ),
      box({ key: "automation-action", w: "full", shrink: false }, [
        actionGroup(entry, values, busy),
      ]),
      box({ key: "automation-each-run", w: "full", shrink: false }, [
        eachRunGroup(entry, values, busy),
      ]),
      ...entry.triggers.overlay(),
      runMenu(entry, values),
    ];
  }

  function saveBar(entry, { title, onCancel }) {
    const busy = !!entry.saving || !ctx.connected;
    return col({ key: "automation-save-bar", w: "full", shrink: false }, [
      divider(),
      row({ w: "full", minH: 52, px: 24, py: 8, gap: 8, align: "center", justify: "end" }, [
        entry.error
          ? feedback("automation-form-error", entry.error, { inline: true })
          : box({ grow: 1 }),
        settingsControls([
          button({ key: "automation-cancel", title: "Cancel", tooltip: false, onPress: onCancel }),
          button({
            key: "automation-save",
            title,
            primary: true,
            tooltip: false,
            disabled: busy,
            onPress: () => save(entry),
          }),
        ]),
      ]),
    ]);
  }

  function options(automation) {
    if (openMenu !== "options") return null;
    return anchored(
      {
        anchor: "automation-options",
        focusReturn: "automation-options",
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openMenu = null;
        },
      },
      [
        menu({ key: "automation-options-menu", width: 200, label: "Automation options" }, [
          menuItem({
            key: "automation-rename",
            symbol: "rename",
            title: "Rename automation",
            disabled: !ctx.connected,
            onPress: () => {
              openMenu = null;
              renaming = true;
            },
          }),
          menuItem({
            key: "automation-duplicate",
            symbol: "copy",
            title: "Duplicate",
            disabled: !ctx.connected || !!duplicating,
            onPress: () => {
              openMenu = null;
              duplicate(automation);
            },
          }),
          menuDivider(),
          menuItem({
            key: "automation-delete",
            symbol: "delete",
            title: "Delete",
            danger: true,
            disabled: !ctx.connected,
            onPress: () => {
              openMenu = null;
              removing = { automation };
            },
          }),
        ]),
      ],
    );
  }

  function detailHeader(automation, entry, onePane) {
    const values = valuesOf(entry);
    return row({ w: "full", minH: 32, gap: 8, align: "center", shrink: false }, [
      onePane
        ? iconButton({
            key: "automation-back",
            title: "Back to the list",
            symbol: "left",
            size: 32,
            onPress: () => {
              closeMenus();
              reading = false;
            },
          })
        : null,
      renaming
        ? input({
            id: "automation-name-" + automation.id,
            name: "Name",
            initial: values.name,
            transient: true,
            autoFocus: true,
            selectAll: true,
            w: undefined,
            grow: 1,
            minW: 0,
            onChange: ({ text }) => {
              if (text.trim()) edit(entry, "name", text.trim());
            },
            onSubmit: () => {
              renaming = false;
              if (entry.edits.name) save(entry);
            },
            onEscape: () => {
              renaming = false;
              delete entry.edits.name;
            },
          })
        : label(values.name, "title", {
            key: "automation-title",
            grow: 1,
            minW: 0,
            truncate: true,
          }),
      settingsControls([
        iconTextButton({
          key: "automation-run",
          title: "Run now",
          symbol: "play",
          tooltip: scheduling.hint(),
          disabled:
            !ctx.connected || !scheduling.local(automation) || !!starting || isRunning(automation),
          onPress: () => runNow(automation),
        }),
        iconButton({
          key: "automation-options",
          title: "Automation options",
          symbol: "more",
          size: 32,
          pressed: openMenu === "options" || undefined,
          onPress: () => menuToggle("options"),
        }),
      ]),
    ]);
  }

  function detail(chrome, automation, onePane) {
    const entry = form(automation.id);
    const busy = !!entry.saving || !ctx.connected;
    const head = [
      detailHeader(automation, entry, onePane),
      row({ shrink: false }, [
        segments(
          [
            { key: "settings", title: "Settings" },
            { key: "runs", title: "Runs", alert: automation.lastRun?.status === "failed" },
          ],
          tab,
          (next) => {
            closeMenus();
            tab = next;
          },
          "automation-tab",
          true,
          automation.id,
        ),
      ]),
      feedback("automation-runs-error", history.error(), { dismiss: history.dismiss }),
    ];
    return col({ key: "automation-detail", grow: 1, minW: 0, h: "full" }, [
      col({ key: "automation-head", w: "full", px: 24, pt: 20, gap: 20, shrink: false }, head),
      col(
        {
          key: "automation-" + tab + "-" + automation.id,
          w: "full",
          grow: 1,
          minH: 0,
          px: 24,
          pt: 20,
          pb: 24,
          gap: 20,
          scrollY: true,
        },
        [
          scheduling.render(busy),
          ...(tab === "runs"
            ? [
                history.render({
                  now: Date.now(),
                  connected: ctx.connected,
                  canRun: scheduling.local(automation),
                  hint: scheduling.hint(),
                  kinds,
                  waiting: waitingTitle(automation),
                  memo: chrome.memo,
                }),
              ]
            : settingsGroups(entry, valuesOf(entry), busy)),
        ],
      ),
      dirty(entry) || entry.error
        ? saveBar(entry, {
            title: "Save",
            onCancel: () => {
              closeMenus();
              forms.delete(automation.id);
            },
          })
        : null,
      options(automation),
      scheduling.menu(),
    ]);
  }

  function showArea(next) {
    if (next === area) return;
    closeMenus();
    error = null;
    agent.dismiss();
    area = next;
    if (area === "workflows") workflowsTab().follow();
    else {
      workflows?.hide();
      opened = false;
      pace.reset();
      shownId = null;
    }
    onlyPage();
  }

  const areas = () =>
    segments(
      [
        { key: "tasks", title: "Tasks" },
        {
          key: "workflows",
          title: "Workflows",
          alert: ctx.workflowsWaiting > 0 ? "status-warning" : undefined,
        },
      ],
      area,
      showArea,
      "automations-area",
      true,
    );

  function crumbs(title) {
    return [
      icon("automations", "icon-base", 16),
      row(
        {
          key: "automations-parent",
          role: "button",
          label: "Automations",
          focusable: true,
          shrink: false,
          onPress: () => {
            backToList();
            workflows?.backToList();
          },
        },
        [label("Automations", "card", { color: "text-weaker", hoverGroupColor: "text-strong" })],
      ),
      label("/", "card", { color: "text-weaker", shrink: false }),
      label(title, "card", { truncate: true, minW: 0 }),
    ];
  }

  const offered = () =>
    templates.filter(({ trigger }) => {
      const kind = kinds.of(trigger.kind);
      return kind && kind.connected !== false;
    });

  function templateCard(template, width) {
    const { id, title, summary, symbol, color, trigger } = template;
    const { title: starts, subject } = describe(trigger, kinds.of(trigger.kind));
    return col(
      {
        key: "automation-template-" + id,
        role: "button",
        label: title,
        focusable: true,
        w: width,
        h: "full",
        px: 14,
        pt: 14,
        pb: 12,
        gap: 10,
        fill: "surface-1",
        radius: radius.panel,
        shadow: "raised",
        hover: "surface-2",
        onPress: () => startNew(template),
      },
      [
        row({ w: "full", gap: 10, align: "center" }, [
          symbolTile(symbol, color),
          label(title, "card", { truncate: true, minW: 0 }),
        ]),
        label(summary, "prose", { wrap: true, maxLines: 2 }),
        box({ grow: 1 }),
        divider(),
        row({ w: "full", gap: 8, align: "center" }, [
          icon(sourceSymbol(trigger, kinds.of(trigger.kind)), "icon-base", 12),
          label([starts, subject].filter(Boolean).join(" "), "meta", {
            color: "text-weak",
            truncate: true,
            minW: 0,
          }),
        ]),
      ],
    );
  }

  const scratchCard = (width) =>
    col(
      {
        key: "automation-scratch",
        role: "button",
        label: "Start from scratch",
        focusable: true,
        w: width,
        minH: 137,
        h: "full",
        center: true,
        gap: 10,
        radius: radius.panel,
        border: "border-base",
        borderWidth: 1,
        hover: "surface-hover",
        onPress: () => startNew(),
      },
      [symbolTile("plus"), label("Start from scratch", "card")],
    );

  function describeBox(width) {
    const ready = !!chatModel();
    if (!ready) {
      return providers
        ? button({
            key: "automation-connect",
            title: "Connect a provider",
            onPress: () => openSettings("providers"),
          })
        : box({ h: DESCRIBE_HEIGHT, shrink: false });
    }
    const blocked = !ctx.connected || agent.busy() || !request.trim();
    return row(
      {
        w: Math.min(620, width),
        gap: 10,
        pl: 14,
        pr: 8,
        py: 8,
        align: "center",
        fill: "surface-1",
        radius: radius.panel,
        shadow: "raised",
      },
      [
        icon("regenerate", "text-interactive", 16),
        col({ grow: 1, minW: 0 }, [
          textarea({
            id: "automation-describe-" + requestVersion,
            name: "Describe what should run, and when",
            plain: true,
            minH: 22,
            maxLines: 5,
            initial: request,
            transient: true,
            placeholder: "Describe what should run, and when",
            onChange: ({ text }) => {
              request = text;
            },
            onSubmit: ask,
          }),
        ]),
        button({
          key: "automation-describe-create",
          title: "Create",
          primary: true,
          tooltip: false,
          disabled: blocked,
          onPress: ask,
        }),
      ],
    );
  }

  function newPage(width) {
    const inner = Math.min(980, width - 48);
    const available = offered();
    const tabs = categories.filter(
      (each) => each === categories[0] || available.some((entry) => entry.category === each),
    );
    if (!tabs.includes(category)) category = tabs[0];
    const columns = inner >= 860 ? 3 : inner >= 540 ? 2 : 1;
    const cardWidth = (inner - 12 * (columns - 1)) / columns;
    const cards = [
      scratchCard(cardWidth),
      ...available
        .filter((entry) => category === tabs[0] || entry.category === category)
        .map((entry) => templateCard(entry, cardWidth)),
    ];
    const rows = [];
    for (let at = 0; at < cards.length; at += columns) {
      rows.push(
        row(
          {
            key: "automation-cards-" + category + "-" + at,
            w: "full",
            gap: 12,
            align: "stretch",
            shrink: false,
            enter: "none",
            exit: "none",
          },
          cards.slice(at, at + columns),
        ),
      );
    }
    return col(
      { key: "automations-new", grow: 1, minH: 0, w: "full", scrollY: true, align: "center" },
      [
        col({ w: inner, pt: 36, pb: 36, gap: 28, align: "center", shrink: false }, [
          col({ w: "full", gap: 16, align: "center" }, [
            rich(["What should run ", { text: "on its own", color: "text-interactive" }, "?"], {
              size: 26,
              lineHeight: 32,
              weight: 600,
              color: "text-strong",
            }),
            describeBox(inner),
          ]),
          tabs.length > 2
            ? row({ w: "full" }, [
                scrollStrip({ active: "automation-templates-" + category, revision: category }, [
                  row({ key: "automation-categories", maxW: inner, minW: 0, m: -1, pad: 1 }, [
                    segments(
                      tabs.map((each) => ({ key: each, title: each })),
                      category,
                      (next) => {
                        category = next;
                      },
                      "automation-templates",
                      true,
                    ),
                  ]),
                ]),
              ])
            : null,
          opened
            ? col({ key: "automation-template-grid", w: "full", gap: 12 }, rows)
            : afterOpening(),
        ]),
      ],
    );
  }

  function createForm(width) {
    const entry = created;
    const values = valuesOf(entry);
    const busy = !!entry.saving || !ctx.connected;
    return col({ key: "automation-new-form", grow: 1, minH: 0, w: "full" }, [
      col({ grow: 1, minH: 0, w: "full", scrollY: true, align: "center" }, [
        col({ w: Math.min(744, width - 48), pt: 36, pb: 36, gap: 20, shrink: false }, [
          input({
            id: "automation-new-name",
            name: "Name",
            placeholder: "Name",
            initial: values.name,
            transient: true,
            autoFocus: true,
            onChange: ({ text }) => edit(entry, "name", text),
          }),
          ...settingsGroups(entry, values, busy),
        ]),
      ]),
      saveBar(entry, {
        title: "Create task",
        onCancel: () => {
          created = null;
          openNew();
        },
      }),
    ]);
  }

  const newButton = () =>
    iconTextButton({
      key: "automation-new",
      title: "New task",
      symbol: "plus",
      primary: true,
      tooltip: false,
      disabled: !ctx.connected,
      onPress: openNew,
    });

  function body(chrome, width) {
    const empty = !ordered().length;
    if (screen === "list" && empty && !synced) return null;
    if (screen !== "list" || empty) {
      if (ctx.projectsReady && !ctx.projects.size) {
        return emptyState({
          key: "automations-no-projects",
          symbol: "folder",
          title: "No projects yet",
          detail: "An automation works in one of your projects.",
          action: ctx.openAddProject
            ? button({
                key: "automations-add-project",
                title: "Add project",
                disabled: !ctx.connected,
                onPress: () => ctx.openAddProject("automations-add-project"),
              })
            : null,
        });
      }
      return screen === "form" && created ? createForm(width) : newPage(width);
    }
    const onePane = width < MIN_LIST_WIDTH + 1 + MIN_DETAIL_WIDTH;
    const panes = { key: "automations-panes", w: "full", grow: 1, minH: 0 };
    const automation = automations.get(selectedId);
    if (onePane) {
      shownId = selectedId;
      return reading && automation
        ? detail(chrome, automation, true)
        : row(panes, [list(chrome, width), afterOpening()]);
    }
    const shown = automations.get(shownId);
    if (shownId === selectedId) detailVersion++;
    const listWidth = Math.max(MIN_LIST_WIDTH, Math.min(LIST_WIDTH, width - 1 - MIN_DETAIL_WIDTH));
    return row(panes, [
      list(chrome, listWidth),
      divider({ vertical: true }),
      shown
        ? chrome.memo("automation-detail", [shownId, detailVersion], () =>
            row({ grow: 1, minW: 0, h: "full" }, [detail(chrome, shown, false)]),
          )
        : null,
      afterOpening(),
      shownId === selectedId || !opened
        ? null
        : afterFrame({
            key: "automation-shown-" + selectedId,
            next: !!shownId,
            onFrame: () => {
              shownId = selectedId;
              onlyPage();
            },
          }),
    ]);
  }

  function render(chrome) {
    const width = chrome.pageWidth;
    const onWorkflows = area === "workflows" && enabled("workflows");
    const empty = onWorkflows ? workflowsTab().empty() : !ordered().length;
    const creating = onWorkflows
      ? workflowsTab().creating()
      : screen === "form" || (screen === "new" && !empty);
    const problem = error ?? agent.error();
    return col(
      {
        key: "page-automations",
        w: "full",
        h: "full",
        radius: radius.panel,
        clip: true,
        exit: "none",
      },
      [
        windowDrag([
          pageHeader(
            { key: "page-automations-header", inset: chrome.headerInset, pr: 12, gap: 8 },
            creating
              ? crumbs(onWorkflows ? "New workflow" : "New task")
              : [
                  icon("automations", "icon-base", 16),
                  label("Automations", "card", { shrink: false }),
                  enabled("workflows") ? areas() : null,
                  box({ grow: 1 }),
                  empty ? null : onWorkflows ? workflowsTab().newButton() : newButton(),
                ],
          ),
        ]),
        divider(),
        problem
          ? box({ w: "full", px: 20, pt: 12, shrink: false }, [
              feedback("automations-error", problem, {
                action:
                  stream || !ctx.connected
                    ? null
                    : button({
                        key: "automations-retry",
                        title: "Retry",
                        compact: true,
                        onPress: () => {
                          error = null;
                          follow();
                        },
                      }),
                dismiss: () => {
                  error = null;
                  agent.dismiss();
                },
              }),
            ])
          : null,
        ...(onWorkflows ? workflowsTab().render(chrome, width) : [body(chrome, width)]),
        removing
          ? confirmDialog({
              key: "automation-delete-dialog",
              title: "Delete “" + removing.automation.name + "”?",
              message: removing.error ?? "Its run history goes too. The threads it started stay.",
              cancelKey: "automation-delete-cancel",
              confirmKey: "automation-delete-confirm",
              disabled: !!removing.key,
              confirmDisabled: !ctx.connected,
              focusReturn: "automation-options",
              onCancel: () => {
                removing = null;
              },
              onConfirm: remove,
            })
          : null,
      ],
    );
  }

  return {
    start,
    hide,
    receive,
    disconnect,
    render,
    /** The tasks this page lists, for the next window to draw before the kernel answers. */
    remember: () => ({
      documents: [...automations.values()],
      workflows: listed.names && [...listed.names],
    }),
    recall({ documents, workflows: names }) {
      listed.names = names && new Set(names);
      if (documents.length) change({ _tag: "Snapshot", documents });
    },
    extensionsChanged: () => {
      if (!stream) return;
      kinds.load();
      if (area === "workflows") workflowsTab().follow();
      else readWorkflows();
    },
  };
};
