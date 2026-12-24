const onlyPage = require("@unblock/onlyPage");
const rpc = require("./rpc");
const { ago } = require("./time");
const createAgentRequest = require("./ask-agent");
const createRun = require("./workflow-run");
const { categories, templates } = require("./workflow-templates");
const {
  choiceRow,
  createTriggerEditor,
  describe,
  group,
  limitMenu,
  limitTitle,
  sourceSymbol,
  startsWhen,
  triggerSymbol,
  waitingTitle,
} = require("./automation-triggers");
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
  label,
  menu,
  menuItem,
  radius,
  rich,
  row,
  rowPace,
  scrollStrip,
  segments,
  settingsSwitch,
  textarea,
  toolbarActions,
  virtualRows,
} = require("./view");

const { stateOf, runTitle, kindSymbol } = createRun;

const LIST_WIDTH = 440;
const MIN_LIST_WIDTH = 320;
const MIN_DETAIL_WIDTH = 400;
const ROW_HEIGHT = 77;
const RUNS_PAGE = 25;
const START = "workflows.start";
const REMOVE = "automations.remove";
const LEVELS = ["auto-accept-edits", "auto", "full-access"];
const unfollowed = "Couldn’t follow the workflows.";
const lost = "Connection lost. Check the workflow before trying again.";

const lower = (text) => text.replace(/^J/, "j");
const at = (run) => Date.parse(run.endedAt ?? run.startedAt);
const newestFirst = (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt);

/** What `make` gives, made again only when `version` moves. */
function kept(version, make) {
  let made;
  let value;
  return () => {
    const next = version();
    if (next !== made) {
      made = next;
      value = make();
    }
    return value;
  };
}

/** The level an automation needs to start the workflow. */
const levelFor = ({ accessMode }) => (LEVELS.includes(accessMode) ? accessMode : LEVELS[0]);

const outlineRow = (step) =>
  row(
    {
      key: "workflow-outline-" + step.name,
      w: "full",
      minH: 40,
      px: 12,
      py: 6,
      gap: 12,
      align: "center",
      shrink: false,
    },
    [
      icon(kindSymbol(step.kind), "icon-base", 14),
      label(step.title, "control", { grow: 1, minW: 0, wrap: true, color: "text-strong" }),
      step.stopsAt
        ? label("Stops at “" + step.stopsAt + "”", "meta", {
            maxW: 220,
            truncate: true,
            shrink: false,
          })
        : null,
    ],
  );

const heading = (children) =>
  row({ w: "full", minH: 32, gap: 8, align: "center", shrink: false }, children);

const back = (key, title, onPress) => iconButton({ key, title, symbol: "left", onPress });

const status = (text, color) =>
  row({ align: "center", gap: 6, minW: 0 }, [
    color ? box({ w: 6, h: 6, radius: 3, shrink: false, fill: color }) : null,
    label(text, "count", { color: color ? "text-weak" : "text-weaker", truncate: true, minW: 0 }),
  ]);

const signatureOf = (automated) =>
  JSON.stringify(automated.map(({ id, triggers }) => [id, triggers]));

