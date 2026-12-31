const onlyPage = require("@unblock/onlyPage");
const rpc = require("./rpc");
const { createTriggerEditor, describe, group, sourceSymbol } = require("./automation-triggers");
const {
  afterFrame,
  box,
  button,
  col,
  divider,
  feedback,
  icon,
  input,
  label,
  radius,
  row,
  settingsControls,
} = require("./view");

const POPULAR = "Popular";
const LEVELS = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const lost = "Connection lost. Try again.";

const sameModel = (a, b) => a?.instanceId === b?.instanceId && a?.model === b?.model;

const levelsOf = ({ accessMode }) => LEVELS.slice(LEVELS.indexOf(accessMode));

/** The template cards, and the page that sets one up and adds it. */
module.exports = function createTemplates({
  invoke,
  enabled,
  ctx,
  kinds,
  nameProject,
  openSettings,
  setup,
  outlineRow,
  titles,
  onAdded,
  onFailed,
}) {
  let templates = null;
  let listKey = null;
  let category = POPULAR;
  let form = null;
  let version = 0;
  let openMenu = null;

  const projectOf = (id) => ctx.projects.get(id);

  function load() {
    if (!templates && !listKey && ctx.connected && enabled("workflows")) {
      listKey = invoke("workflows.templates", {});
    }
  }

  /** The template's name, or with its project once a workflow has that name. */
  function freeName(template, projectId) {
    const taken = new Set(titles().map((title) => title.toLowerCase()));
    const place = projectOf(projectId)?.title.replace(/\s+/g, " ").trim().slice(0, 60).trim();
    for (let count = 1; ; count++) {
      const name = [
        template.title,
        ...(count > 1 && place ? ["in " + place] : []),
        ...(count > 2 || (count > 1 && !place) ? [count - (place ? 1 : 0)] : []),
      ].join(" ");
      if (!taken.has(name.toLowerCase())) return name;
    }
  }

  /** The project's own model first, then one from another provider before another of the same. */
  function readyModels({ models }, projectId) {
    const first = setup.readyModel(projectId);
    if (models.length < 2) return models.length ? [first] : [];
    const ready = setup.readyProviders();
    const others = ready.filter((each) => each.id !== first?.instanceId);
    const second = [...others, ...ready]
      .flatMap((each) => each.models.map(({ slug }) => ({ instanceId: each.id, model: slug })))
      .find((each) => !sameModel(each, first));
    return [first, second ?? null];
  }

  function readyAccess(template, projectId) {
    if (!template.choosesAccess) return template.accessMode;
    const access = setup.startingAccess(projectId);
    return levelsOf(template).includes(access) ? access : template.accessMode;
  }

  function open(template) {
    const projectId = setup.startingProject();
    const entry = {
      template,
      key: "add-" + Date.now() + "-" + ++version,
      name: freeName(template, projectId),
      named: false,
      nameVersion: 0,
      projectId,
      models: readyModels(template, projectId),
      picked: new Set(),
      accessMode: readyAccess(template, projectId),
      saving: null,
      error: null,
      drawn: false,
      triggers: createTriggerEditor({
        prefix: "workflow-setup",
        invoke,
        kinds,
        name: nameProject,
        automationId: () => null,
        repositoryOn: (host) => setup.repositoryOn(entry.projectId)(host),
        connect: openSettings,
        hovered: onlyPage,
        changed: () => {
          entry.error = null;
        },
      }),
    };
    if (template.trigger) entry.triggers.startFrom(template.trigger);
    form = entry;
    openMenu = null;
    setup.readMachine();
    onlyPage();
  }

  function changeProject(projectId) {
    const before = setup.repositoryOn(form.projectId);
    form.projectId = projectId;
    form.triggers.movedFrom(before);
    const models = readyModels(form.template, projectId);
    form.models = form.models.map((each, at) => (form.picked.has(at) ? each : models[at]));
    if (!form.picked.has("access")) form.accessMode = readyAccess(form.template, projectId);
    const name = freeName(form.template, projectId);
    if (!form.named && name !== form.name) {
      form.name = name;
      form.nameVersion++;
    }
    form.error = null;
  }

  function missing() {
    const { template, name, projectId, models } = form;
    if (!name.trim()) return "Enter a name.";
    if (!projectOf(projectId)) return "Choose a project.";
    const at = models.findIndex((each) => !each);
    if (at >= 0) {
      return models.length > 1
        ? "Choose a model for the " + template.models[at].toLowerCase() + "."
        : "Choose a model.";
    }
    return models.length > 1 && sameModel(...models) ? "Choose two different models." : null;
  }

  function add() {
    if (form.saving || !ctx.connected) return;
    closeMenus();
    const { triggers, error } = form.triggers.count()
      ? form.triggers.result()
      : { triggers: [], error: null };
    form.error = missing() ?? error;
    if (form.error) return;
    form.saving = invoke("workflows.add", {
      template: form.template.id,
      project: form.projectId,
      title: form.name.trim(),
      models: form.models,
      accessMode: form.accessMode,
      triggers,
      key: form.key,
    });
  }

  function closeMenus() {
    openMenu = null;
    form?.triggers.closeMenus();
  }

  function receive(frame) {
    if (listKey && frame.id === listKey) {
      listKey = null;
      if (frame.error) onFailed(rpc.reason(frame.error, "Couldn’t read the templates."));
      else templates = frame.result.templates;
      return true;
    }
    if (form?.saving && frame.id === form.saving) {
      if (frame.error) {
        form.saving = null;
        form.error = rpc.reason(frame.error, "Couldn’t add the workflow.");
      } else onAdded(frame.result.workflow);
      return true;
    }
    return !!form?.triggers.receive(frame);
  }

  const offered = () =>
    (templates ?? []).filter(({ trigger }) => {
      const kind = trigger && kinds.of(trigger.kind);
      return !trigger || (kind && kind.connected !== false);
    });

  function card(template, width) {
    const { id, title, summary, symbol, outline, trigger } = template;
    const kind = trigger && kinds.of(trigger.kind);
    const starts = trigger && describe(trigger, kind).title;
    return col(
      {
        key: "workflow-template-" + id,
        role: "button",
        label: title,
        ...(ctx.connected
          ? { focusable: true, hover: "surface-2", onPress: () => open(template) }
          : { disabled: true }),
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
          label([starts, outline.length + " steps"].filter(Boolean).join(" · "), "meta", {
            color: "text-weak",
            truncate: true,
            minW: 0,
          }),
        ]),
      ],
    );
  }

  /** The categories with a template to offer, the one that is open and its cards. */
  function browse(width) {
    const available = offered();
    const tabs = [POPULAR, ...new Set(available.map((each) => each.category))];
    if (!tabs.includes(category)) category = POPULAR;
    return {
      tabs,
      category,
      choose: (next) => {
        category = next;
      },
      cards: available
        .filter((each) => category === POPULAR || each.category === category)
        .map((each) => card(each, width)),
    };
  }

  function controls(busy) {
    const { template, models, projectId, accessMode } = form;
    return setup.controls({
      prefix: "workflow-setup",
      busy,
      projectId,
      onProject: changeProject,
      models: template.models.map((title, at) => ({
        key: template.models.length > 1 ? "workflow-setup-model-" + at : "workflow-setup-model",
        label: title + ": ",
        named: template.models.length > 1 ? title : undefined,
        value: models[at],
        onChange: (next) => {
          form.models = models.map((each, index) => (index === at ? next : each));
          form.picked.add(at);
          form.error = null;
        },
      })),
      access: template.choosesAccess
        ? {
            value: accessMode,
            levels: levelsOf(template),
            onChange: (next) => {
              form.accessMode = next;
              form.picked.add("access");
              form.error = null;
            },
          }
        : null,
      opened: openMenu,
      openMenu: (next) => {
        openMenu = next;
      },
    });
  }

  function render(width) {
    const entry = form;
    const busy = !!entry.saving || !ctx.connected;
    return col({ key: "workflow-setup", grow: 1, minH: 0, w: "full" }, [
      col({ grow: 1, minH: 0, w: "full", scrollY: true, align: "center" }, [
        col({ w: Math.min(744, width - 48), pt: 36, pb: 36, gap: 20, shrink: false }, [
          input({
            id: "workflow-setup-name-" + entry.nameVersion,
            name: "Name",
            placeholder: "Name",
            initial: entry.name,
            transient: true,
            autoFocus: entry.nameVersion === 0,
            onChange: ({ text }) => {
              entry.name = text;
              entry.named = true;
              entry.error = null;
            },
            onSubmit: add,
          }),
          group("When", entry.triggers.rows({ disabled: busy, now: Date.now() }), {
            key: "workflow-setup-when",
          }),
          entry.drawn
            ? group("Then", [...entry.template.outline.map(outlineRow), controls(busy)], {
                key: "workflow-setup-then",
              })
            : afterFrame({
                key: "workflow-setup-drawn",
                next: true,
                onFrame: () => {
                  entry.drawn = true;
                  onlyPage();
                },
              }),
          ...entry.triggers.overlay(),
        ]),
      ]),
      col({ key: "workflow-setup-bar", w: "full", shrink: false }, [
        divider(),
        row({ w: "full", minH: 52, px: 24, py: 8, gap: 8, align: "center", justify: "end" }, [
          entry.error
            ? feedback("workflow-setup-error", entry.error, { inline: true })
            : box({ grow: 1 }),
          settingsControls([
            button({
              key: "workflow-setup-cancel",
              title: "Cancel",
              tooltip: false,
              disabled: !!entry.saving,
              onPress: () => {
                closeMenus();
                form = null;
                onlyPage();
              },
            }),
            button({
              key: "workflow-setup-add",
              title: "Add workflow",
              primary: true,
              tooltip: false,
              disabled: busy,
              onPress: add,
            }),
          ]),
        ]),
      ]),
    ]);
  }

  return {
    load,
    receive,
    browse,
    render,
    closeMenus,
    setting: () => !!form,
    close: () => {
      closeMenus();
      form = null;
    },
    /** Fills in models that were still being read when the page opened. */
    modelsRead: () => {
      if (!form || form.saving) return;
      const models = readyModels(form.template, form.projectId);
      form.models = form.models.map((each, at) => each ?? models[at]);
    },
    disconnect: () => {
      listKey = null;
      if (!form) return;
      form.triggers.disconnect();
      if (form.saving) {
        form.saving = null;
        form.error = lost;
      }
    },
  };
};
