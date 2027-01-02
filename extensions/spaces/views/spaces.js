const {
  anchored,
  box,
  button,
  col,
  confirmDialog,
  control,
  copyText,
  dialog,
  divider,
  emptyState,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  input,
  label,
  menu,
  radius,
  row,
  sectionHeading,
  settingRow,
  spaceTile,
  tile,
  tooltip,
} = require("./view");
const { makePickerView } = require("./threads-settings");
const rpc = require("./rpc");

const tabs = [
  { key: "overview", title: "Overview" },
  { key: "projects", title: "Projects" },
];
const colors = ["gray", "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
const mergeMethods = [
  { value: "squash", label: "Squash" },
  { value: "merge", label: "Merge commit" },
  { value: "rebase", label: "Rebase" },
];

function heading(title) {
  return sectionHeading({ title, variant: "settings" });
}

function mark(symbol, text) {
  return tooltip({ text }, [
    row({ w: 20, h: 20, center: true, shrink: false }, [icon(symbol, "icon-base", 14)]),
  ]);
}

function group(title, rows) {
  const shown = rows.filter(Boolean);
  return shown.length ? [box({ h: 16, shrink: false }), heading(title), ...shown] : [];
}

function overridesOf(project, state) {
  const repository = project.repositoryIdentity?.canonicalKey;
  const has = (id) => !!repository && !!state.byId.get(id)?.value?.[repository];
  return [
    project.defaultModelSelection ? "Default model" : null,
    project.defaultThreadEnvMode ? "Workspace" : null,
    has("source-control.projectAccounts") ? "GitHub account" : null,
    has("source-control.projectMergeMethods") ? "Merge method" : null,
    state.byId.get("browser.agentProjects")?.value?.[project.id] === undefined
      ? null
      : "Browser access",
  ].filter(Boolean);
}

module.exports = function spaces({ ctx, invoke, open }) {
  let entries = [],
    read,
    write,
    opening,
    editor,
    removing,
    error;
  let version = 0;
  let host = null;
  let selected = null;
  let tab = "overview";
  let nameDraft = null;
  let projects = null;
  let projectsKey = null;
  let projectsError = null;
  let modelView = null;

  function refresh() {
    if (ctx.connected && !read) read = invoke("spaces.list", {});
  }

  function edit() {
    editor = { name: "" };
    error = null;
    version++;
  }

  function forgetProjects() {
    projects = projectsKey = projectsError = null;
  }

  function leave() {
    selected = nameDraft = null;
    tab = "overview";
    forgetProjects();
  }

  function selectedSpace() {
    return selected === null ? undefined : switcher().spaces.find((s) => s.id === selected);
  }

  /** Opens a space's page. A stopped one stays stopped until its settings are asked for. */
  function select(id, nextTab = "overview") {
    leave();
    error = null;
    selected = id;
    tab = nextTab;
    version++;
    const space = selectedSpace();
    if (space && (space.current || space.running)) host.editInSpace(space);
  }

  function back() {
    if (write || host.writing()) return;
    leave();
    error = null;
    host.closeSelect();
    host.editInSpace(null);
    refresh();
  }

  function start(creating = false) {
    if (!write) {
      editor = removing = null;
      error = null;
      leave();
      if (creating) edit();
    }
    refresh();
  }

  function requestOpen(id, mode) {
    if (!ctx.connected || opening) return;
    opening = { id, mode };
    read = invoke("spaces.list", {});
  }

  function launch(id) {
    requestOpen(id, "window");
  }

  function switchTo(id) {
    requestOpen(id, "switch");
  }

  function openFailed() {
    open("spaces");
    error = "Couldn’t open the space. Check that it’s running on this machine.";
  }

  function adopt(list) {
    entries = list;
    ctx.space = entries.find((s) => s.current);
    if (selected !== null && !selectedSpace()) leave();
  }

  function receive(frame) {
    if (frame.id === read) {
      read = null;
      const action = opening;
      opening = null;
      if (!Array.isArray(frame.result?.spaces)) {
        if (action) openFailed();
        else error = "Couldn’t read spaces.";
        return true;
      }
      adopt(frame.result.spaces);
      if (action) {
        const target = entries.find((s) => s.id === action.id);
        if (!target || (!target.running && !ctx.canStartSpaces) || target.current || !ctx.space)
          openFailed();
        else {
          const payload = { current: ctx.space.id, path: target.path, id: action.id };
          return action.mode === "switch" ? { switchSpace: payload } : { openSpace: payload };
        }
      }
      return true;
    }
    if (frame.id !== write) return false;
    write = null;
    if (removing) {
      const { id } = removing.space;
      if (frame.result?.removed) {
        removing = null;
        entries = entries.filter((s) => s.id !== id);
        leave();
      } else {
        error = rpc.reason(frame.error, "Couldn’t delete the space.");
      }
      refresh();
      return true;
    }
    if (!frame.result?.space) {
      error = rpc.reason(
        frame.error,
        !editor
          ? "Couldn’t save the space. Check your permissions."
          : "Couldn’t create the space. Check your permissions.",
      );
      return true;
    }
    const space = frame.result.space;
    if (space.current) ctx.space = space;
    const index = entries.findIndex((s) => s.id === space.id);
    if (index < 0) entries.push(space);
    else entries[index] = space;
    const created = !!editor;
    editor = error = null;
    if (created) select(space.id);
    else if (nameDraft?.trim() === space.name) {
      nameDraft = null;
      version++;
    }
    refresh();
    return true;
  }

  function disconnect() {
    if (write)
      error = removing
        ? "Connection lost. Check whether the space was deleted before trying again."
        : "Connection lost. Check the space before saving again.";
    write = read = opening = removing = null;
  }

  function valid(name) {
    return ctx.connected && !write && name.length > 0 && name.length <= 80;
  }

  function create() {
    const name = editor.name.trim();
    if (!valid(name)) return;
    if (!opening) read = null;
    error = null;
    write = invoke("spaces.create", { name });
  }

  function update(changes) {
    if (!ctx.connected || write) return;
    if (!opening) read = null;
    error = null;
    write = invoke("spaces.update", { id: selected, ...changes });
  }

  function remove() {
    if (!ctx.connected || write) return;
    if (!opening) read = null;
    error = null;
    write = invoke("spaces.remove", { id: removing.space.id });
  }

  function removal() {
    if (!removing) return null;
    const { space, anchor } = removing;
    return confirmDialog({
      key: "space-removal",
      title: "Delete “" + space.name + "”?",
      message:
        error ??
        "This permanently deletes the space’s folder on this machine, including its threads, settings, secrets and extensions. This can’t be undone.",
      confirmTitle: "Delete space",
      disabled: !!write,
      confirmDisabled: !ctx.connected || !!error,
      focusReturn: anchor,
      onCancel: () => {
        removing = error = null;
      },
      onConfirm: remove,
    });
  }

  function createDialog() {
    if (!editor) return null;
    const target = editor;
    const cancel = () => {
      editor = error = null;
    };
    const field = input({
      id: "space-name",
      name: "Space name",
      placeholder: "Space name",
      w: "full",
      minW: 0,
      shrink: true,
      value: target.name,
      valueVersion: version,
      keepText: true,
      transient: true,
      autoFocus: true,
      onChange: ({ text }) => {
        target.name = text;
      },
      onSubmit: create,
    });
    return dialog(
      {
        key: "space-editor",
        title: "New space",
        focusReturn: "space-create",
        pending: !!write,
        onDismiss: cancel,
        cancelKey: "space-cancel",
        submit: {
          key: "space-save",
          title: "Create space",
          disabled: !valid(target.name.trim()),
          onPress: create,
        },
      },
      [field, error ? feedback("space-error", error) : null],
    );
  }

  function switcher() {
    return {
      current: ctx.space?.id,
      isOnly: entries.length === 1,
      spaces:
        entries.length === 0 && ctx.space
          ? [ctx.space]
          : entries.map((s) => (s.current && ctx.space ? ctx.space : s)),
    };
  }

  function canStart(space) {
    return space.running || !!ctx.canStartSpaces;
  }

  function breadcrumb() {
    const space = selectedSpace();
    if (!space) return null;
    return row({ minW: 0, shrink: true, align: "center", gap: 8 }, [
      row(
        {
          key: "spaces-back",
          role: "button",
          label: "Spaces",
          h: 28,
          align: "center",
          shrink: false,
          focusable: !write,
          onPress: write ? undefined : back,
          hoverGroup: true,
          hoverTransition: 0.1,
        },
        [label("Spaces", "card", { color: "text-weak", hoverGroupColor: "text-strong" })],
      ),
      label("/", "body", { color: "text-weaker" }),
      label(space.name, "card", { key: "space-title", truncate: true, minW: 0, shrink: true }),
    ]);
  }

  function header() {
    const space = selectedSpace();
    if (!space)
      return iconTextButton({
        key: "space-create",
        title: "New space",
        symbol: "plus",
        disabled: !!editor || !ctx.connected,
        onPress: edit,
      });
    if (space.current || !canStart(space)) return null;
    return button({
      key: "space-launch",
      title: "Open in new window",
      disabled: !!opening || !ctx.connected,
      onPress: () => launch(space.id),
    });
  }

  function spaceRow(space, index) {
    return row(
      {
        key: "space-row-" + index,
        role: "button",
        label: space.name,
        w: "full",
        h: 46,
        px: 10,
        gap: 10,
        align: "center",
        shrink: false,
        hover: "surface-hover",
        press: "surface-press",
        radius: radius.lg,
        focusable: ctx.connected,
        onPress: ctx.connected ? () => select(space.id) : undefined,
      },
      [
        spaceTile(space, 20),
        label(space.name, "setting", { truncate: true, minW: 0, grow: 1, weight: 500 }),
        space.current
          ? mark("check", "Current space")
          : space.running
            ? null
            : mark("power", "Stopped"),
        icon("right", "icon-base", 14),
      ],
    );
  }

  function nameField(space) {
    const name = nameDraft?.trim() ?? space.name;
    const dirty = nameDraft !== null && nameDraft !== space.name;
    const save = () => {
      if (dirty && name !== space.name && valid(name)) update({ name });
    };
    const discard = () => {
      nameDraft = null;
      version++;
    };
    return input({
      id: "space-name",
      name: "Name",
      placeholder: "Space name",
      value: nameDraft ?? space.name,
      valueVersion: version,
      transient: true,
      keepText: true,
      w: 254,
      trailing: dirty
        ? [
            iconButton({
              key: "space-name-discard",
              title: "Discard changes",
              symbol: "close",
              size: 24,
              onPress: discard,
            }),
            iconButton({
              key: "space-name-save",
              title: "Save name",
              symbol: "check",
              size: 24,
              color: valid(name) ? "text-interactive" : "icon-weaker",
              onPress: valid(name) ? save : undefined,
            }),
          ]
        : [],
      onChange: ({ text }) => {
        nameDraft = text;
      },
      onSubmit: save,
      onEscape: dirty ? discard : undefined,
    });
  }

  function colorChooser(space) {
    const key = "space-color";
    const choosing = host.isOpenSelect(key);
    const disabled = !ctx.connected || !!write;
    return [
      space.color
        ? iconButton({
            key: "space-color-reset",
            title: "Reset to automatic color",
            symbol: "revert",
            size: control.h,
            onPress: disabled ? undefined : () => update({ color: null }),
          })
        : null,
      spaceTile(space, 26),
      button({
        key,
        title: "Choose color",
        selected: choosing,
        disabled,
        onPress: () => (choosing ? host.closeSelect() : host.openSelect(key)),
      }),
      choosing
        ? anchored(
            {
              anchor: key,
              side: "bottom",
              align: "end",
              gap: 4,
              focusReturn: key,
              onDismiss: host.closeSelect,
            },
            [
              menu({ key: key + "-menu", width: 296, label: "Choose color" }, [
                row(
                  { w: "full" },
                  colors.map((color) => {
                    const name = color[0].toUpperCase() + color.slice(1);
                    return tooltip({ text: name }, [
                      row(
                        {
                          key: key + "-" + color,
                          role: "button",
                          label: name,
                          w: 32,
                          h: 32,
                          center: true,
                          hover: "surface-hover",
                          radius: radius.lg,
                          focusable: true,
                          onPress: () => {
                            host.closeSelect();
                            update({ color });
                          },
                        },
                        [spaceTile({ ...space, color }, 24)],
                      ),
                    ]);
                  }),
                ),
              ]),
            ],
          )
        : null,
    ];
  }

  function accountSections(state) {
    const view = host.view("github.settings.accounts");
    return (state.sourceControl ?? [])
      .filter((section) => section.view === "github.settings.accounts")
      .map((section) => ({
        view,
        state: {
          ...state,
          section: { ...section, props: { ...section.props, title: "GitHub account" } },
        },
      }));
  }

  function setting(state, id, options) {
    const found = state.byId.get(id);
    return found ? host.settingRow({ ...found, ...options.setting }, options) : null;
  }

  function settingGroups(state) {
    const merge = state.byId.get("source-control.mergeMethod");
    return [
      ...group("New threads", [
        modelView.render(state),
        setting(state, "threads.defaultPermissions", { title: "Permissions" }),
        setting(state, "threads.defaultWorkspace", { title: "Workspace" }),
      ]),
      ...group("Source control", [
        ...accountSections(state).flatMap((section) => section.view.render(section.state)),
        merge &&
          setting(state, "source-control.mergeMethod", {
            title: "Merge method",
            control: "select",
            options: mergeMethods,
            setting: { value: merge.value ?? "squash" },
          }),
      ]),
    ];
  }

  function isShown(space, state) {
    return switcher().isOnly ? space.current : state.spaceId === space.id;
  }

  function startRow(space, state) {
    const waiting = isShown(space, state) && state.scopeConnecting;
    return settingRow({ key: "space-start-row", title: "Settings and projects" }, [
      canStart(space)
        ? button({
            key: "space-start",
            title: space.running ? "Try again" : "Start space",
            disabled: !ctx.connected || waiting,
            onPress: () => host.editInSpace(space),
          })
        : copyText({ text: "un serve --space " + space.id }, [
            iconTextButton({
              key: "space-start",
              symbol: "copy",
              title: "Copy start command",
              onPress: () => {},
            }),
          ]),
    ]);
  }

  function removalRow(space) {
    if (space.current || space.id === "default") return [];
    return [
      box({ w: "full", pt: 24, pb: 16, shrink: false }, [divider()]),
      settingRow(
        {
          title: "Delete from this machine",
          detail: space.running ? "Stop it first with un stop --space " + space.id : undefined,
        },
        [
          button({
            key: "space-remove",
            title: "Delete space",
            danger: true,
            disabled: space.running || !ctx.connected || !!write,
            onPress: () => {
              error = null;
              removing = { space, anchor: "space-remove" };
            },
          }),
        ],
      ),
    ];
  }

  function overview(space, state, ready) {
    return [
      heading("Identity"),
      settingRow({ title: "Name" }, [nameField(space)]),
      settingRow({ title: "Color" }, colorChooser(space)),
      ...(ready ? settingGroups(state) : [box({ h: 16, shrink: false }), startRow(space, state)]),
      ...removalRow(space),
    ];
  }

  function projectRow(project, index, space, state) {
    const overrides = overridesOf(project, state).join(", ");
    return row(
      {
        key: "space-project-" + index,
        role: "button",
        label: project.title,
        w: "full",
        h: 46,
        px: 10,
        gap: 10,
        align: "center",
        shrink: false,
        hover: "surface-hover",
        press: "surface-press",
        radius: radius.lg,
        focusable: !state.disabled,
        onPress: state.disabled
          ? undefined
          : () =>
              host.navigate("projects", {
                pushHistory: true,
                returnSpace: space,
                projectId: project.id,
                space,
              }),
      },
      [
        tile({ ...project, look: space.current ? host.lookOf(project, null) : undefined }),
        label(project.title, "setting", { truncate: true, minW: 0, grow: 1, weight: 500 }),
        overrides
          ? label(overrides, "meta", {
              key: "space-project-overrides-" + index,
              truncate: true,
              maxW: 260,
              shrink: false,
            })
          : null,
        icon("right", "icon-base", 14),
      ],
    );
  }

  function projectList(space, state, ready) {
    if (!ready) return [startRow(space, state)];
    if (projectsError)
      return [
        feedback("space-projects-error", projectsError, {
          action: button({
            key: "space-projects-retry",
            title: "Retry",
            compact: true,
            onPress: () => {
              projectsError = null;
            },
          }),
        }),
      ];
    if (!projects) return [];
    if (!projects.length)
      return [
        emptyState({
          key: "space-projects-empty",
          symbol: "folder",
          title: "No projects in this space",
          grow: 0,
        }),
      ];
    return projects.map((project, index) => projectRow(project, index, space, state));
  }

  function issue() {
    if (!error || editor || removing) return null;
    return feedback("space-error", error, {
      action: button({
        key: "space-retry",
        title: "Check again",
        compact: true,
        disabled: !ctx.connected || !!write,
        onPress: () => {
          error = null;
          refresh();
        },
      }),
    });
  }

  function render(state) {
    const space = selectedSpace();
    const pane = { w: "full", shrink: false, enter: "none", exit: "none" };
    if (!space)
      return [
        issue(),
        col({ ...pane, key: "spaces-index" }, switcher().spaces.map(spaceRow)),
        createDialog(),
      ];
    const ready = isShown(space, state) && state.scopeReady;
    return [
      issue(),
      row({ key: "space-navigation", h: 48, w: "full", shrink: false, align: "start" }, [
        host.shared.settingsTabs({
          key: "space-tabs",
          options: tabs,
          value: tab,
          onChange: (next) => {
            host.closeSelect();
            tab = next;
          },
        }),
      ]),
      col(
        { ...pane, key: "space-" + tab },
        tab === "projects" ? projectList(space, state, ready) : overview(space, state, ready),
      ),
      removal(),
    ];
  }

  function settings(settingsHost) {
    host = settingsHost;
    modelView = makePickerView(host, "threads.defaultModel", { title: "Default model" });
    return {
      title: breadcrumb,
      header,
      render,
      onShow(state) {
        const space = selectedSpace();
        if (!space || !isShown(space, state) || !state.scopeReady || !state.connected) return;
        modelView.onShow(state);
        for (const section of accountSections(state)) section.view.onShow(section.state);
        if (!projects && !projectsKey && !projectsError)
          projectsKey = host.invoke("projects.list", {});
      },
      pending: (state) =>
        !!selectedSpace() &&
        (modelView.pending() ||
          accountSections(state).some((section) => section.view.pending(section.state))),
      receive(frame, unwrap) {
        if (modelView.receive(frame, unwrap)) return true;
        if (!projectsKey || frame.id !== projectsKey) return false;
        projectsKey = null;
        const result = unwrap(frame);
        if (Array.isArray(result?.projects)) projects = result.projects;
        else projectsError = rpc.reason(frame.error, "Couldn’t read projects.");
        return true;
      },
      onScopeChange() {
        forgetProjects();
        modelView.onScopeChange();
      },
      onTargetChange() {
        forgetProjects();
        modelView.onTargetChange();
      },
      onHide: () => modelView.onHide(),
      disconnect() {
        forgetProjects();
        modelView.disconnect();
      },
    };
  }

  return {
    remember: () => entries,
    recall(known) {
      entries = [...known];
    },
    start,
    refresh,
    adopt,
    launch,
    canStart: () => !!ctx.canStartSpaces,
    switchTo,
    receive,
    disconnect,
    openFailed,
    switcher,
    select,
    selected: () => selectedSpace() !== undefined,
    settings,
  };
};