/** The Workflows tab. `automations` reads and changes the automations that start workflows. */
module.exports = function createWorkflows({
  invoke,
  subscribe,
  unsubscribe,
  enabled,
  ctx,
  openPage,
  openThread,
  openSettings,
  kinds,
  nameProject,
  automations,
  readyModel,
  readyAccess,
}) {
  let defined = null;
  let guide;
  let listKey = null;
  let listStale = false;
  let names = null;
  let definedVersion = 0;
  let revision = 0;

  let stream = null;
  let followed;
  let synced = false;
  let arriving = false;
  const runs = new Map();
  const asking = new Set();
  const history = { name: null, key: null, loaded: null, most: RUNS_PAGE };

  let screen = "list";
  let selected = null;
  let shown = null;
  let shownVersion = 0;
  let reading = false;
  let opened = false;
  let tab = "steps";
  let openMenu = null;
  let error = null;
  let starting = null;
  let allowing = null;
  const pace = rowPace({ first: 5, next: Infinity, height: ROW_HEIGHT });
  const run = createRun({ invoke, openThread });
  const agent = createAgentRequest({ invoke, openThread });

  let form = null;
  const saves = new Map();
  let example = null;
  let request = "";
  let requestVersion = 0;
  let change = "";
  let changeVersion = 0;
  let category = categories[0];

  const all = () => defined ?? [];
  const byName = (name) => all().find((each) => each.name === name);
  const starters = kept(automations.version, () => {
    const found = new Map();
    for (const each of automations.all()) {
      const name = automations.workflowOf(each);
      if (name) found.set(name, [...(found.get(name) ?? []), each]);
    }
    return found;
  });
  const startersOf = (name) => starters().get(name) ?? [];
  /** The last run of each workflow, and the last one that asks something. */
  const standing = kept(
    () => revision,
    () => {
      const found = new Map();
      for (const each of [...runs.values()].toSorted(newestFirst)) {
        const known = found.get(each.workflow) ?? { last: each };
        if (!known.waits && !each.retired && asking.has(each.runId)) known.waits = each;
        found.set(each.workflow, known);
      }
      return found;
    },
  );
  const latest = (name) => standing().get(name)?.last;
  const waitingRun = (name) => standing().get(name)?.waits;

  function load() {
    if (!ctx.connected || !enabled("workflows")) return;
    if (listKey) listStale = true;
    else listKey = invoke("workflows.list", {});
  }

  function follow() {
    if (!ctx.connected || !enabled("workflows")) return;
    load();
    const generation = ctx.generations.get("workflows");
    if (stream && followed !== generation) {
      unsubscribe(stream);
      stream = null;
    }
    if (!stream) {
      followed = generation;
      if (error === unfollowed) error = null;
      arriving = true;
      stream = subscribe("workflows.all", {});
    }
    run.follow();
    automations.readModels();
    if (history.name) readHistory();
  }

  function hide() {
    closeMenus();
    if (stream) unsubscribe(stream);
    stream = null;
    opened = false;
    shown = null;
    pace.reset();
  }

  function disconnect() {
    stream = listKey = history.key = null;
    listStale = false;
    example = null;
    if (starting || saves.size) error = lost;
    starting = null;
    saves.clear();
    if (form?.saving) form = null;
    for (const each of form?.editors ?? []) each.editor.disconnect();
    run.disconnect();
    agent.disconnect();
  }

  function closeMenus() {
    openMenu = null;
    allowing = null;
    for (const each of form?.editors ?? []) each.editor.closeMenus();
  }

  function readHistory() {
    if (!history.key && ctx.connected) {
      history.key = invoke("workflows.runs", { workflow: history.name, limit: 100 });
    }
  }

  function showHistory() {
    if (history.name === selected) return;
    Object.assign(history, { name: selected, key: null, loaded: null, most: RUNS_PAGE });
    readHistory();
  }

  function choose(name, show = true) {
    if (name !== selected) {
      selected = name;
      form = null;
      change = "";
      history.name = history.key = null;
      const waits = name && waitingRun(name);
      const last = name && latest(name);
      tab = waits || (last && stateOf(last, false).title === "Failed") ? "runs" : "steps";
      run.open(waits?.runId ?? null);
      if (tab === "runs") showHistory();
      readExample();
    }
    closeMenus();
    if (show) reading = true;
  }

  function settleSelection() {
    if (!defined || !synced || byName(selected)) return;
    const first = all().find((each) => waitingRun(each.name)) ?? all()[0];
    if (first || selected) choose(first?.name ?? null, false);
  }

  /** Reads the last finished run of a selected workflow that has no outline. */
  function readExample() {
    const definition = byName(selected);
    if (!definition || definition.outline?.length || !ctx.connected) example = null;
    else {
      example = {
        steps: example?.name === selected ? example.steps : undefined,
        name: selected,
        key: invoke("workflows.runs", { workflow: selected, status: "completed", limit: 1 }),
      };
    }
  }

  function put(next, questions) {
    const known = runs.get(next.runId);
    runs.set(next.runId, next);
    if (questions.length) asking.add(next.runId);
    else asking.delete(next.runId);
    revision++;
    run.changed(next.runId);
    if (example && !known?.endedAt && next.endedAt && next.workflow === example.name) readExample();
  }

  function changed(item) {
    if (item._tag === "snapshot") {
      runs.clear();
      asking.clear();
      for (const question of item.questions) asking.add(question.runId);
      for (const each of item.runs) runs.set(each.runId, each);
      synced = true;
      revision++;
      settleSelection();
      if (arriving && !run.id() && waitingRun(selected)) showRun(waitingRun(selected).runId);
      arriving = false;
    } else if (item._tag === "run") put(item.run, item.questions);
  }

  function received(found) {
    const newest = new Map();
    for (const each of found) {
      if (!(newest.get(each.name)?.version >= each.version)) newest.set(each.name, each);
    }
    defined = [...newest.values()].toSorted((a, b) => a.title.localeCompare(b.title));
    names = new Set(newest.keys());
    automations.named(names);
    definedVersion++;
    settleSelection();
    if (byName(selected)) readExample();
  }

  const changedForm = () =>
    !!form && (form.limit !== undefined || form.editors.some(({ editor }) => editor.changed()));

  /** The editors of what starts the selected workflow, one for each of its automations. */
  function formOf(definition) {
    const automated = startersOf(definition.name);
    const signature = signatureOf(automated);
    for (const { of } of saves.values()) if (of.name === definition.name) form = of;
    const touched = form?.saving || changedForm();
    if (form?.name === definition.name && (form.signature === signature || touched)) return form;
    const next = {
      name: definition.name,
      signature,
      editors: [],
      limit: undefined,
      saving: null,
      error: null,
    };
    next.editors = (automated.length ? automated : [null]).map((automation, index) => {
      const entry = { automation, editor: null };
      entry.editor = createTriggerEditor({
        prefix: "workflow" + (index ? "-" + index : ""),
        invoke,
        kinds,
        name: nameProject,
        automationId: () => entry.automation?.id ?? null,
        repositoryOn: (host) => {
          const identity = projectOf(definition)?.repositoryIdentity;
          return identity?.canonicalKey?.startsWith(host + "/") ? identity.displayName : undefined;
        },
        connect: openSettings,
        hovered: onlyPage,
        changed: () => {
          next.error = null;
        },
      });
      entry.editor.set(automation?.triggers ?? []);
      return entry;
    });
    form = next;
    return form;
  }

  function projectOf(definition) {
    const [starter] = startersOf(definition.name);
    if (starter) return ctx.projects.get(starter.projectId);
    return [...ctx.projects.values()].find(
      (each) => each.id === definition.project || each.workspaceRoot === definition.project,
    );
  }

  /** Asks a person to pick full access before `act` hands it out. */
  function allowFullAccess(title, message, act) {
    openMenu = null;
    allowing = { title, message, act };
  }

  function save(definition, allowed = false) {
    if (form.saving || !ctx.connected) return;
    form.error = null;
    closeMenus();
    const level = levelFor(definition);
    const changes = [];
    const limit = form.limit === undefined ? {} : { eventRunsPerHour: form.limit };
    for (const entry of form.editors) {
      const { automation, editor } = entry;
      const limited = form.limit !== undefined && editor.followEvents();
      if (!editor.changed() && !limited) continue;
      if (!editor.count()) {
        if (automation) {
          changes.push([entry, REMOVE, { automationId: automation.id }]);
        }
        continue;
      }
      const { triggers, error: problem } = editor.result();
      if (problem) {
        form.error = problem;
        return;
      }
      const raise = !automation || LEVELS.indexOf(automation.accessMode) < LEVELS.indexOf(level);
      if (raise && level === "full-access" && !allowed) {
        allowFullAccess(
          "Let “" + definition.title + "” run with full access?",
          "It will start by itself, and its agents won’t ask before they act.",
          () => save(definition, true),
        );
        return;
      }
      if (automation) {
        changes.push([
          entry,
          "automations.update",
          {
            automationId: automation.id,
            ...(editor.changed() ? { triggers } : {}),
            ...(raise ? { accessMode: level } : {}),
            ...(limited ? limit : {}),
          },
        ]);
        continue;
      }
      const project = projectOf(definition) ?? ctx.projects.values().next().value;
      if (!project) {
        form.error = "Add a project first.";
        return;
      }
      changes.push([
        entry,
        "automations.create",
        {
          name: definition.title,
          triggers,
          projectId: project.id,
          accessMode: level,
          ...(limited ? limit : {}),
          action: {
            kind: "command",
            command: START,
            input: { workflow: definition.name },
            dataField: "input",
          },
        },
      ]);
    }
    if (!changes.length) {
      form = null;
      return;
    }
    form.saving = changes.length;
    for (const [entry, command, input] of changes) {
      saves.set(invoke(command, input), { of: form, entry, removes: command === REMOVE });
    }
  }

  /** Takes one of a form's changes as saved, so trying again sends only what failed. */
  function saved(frame) {
    const { of, entry, removes } = saves.get(frame.id);
    saves.delete(frame.id);
    of.saving--;
    if (frame.error) {
      of.error = rpc.reason(frame.error, "Couldn’t save the triggers.");
      if (of !== form) error = of.error;
    } else if (removes) {
      of.editors = of.editors.filter((each) => each !== entry);
      automations.drop(entry.automation.id);
    } else {
      const { automation } = frame.result;
      const known = new Set(entry.automation?.triggers.map((each) => each.id));
      const webhook = automation.triggers.findIndex(
        (each) => each.kind === "webhook" && !known.has(each.id),
      );
      entry.automation = automation;
      entry.editor.set(automation.triggers, webhook < 0 ? null : webhook);
      automations.answered(automation);
    }
    if (of.saving || of.error) return;
    of.limit = undefined;
    of.signature = signatureOf(startersOf(of.name));
    if (!of.editors.length && of === form) form = null;
  }

  function runNow(definition) {
    if (starting || !ctx.connected) return;
    error = null;
    starting = { name: definition.name, key: invoke(START, { workflow: definition.name }) };
  }

  const wherever = () => (guide ? " The guide is " + guide + "." : "");

  function ask(text, onOpen) {
    const modelSelection = readyModel(null);
    if (!modelSelection || agent.busy() || !ctx.connected) return;
    const start = () => agent.start(text, { modelSelection, accessMode: "full-access", onOpen });
    if (readyAccess(null) === "full-access") start();
    else {
      allowFullAccess(
        "Let an agent write it with full access?",
        "A workflow is code that runs as you. The agent won’t ask before it acts.",
        start,
      );
    }
  }

  const write = (text) =>
    ask(
      "Write a workflow: " +
        text +
        "\n\nA workflow is a TypeScript extension in this space. Make it with extensions.create, read the guide’s section “Write a workflow” first and follow it." +
        wherever() +
        " Give it a title and an outline in plain words. Run extensions.check, then extensions.commit. If it should start by itself, add an automation that runs workflows.start with accessMode auto or lower unless I asked for full access. Ask me if the project, what starts it or when to ask me isn’t clear.",
      () => {
        request = "";
        requestVersion++;
        screen = "list";
      },
    );

  function askForChange(definition) {
    const text = change.trim();
    if (!text) return;
    ask(
      "Change the workflow “" +
        definition.title +
        "” (" +
        definition.name +
        ", version " +
        definition.version +
        ", in the extension " +
        definition.extensionId +
        "): " +
        text +
        "\n\nextensions.list gives the extension’s folder. Read the guide’s section “Write a workflow” first and follow what it says about versions." +
        wherever() +
        " Keep its outline true to its steps. Run extensions.check, then extensions.commit. What starts it is an automation, not its code. Ask me if the change isn’t clear.",
      () => {
        change = "";
        changeVersion++;
      },
    );
  }

  function receive(frame) {
    if (stream && frame.id === stream) {
      if (frame.chunk) for (const { item } of frame.result) changed(item);
      else {
        stream = null;
        error = unfollowed;
      }
      return true;
    }
    if (listKey && frame.id === listKey) {
      listKey = null;
      if (listStale) {
        listStale = false;
        load();
      }
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t read the workflows.");
      else {
        guide = frame.result.guide;
        received(frame.result.workflows);
      }
      return true;
    }
    if (history.key && frame.id === history.key) {
      history.key = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t load the runs.");
      else history.loaded = frame.result.runs;
      return true;
    }
    if (example?.key && frame.id === example.key) {
      example.key = null;
      const [last] = frame.result?.runs ?? [];
      if (last) {
        example.key = invoke("workflows.get", { runId: last.runId, readable: true });
      } else example.steps = frame.result?.steps ?? [];
      return true;
    }
    if (starting && frame.id === starting.key) {
      const { name } = starting;
      starting = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t start the workflow.");
      else if (name === selected && screen === "list") showRun(frame.result.runId);
      return true;
    }
    if (saves.has(frame.id)) {
      saved(frame);
      return true;
    }
    if (form?.editors.some(({ editor }) => editor.receive(frame))) return true;
    return run.receive(frame) || agent.receive(frame);
  }

  function showRun(runId) {
    closeMenus();
    tab = "runs";
    showHistory();
    run.open(runId);
  }

  function stateLine(definition, automated) {
    if (definition.error) return status("Can’t run", "status-danger");
    if (waitingRun(definition.name)) return status("Waiting for you", "status-warning");
    const last = latest(definition.name);
    const state = last && stateOf(last, false);
    if (state && !last.endedAt && last.status !== "paused" && !last.retired) {
      return status(state.title, state.color);
    }
    if (automated.length && !automated.some(automations.on)) return status("Off");
    if (missedStart(definition.name, automated)) return status("Couldn’t start", "status-danger");
    const held = automated.find((each) => each.waiting);
    if (held) return status(waitingTitle(held), "status-warning");
    if (!last) return status("No runs yet");
    const title = state.title === "Done" ? "Ran" : state.title;
    return status(title + " " + lower(ago(at(last))), state.color);
  }

  /** The automation whose last firing failed to start the workflow, and nothing ran since. */
  function missedStart(name, automated) {
    const last = latest(name);
    return automated.find(
      ({ lastRun }) =>
        lastRun?.status === "failed" && !(last && Date.parse(last.startedAt) > lastRun.createdAt),
    );
  }

  function listRow(definition, now, end) {
    const { name, title } = definition;
    const current = name === selected;
    const automated = startersOf(name);
    const on = !automated.length || automated.some(automations.on);
    const [trigger] = automated.flatMap((each) => each.triggers);
    const when = automated.length
      ? startsWhen({ triggers: automated.flatMap((each) => each.triggers) }, kinds, {
          now,
          name: nameProject,
          place: projectOf(definition)?.title,
        })
      : "Started by you";
    return box({ w: "full", px: 10, pt: 1, pb: end ? 10 : 1, shrink: false }, [
      row(
        {
          key: "workflow-" + name,
          role: "button",
          label: title,
          selected: current,
          focusable: true,
          w: "full",
          px: 12,
          py: 10,
          gap: 12,
          align: "start",
          radius: radius.lg,
          fill: current ? "surface-1" : undefined,
          shadow: current ? "raised" : undefined,
          hover: current ? undefined : "surface-hover",
          press: "surface-press",
          hoverTransition: 0.075,
          onPress: () => {
            error = null;
            choose(name);
            onlyPage();
          },
        },
        [
          row({ w: 16, h: 18, center: true, shrink: false }, [
            icon(
              trigger ? triggerSymbol(trigger, kinds.of(trigger.kind)) : "play",
              on ? "icon-strong" : "icon-base",
              14,
            ),
          ]),
          col({ grow: 1, minW: 0, gap: 2 }, [
            label(title, "settingGroup", {
              color: on ? "text-strong" : "text-weak",
              truncate: true,
            }),
            label([when, projectOf(definition)?.title].filter(Boolean).join(" · "), "meta", {
              truncate: true,
            }),
            box({ w: "full", pt: 3 }, [stateLine(definition, automated)]),
          ]),
          automated.length
            ? settingsSwitch({
                key: "workflow-switch-" + name,
                title: (on ? "Turn off " : "Turn on ") + title,
                compact: true,
                checked: on,
                disabled: !ctx.connected,
                onPress: () => {
                  for (const each of automated) {
                    if (automations.on(each) === on) automations.turn(each, !on);
                  }
                },
              })
            : null,
        ],
      ),
    ]);
  }

  function list(chrome, width) {
    pace.begin();
    const items = all();
    const now = Date.now();
    const shared = [
      Math.floor(now / 60000),
      ctx.connected,
      kinds.version(),
      definedVersion,
      automations.version(),
      ctx.projects.size,
    ].join("\0");
    const versions = items.map(({ name }, index) => {
      const last = latest(name);
      return [
        shared,
        name === selected,
        index === items.length - 1,
        last?.runId,
        last?.status,
        last?.endedAt,
        waitingRun(name)?.runId,
      ].join("\0");
    });
    return col({ key: "workflows-list", w: width, h: "full", pt: 9, shrink: false }, [
      virtualRows(
        { instantHeight: true },
        {
          key: "workflow-rows",
          scrollY: false,
          shrink: false,
          count: items.length,
          estimatedRowHeight: ROW_HEIGHT,
          version: [items.length],
          rowKey: (index) => items[index].name,
          rowVersions: items.map(({ name }, index) => pace.version(name, versions[index])),
          renderRow: (index) =>
            pace.row(items[index].name, () =>
              chrome.memo("workflow-" + items[index].name, [versions[index]], () =>
                listRow(items[index], now, index === items.length - 1),
              ),
            ),
        },
      ),
    ]);
  }

  const afterOpening = () =>
    opened
      ? null
      : afterFrame({
          key: "workflows-opened-" + screen,
          next: true,
          onFrame: () => {
            opened = true;
            pace.finish();
            onlyPage();
          },
        });

  /** What the Steps tab lists: the outline, or without one what the last finished run did. */
  const stepsOf = ({ outline }) => (outline?.length ? outline : example?.steps);

  function changeBox(definition) {
    if (!readyModel(null)) return null;
    const busy = agent.busy();
    return row(
      {
        key: "workflow-change",
        w: "full",
        gap: 8,
        pl: 14,
        pr: 8,
        py: 8,
        align: "center",
        fill: "surface-1",
        radius: radius.panel,
        shadow: "raised",
        shrink: false,
      },
      [
        col({ grow: 1, minW: 0 }, [
          textarea({
            id: "workflow-change-" + definition.name + "-" + changeVersion,
            name: "Ask for a change",
            plain: true,
            minH: 22,
            maxLines: 8,
            initial: change,
            transient: true,
            placeholder: "Ask for a change",
            onChange: ({ text }) => {
              change = text;
            },
            onSubmit: () => askForChange(definition),
          }),
        ]),
        iconButton({
          key: "workflow-change-send",
          title: "Send",
          symbol: "send",
          size: 28,
          fill: "surface-inverse",
          color: "text-on-inverse",
          hover: "surface-inverse-hover",
          onPress:
            busy || !ctx.connected || !change.trim() ? undefined : () => askForChange(definition),
        }),
      ],
    );
  }

  function stepsTab(definition) {
    const { editors, saving } = formOf(definition);
    const live = new Map(startersOf(definition.name).map((each) => [each.id, each]));
    const disabled = !!saving || !ctx.connected;
    const now = Date.now();
    const steps = stepsOf(definition);
    const events = editors.find(({ editor }) => editor.followEvents());
    const runsAnHour = form.limit ?? live.get(events?.automation?.id)?.eventRunsPerHour;
    return [
      group(
        "When",
        editors.flatMap(({ automation, editor }, index) => {
          const rows = editor.rows({
            disabled,
            now,
            nextRuns: live.get(automation?.id)?.enabled
              ? live.get(automation.id).nextRuns
              : undefined,
          });
          return index === editors.length - 1 ? rows : rows.slice(0, -1);
        }),
        { key: "workflow-when" },
      ),
      events
        ? group(
            "Each run",
            [
              choiceRow({
                key: "workflow-limit",
                symbol: "usage",
                title: "Limit for events",
                value: limitTitle(runsAnHour),
                disabled,
                onPress: () => {
                  openMenu = openMenu === "limit" ? null : "limit";
                },
              }),
            ],
            { key: "workflow-each-run" },
          )
        : null,
      steps
        ? group(
            "Then",
            steps.length
              ? steps.map(outlineRow)
              : [
                  row({ w: "full", minH: 40, px: 12, align: "center" }, [
                    label("Its steps show here after its first run", "meta"),
                  ]),
                ],
            { key: "workflow-then" },
          )
        : null,
      changeBox(definition),
      ...editors.flatMap(({ editor }) => editor.overlay()),
      openMenu === "limit"
        ? limitMenu({
            key: "workflow-limit-menu",
            anchor: "workflow-limit",
            runs: runsAnHour,
            onSelect: (value) => {
              form.limit = value;
              openMenu = null;
            },
            onDismiss: () => {
              openMenu = null;
            },
          })
        : null,
    ];
  }

  function runRow(each, index, now) {
    const state = stateOf(each, asking.has(each.runId));
    return col({ w: "full", shrink: false }, [
      index ? divider() : null,
      row(
        {
          key: "workflow-run-" + each.runId,
          role: "button",
          label: runTitle(each, now) + ", " + state.title,
          focusable: true,
          hover: "surface-hover",
          w: "full",
          minH: 40,
          px: 12,
          gap: 12,
          align: "center",
          onPress: () => showRun(each.runId),
        },
        [
          icon(state.symbol, state.color, 14),
          row({ grow: 1, minW: 0, gap: 10, align: "center" }, [
            label(runTitle(each, now), "control", {
              color: "text-strong",
              truncate: true,
              minW: 60,
            }),
            label(each.at ?? state.title, "meta", { truncate: true, minW: 0 }),
          ]),
          label(ago(at(each)), "meta", { shrink: false }),
          icon("right", "icon-weak", 10),
        ],
      ),
    ]);
  }

  function runsTab(chrome) {
    const known = new Map((history.loaded ?? []).map((each) => [each.runId, each]));
    for (const each of runs.values()) if (each.workflow === selected) known.set(each.runId, each);
    if (!known.size) {
      return history.loaded || !ctx.connected
        ? emptyState({ symbol: "clock", title: "No runs yet" })
        : null;
    }
    const listed = [...known.values()].toSorted(newestFirst);
    const now = Date.now();
    const minute = Math.floor(now / 60000);
    const more = Math.min(RUNS_PAGE, listed.length - history.most);
    const rows = listed
      .slice(0, history.most)
      .map((each, index) =>
        chrome.memo(
          "workflow-run-" + each.runId,
          [
            minute,
            index === 0,
            each.status,
            each.title,
            each.at ?? "",
            each.endedAt,
            each.retired,
            asking.has(each.runId),
          ],
          () => runRow(each, index, now),
        ),
      );
    return box(
      { w: "full", radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false },
      [
        col({ w: "full", radius: radius.panel, clip: true }, [
          ...rows,
          ...(more > 0
            ? [
                divider(),
                row(
                  {
                    key: "workflow-runs-more",
                    role: "button",
                    label: "Show " + more + " more",
                    focusable: true,
                    hover: "surface-hover",
                    w: "full",
                    h: 40,
                    center: true,
                    onPress: () => {
                      history.most += RUNS_PAGE;
                    },
                  },
                  [label("Show " + more + " more", "control")],
                ),
              ]
            : []),
        ]),
      ],
    );
  }

  const optionsButton = () =>
    iconButton({
      key: "workflow-options",
      title: "Workflow options",
      symbol: "more",
      size: 32,
      pressed: openMenu === "options" || undefined,
      onPress: () => {
        openMenu = openMenu ? null : "options";
      },
    });

  function options(items) {
    if (openMenu !== "options") return null;
    return anchored(
      {
        anchor: "workflow-options",
        focusReturn: "workflow-options",
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openMenu = null;
        },
      },
      [menu({ key: "workflow-options-menu", width: 200, label: "Workflow options" }, items)],
    );
  }

  function runHeader(current) {
    const state = current && stateOf(current, asking.has(current.runId) || run.asks());
    return heading([
      back("workflow-run-back", "Back to runs", () => {
        closeMenus();
        run.open(null);
        showHistory();
      }),
      label(current ? runTitle(current, Date.now()) : "", "title", {
        key: "workflow-run-title",
        grow: 1,
        minW: 0,
        truncate: true,
      }),
      state
        ? row({ key: "workflow-run-state", gap: 6, align: "center", shrink: false }, [
            icon(state.symbol, state.color, 14),
            label(state.title, "control", { color: state.color }),
          ])
        : null,
      current && !current.endedAt ? optionsButton() : null,
    ]);
  }

  function detailHeader(definition, onePane) {
    return heading([
      onePane
        ? back("workflow-back", "Back to the list", () => {
            closeMenus();
            reading = false;
          })
        : null,
      label(definition.title, "title", {
        key: "workflow-title",
        grow: 1,
        minW: 0,
        truncate: true,
      }),
      toolbarActions([
        iconTextButton({
          key: "workflow-start",
          title: "Run now",
          symbol: "play",
          tooltip: false,
          disabled: !ctx.connected || !!starting || !!definition.error,
          onPress: () => runNow(definition),
        }),
        optionsButton(),
      ]),
    ]);
  }

  function alertOf(name) {
    if (waitingRun(name)) return "status-warning";
    const last = latest(name);
    return last?.status === "paused" ? "status-danger" : undefined;
  }

  function saveBar(definition) {
    const busy = !!form.saving || !ctx.connected;
    return col({ key: "workflow-save-bar", w: "full", shrink: false }, [
      divider(),
      row({ w: "full", minH: 52, px: 24, py: 8, gap: 8, align: "center", justify: "end" }, [
        form.error
          ? feedback("workflow-form-error", form.error, { inline: true })
          : box({ grow: 1 }),
        toolbarActions([
          button({
            key: "workflow-cancel",
            title: "Cancel",
            tooltip: false,
            disabled: !!form.saving,
            onPress: () => {
              form = null;
            },
          }),
          button({
            key: "workflow-save",
            title: "Save",
            primary: true,
            tooltip: false,
            disabled: busy,
            onPress: () => save(definition),
          }),
        ]),
      ]),
    ]);
  }

  function detail(chrome, definition, width, onePane) {
    const inner = width - 48;
    const runId = run.id();
    const pane = (name, head, children) => [
      col({ key: "workflow-head", w: "full", px: 24, pt: 20, gap: 20, shrink: false }, head),
      col(
        {
          key: "workflow-" + name + "-" + (runId ?? definition.name),
          w: "full",
          grow: 1,
          minH: 0,
          px: 24,
          pt: 20,
          pb: 24,
          gap: 20,
          scrollY: true,
        },
        children,
      ),
    ];
    if (runId) {
      const current = runs.get(runId) ?? run.run();
      return col({ key: "workflow-detail", w: width, h: "full" }, [
        ...pane(
          "run",
          [runHeader(current)],
          [
            run.render({
              now: Date.now(),
              connected: ctx.connected,
              memo: chrome.memo,
              width: inner,
            }),
          ],
        ),
        options([
          menuItem({
            key: "workflow-stop-run",
            symbol: "stop",
            title: "Stop run",
            disabled: !ctx.connected || run.acting() || !run.run(),
            onPress: () => {
              openMenu = null;
              run.stop();
            },
          }),
        ]),
      ]);
    }
    const missed = missedStart(definition.name, startersOf(definition.name));
    const changing = tab === "steps" && formOf(definition);
    return col({ key: "workflow-detail", w: width, h: "full" }, [
      ...pane(
        tab,
        [
          detailHeader(definition, onePane),
          row({ shrink: false }, [
            segments(
              [
                { key: "steps", title: "Steps" },
                { key: "runs", title: "Runs", alert: alertOf(definition.name) },
              ],
              tab,
              (next) => {
                closeMenus();
                tab = next;
                if (next === "runs") showHistory();
              },
              "workflow-tab",
              true,
              definition.name,
            ),
          ]),
          feedback(
            "workflow-stale",
            definition.error ? null : ctx.extensionProblems.get(definition.extensionId)?.error,
            { title: "Its last change doesn’t load" },
          ),
          feedback(
            "workflow-broken",
            definition.error ?? missed?.lastRun.error?.replace(START + ": ", ""),
            { title: definition.error ? "It can’t run" : "It couldn’t start" },
          ),
        ],
        [...(tab === "runs" ? [runsTab(chrome)] : stepsTab(definition))],
      ),
      changing && (changing.error || changedForm()) ? saveBar(definition) : null,
      options([
        menuItem({
          key: "workflow-extension",
          symbol: "extensions",
          title: "Open in Extensions",
          onPress: () => {
            openMenu = null;
            openPage("extensions");
          },
        }),
      ]),
    ]);
  }

  const offered = () =>
    templates.filter(({ trigger }) => {
      const kind = trigger && kinds.of(trigger.kind);
      return !trigger || (kind && kind.connected !== false);
    });

  function templateCard({ title, summary, symbol, steps, trigger, id, prompt }, width) {
    const kind = trigger && kinds.of(trigger.kind);
    const starts = trigger && describe(trigger, kind).title;
    return col(
      {
        key: "workflow-template-" + id,
        role: "button",
        label: title,
        ...(agent.busy() || !ctx.connected || !readyModel(null)
          ? { disabled: true }
          : { focusable: true, hover: "surface-2", onPress: () => write(prompt) }),
        w: width,
        h: "full",
        px: 14,
        pt: 14,
        pb: 12,
        gap: 10,
        fill: "surface-1",
        radius: radius.panel,
        shadow: "raised",
      },
      [
        row({ w: "full", gap: 10, align: "center" }, [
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
            [icon(symbol, "icon-strong", 14)],
          ),
          label(title, "card", { truncate: true, minW: 0 }),
        ]),
        label(summary, "prose", { wrap: true, maxLines: 2 }),
        box({ grow: 1 }),
        divider(),
        row({ w: "full", gap: 8, align: "center" }, [
          icon(trigger ? sourceSymbol(trigger, kind) : "play", "icon-base", 12),
          label([starts, steps + " steps"].filter(Boolean).join(" · "), "meta", {
            color: "text-weak",
            truncate: true,
            minW: 0,
          }),
        ]),
      ],
    );
  }

  function describeBox(width) {
    if (!readyModel(null)) {
      return automations.modelsRead()
        ? button({
            key: "workflow-connect",
            title: "Connect a provider",
            onPress: () => openSettings("providers"),
          })
        : null;
    }
    const create = () => {
      if (request.trim()) write(request.trim());
    };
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
        icon("regenerate", "text-interactive", 15),
        col({ grow: 1, minW: 0 }, [
          textarea({
            id: "workflow-describe-" + requestVersion,
            name: "Describe the steps, and when to ask you",
            plain: true,
            minH: 22,
            maxLines: 5,
            initial: request,
            transient: true,
            placeholder: "Describe the steps, and when to ask you",
            onChange: ({ text }) => {
              request = text;
            },
            onSubmit: create,
          }),
        ]),
        button({
          key: "workflow-describe-create",
          title: "Create",
          primary: true,
          tooltip: false,
          disabled: !ctx.connected || agent.busy() || !request.trim(),
          onPress: create,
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
    const cards = available
      .filter((entry) => category === tabs[0] || entry.category === category)
      .map((entry) => templateCard(entry, cardWidth));
    const rows = [];
    for (let from = 0; from < cards.length; from += columns) {
      rows.push(
        row(
          {
            key: "workflow-cards-" + category + "-" + from,
            w: "full",
            gap: 12,
            align: "stretch",
            shrink: false,
            enter: "none",
            exit: "none",
          },
          cards.slice(from, from + columns),
        ),
      );
    }
    return col(
      { key: "workflows-new", grow: 1, minH: 0, w: "full", scrollY: true, align: "center" },
      [
        col({ w: inner, pt: 36, pb: 36, gap: 28, align: "center", shrink: false }, [
          col({ w: "full", gap: 16, align: "center" }, [
            rich(
              ["What should happen, ", { text: "step by step", color: "text-interactive" }, "?"],
              { size: 26, lineHeight: 32, weight: 600, color: "text-strong" },
            ),
            describeBox(inner),
          ]),
          row({ w: "full" }, [
            scrollStrip({ active: "workflow-templates-" + category, revision: category }, [
              row({ key: "workflow-categories", maxW: inner, minW: 0, m: -1, pad: 1 }, [
                segments(
                  tabs.map((each) => ({ key: each, title: each })),
                  category,
                  (next) => {
                    category = next;
                  },
                  "workflow-templates",
                  true,
                ),
              ]),
            ]),
          ]),
          opened ? col({ w: "full", gap: 12 }, rows) : afterOpening(),
        ]),
      ],
    );
  }

  const newButton = () =>
    iconTextButton({
      key: "workflow-new",
      title: "New workflow",
      symbol: "plus",
      primary: true,
      tooltip: false,
      disabled: !ctx.connected,
      onPress: () => {
        screen = "new";
        opened = false;
        error = null;
        closeMenus();
        automations.readModels();
        if (ctx.connected) kinds.recheck();
        onlyPage();
      },
    });

  function body(chrome, width) {
    if (screen === "new") return newPage(width);
    if (!defined || !synced) return null;
    if (!defined.length) {
      return emptyState({
        key: "workflows-empty",
        symbol: "queue",
        title: "No workflows yet",
        action: newButton(),
      });
    }
    const onePane = width < MIN_LIST_WIDTH + 1 + MIN_DETAIL_WIDTH;
    if (onePane) {
      shown = selected;
      const definition = byName(selected);
      return reading && definition
        ? row({ w: "full", grow: 1, minH: 0 }, [detail(chrome, definition, width, true)])
        : row({ w: "full", grow: 1, minH: 0 }, [list(chrome, width), afterOpening()]);
    }
    if (shown === selected) shownVersion++;
    const definition = byName(shown);
    const listWidth = Math.max(MIN_LIST_WIDTH, Math.min(LIST_WIDTH, width - 1 - MIN_DETAIL_WIDTH));
    return row({ w: "full", grow: 1, minH: 0 }, [
      list(chrome, listWidth),
      divider({ vertical: true }),
      definition && opened
        ? chrome.memo("workflow-detail", [shown, shownVersion], () =>
            row({ grow: 1, minW: 0, h: "full" }, [
              detail(chrome, definition, width - 1 - listWidth, false),
            ]),
          )
        : null,
      afterOpening(),
      shown === selected || !opened
        ? null
        : afterFrame({
            key: "workflow-shown-" + selected,
            next: true,
            onFrame: () => {
              shown = selected;
              onlyPage();
            },
          }),
    ]);
  }

  const dialog = () =>
    allowing &&
    confirmDialog({
      key: "workflow-allow",
      title: allowing.title,
      message: allowing.message,
      confirmTitle: "Allow full access",
      confirmSymbol: accessLevels["full-access"].symbol,
      danger: false,
      onCancel: () => {
        allowing = null;
      },
      onConfirm: () => {
        const { act } = allowing;
        allowing = null;
        act();
      },
    });

  /** An extension that doesn't load, when a workflow that ran or has triggers is gone. */
  function unloaded() {
    if (!defined) return null;
    const used = [...starters().keys(), ...standing().keys()];
    if (used.every((name) => names.has(name))) return null;
    const failed = [...ctx.extensionProblems.values()].find(
      (each) => each.source === "space" && each.state === "failed",
    );
    return failed && "“" + (failed.name ?? failed.id) + "” doesn’t load. " + failed.error;
  }

  function notice() {
    const message = error ?? agent.error() ?? unloaded();
    if (!message) return null;
    return box({ w: "full", px: 20, pt: 12, shrink: false }, [
      feedback("workflows-error", message, {
        action:
          stream || !ctx.connected
            ? null
            : button({
                key: "workflows-retry",
                title: "Retry",
                compact: true,
                onPress: () => {
                  error = null;
                  follow();
                },
              }),
        dismiss:
          error || agent.error()
            ? () => {
                error = null;
                agent.dismiss();
              }
            : undefined,
      }),
    ]);
  }

  return {
    follow,
    hide,
    disconnect,
    receive,
    newButton,
    creating: () => screen === "new",
    empty: () => !defined?.length,
    backToList: () => {
      screen = "list";
      error = null;
      closeMenus();
    },
    render: (chrome, width) => [notice(), body(chrome, width), dialog()],
  };
};
