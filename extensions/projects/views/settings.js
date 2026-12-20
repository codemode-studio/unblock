const ui = require("@rune/ui");
const rpc = require("./rpc");
const githubSettings = require("./github-settings");
const { settingsModelPicker } = require("./pickers");
const {
  anchored,
  box,
  button,
  col,
  confirmDialog,
  control,
  dialogActions,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  menu,
  copyText,
  openFolder,
  pickFolder,
  privateText,
  radius,
  row,
  settingsControls,
  searchField,
  settingsSwitch,
  spaceTile,
  textField,
  tile,
} = require("./view");

const tabs = [
  { key: "overview", title: "Overview" },
  { key: "folders", title: "Folders and checkouts" },
  { key: "scripts", title: "Scripts" },
];
const scriptIcons = {
  play: "play",
  test: "test",
  lint: "code",
  configure: "settings",
  build: "hammer",
  debug: "terminal",
};
const line = { w: "full", gap: 10, align: "center", shrink: false };
const body = { lineHeight: 20, color: "text-strong", truncate: true, minW: 0 };
const field = { ...control, w: 254, fill: "bg-base", shadow: "input", shrink: false };

function heading(title, action, h = 44) {
  return row({ ...line, h }, [
    label(title, "control", { grow: 1, weight: 500, lineHeight: 18, truncate: true }),
    action,
  ]);
}

function setting(title, children, hint, h = 48) {
  return row({ ...line, ...(hint ? { minH: 56, py: 7 } : { h }) }, [
    col({ grow: 1, minW: 0, gap: 3 }, [
      label(title, "body", body),
      hint ? label(hint, "meta", { color: "text-weak", wrap: true }) : null,
    ]),
    ...children,
  ]);
}

function popup(key, title, width, children, onDismiss) {
  return anchored(
    { anchor: key, side: "bottom", align: "end", gap: 4, focusReturn: key, onDismiss },
    [menu({ key: key + "-menu", width, label: title }, children)],
  );
}

function folderButton(key, folder) {
  return openFolder({ folder }, [button({ key, title: "Open folder" })]);
}

function formRow(title, ...controls) {
  return setting(title, [settingsControls(controls)], null, 42);
}

function pathText(key, path) {
  return label(path, "reference", {
    key,
    color: "text-weak",
    minW: 0,
    truncate: true,
    selectable: true,
  });
}

module.exports = function createProjectSettingsViews(host) {
  const { settingsTabs, settingsSelectTrigger } = host.shared;
  let projects = null;
  let archived = null;
  let listKey, archiveKey, detailKey, providersKey, writeKey;
  let providers = null;
  let providerError = null;
  let detail = null;
  let project = null;
  let accounts = null;
  let tab = "overview";
  let error = null;
  let script = null;
  let removing = false;
  let query = "";
  let draftName = null;
  let revealed = null;
  let revision = 0;

  function closeDialog() {
    host.closeSelect();
    removing = false;
    script = null;
    error = null;
    revision++;
  }

  function section(next) {
    closeDialog();
    host.clearPrivacy();
    accounts?.onHide();
    revealed = null;
    tab = next;
  }

  function reset() {
    section("overview");
    listKey = archiveKey = detailKey = providersKey = writeKey = null;
    projects = archived = null;
    providers = providerError = null;
    project = detail = draftName = accounts = null;
    query = "";
  }

  function list() {
    listKey = host.invoke("projects.list", {});
    archiveKey = host.invoke("projects.list", { archived: true });
  }

  function loadProviders() {
    if (providersKey) return;
    providerError = null;
    providersKey = host.invoke("threads.providers", {});
  }

  function select(id) {
    section("overview");
    detail = accounts = draftName = detailKey = null;
    project = projects?.find((p) => p.id === id) ?? archived?.find((p) => p.id === id) ?? null;
    if (id) {
      detailKey = host.invoke("projects.get", { projectId: id });
      if (!providers) loadProviders();
    }
  }

  function update(changes) {
    if (writeKey || !detail) return;
    error = null;
    writeKey = host.invoke("projects.update", { projectId: project.id, ...changes });
  }

  function receive(frame, unwrap) {
    if (accounts?.receive(frame, unwrap)) return true;
    const { id } = frame;
    if (!id || ![listKey, archiveKey, detailKey, providersKey, writeKey].includes(id)) return false;
    const result = unwrap(frame);
    if (id === providersKey) {
      providersKey = null;
      if (Array.isArray(result)) providers = result;
      else providerError = rpc.reason(frame.error, "Couldn’t read models.");
    } else if (id === listKey || id === archiveKey) {
      if (id === listKey) {
        listKey = null;
        projects = result?.projects ?? [];
      } else {
        archiveKey = null;
        archived = result?.projects ?? [];
      }
      if (!result) error = rpc.reason(frame.error, "Couldn’t read projects.");
    } else if (id === detailKey) {
      detailKey = null;
      if (!result?.project) {
        error = rpc.reason(frame.error, "Couldn’t read the project.");
      } else {
        detail = result;
        project = result.project;
        accounts = githubSettings.forProject(host, project, result.repository);
      }
    } else {
      writeKey = null;
      if (!result?.project && !result?.removed) {
        error = rpc.reason(frame.error, "Couldn’t save the project.");
        return true;
      }
      revealed = null;
      host.projectsChanged();
      if (result.removed) {
        select(null);
        list();
      } else {
        const before = project;
        project = result.project;
        if (draftName?.trim() === project.title) {
          draftName = null;
          revision++;
        }
        if (script) closeDialog();
        if (project.archivedAt !== before.archivedAt || project.pinnedAt !== before.pinnedAt)
          list();
        else {
          const replace = (p) => (p.id === project.id ? project : p);
          projects = projects?.map(replace);
          archived = archived?.map(replace);
        }
      }
    }
    return true;
  }

  function titleBar() {
    if (!project) return null;
    const overrides = tab === "overrides";
    function crumb(key, text, onPress) {
      return row(
        {
          key,
          role: onPress ? "button" : undefined,
          label: text,
          minW: 0,
          h: 28,
          align: "center",
          focusable: !!onPress && !writeKey,
          onPress: writeKey ? undefined : onPress,
          hoverGroup: !!onPress,
          hoverTransition: 0.1,
        },
        [
          label(text, "card", {
            truncate: true,
            color: onPress ? "text-weak" : "text-strong",
            hoverGroupColor: onPress ? "text-strong" : undefined,
          }),
        ],
      );
    }
    return row({ minW: 0, align: "center", gap: 10 }, [
      crumb("projects-back", "Projects", () => select(null)),
      overrides ? icon("right", "icon-base", 12) : label("/", "body"),
      crumb("project-title", project.title, overrides ? () => section("overview") : null),
      overrides ? icon("right", "icon-base", 12) : null,
      overrides ? label("Overrides", "title", { shrink: false }) : null,
    ]);
  }

  function header(state) {
    if (!project) {
      if (state.otherSpace) return null;
      return iconTextButton({
        key: "projects-add",
        title: "Add project",
        symbol: "plus",
        disabled: state.disabled,
        onPress: host.addProject,
      });
    }
    if (!accounts || tab === "overrides") return null;
    return iconTextButton({
      key: "project-overrides",
      title: "Project overrides",
      symbol: "settings",
      disabled: state.disabled || !!writeKey,
      onPress: () => section("overrides"),
    });
  }

  function projectIndex(state) {
    const needle = query.trim().toLowerCase();
    function entries(values, group, prefix = "") {
      const matches =
        values?.filter((p) =>
          [
            p.title,
            p.workspaceRoot,
            p.repositoryIdentity?.displayName,
            p.repositoryIdentity?.name,
          ].some((text) => text?.toLowerCase().includes(needle)),
        ) ?? [];
      if (!matches.length && prefix) return [];
      return [
        heading(group),
        ...matches.map((p, i) =>
          row(
            {
              ...line,
              key: "project-settings-" + prefix + i,
              role: "button",
              label: p.title,
              h: 46,
              hover: "surface-hover",
              press: "surface-press",
              radius: radius.lg,
              focusable: !state.disabled,
              onPress: state.disabled ? undefined : () => select(p.id),
            },
            [
              tile(p),
              label(p.title, "body", { ...body, grow: 1, weight: 500 }),
              p.pinnedAt ? icon("pin", "icon-base", 14) : null,
              state.machineName
                ? label(state.machineName, "meta", { color: "text-weak", truncate: true })
                : null,
              icon("right", "icon-base", 14),
            ],
          ),
        ),
      ];
    }
    function clear() {
      query = "";
      revision++;
    }
    const activeRows = entries(
      projects,
      state.spaceName ? "Projects in " + state.spaceName : "Projects",
    );
    const archivedRows = entries(archived, "Archived projects", "archived-");
    const clone = state.byId.get("threads.cloneFolder");
    return [
      row({ w: "full", h: 32, shrink: false }, [
        searchField(
          {
            id: "project-settings-search",
            placeholder: "Find a project or repository",
            keepText: true,
            value: query,
            valueVersion: revision,
            onChange: ({ text }) => {
              query = text;
            },
            onEscape: clear,
          },
          query ? clear : null,
        ),
      ]),
      ...activeRows,
      ...archivedRows,
      projects && archived && activeRows.length === 1 && !archivedRows.length && !error
        ? label(needle ? "No matching projects" : "No projects", "control")
        : null,
      clone ? heading("New projects") : null,
      clone ? host.settingRow(clone, { inputWidth: 254 }) : null,
    ];
  }

  function resetButton(key, changes, disabled) {
    return iconButton({
      key,
      title: "Reset to default",
      symbol: "revert",
      size: 24,
      onPress: disabled ? undefined : () => update(changes),
    });
  }

  function nameField(disabled) {
    const dirty = draftName != null && draftName !== project.title;
    const save = () => {
      if (!disabled && dirty && draftName.trim()) update({ title: draftName.trim() });
    };
    function discard() {
      draftName = null;
      revision++;
    }
    return row({ ...field, pr: 4, gap: 2 }, [
      col({ grow: 1, minW: 0, clip: true }, [
        textField({
          id: "project-name",
          name: "Name",
          placeholder: "Project name",
          value: draftName ?? project.title,
          valueVersion: revision,
          transient: true,
          keepText: true,
          maxLines: 1,
          onChange: ({ text }) => {
            draftName = text;
          },
          onSubmit: save,
          onEscape: dirty ? discard : undefined,
        }),
      ]),
      dirty
        ? iconButton({
            key: "project-name-discard",
            title: "Discard changes",
            symbol: "close",
            size: 24,
            onPress: discard,
          })
        : null,
      dirty
        ? iconButton({
            key: "project-name-save",
            title: "Save name",
            symbol: "check",
            size: 24,
            color: !draftName.trim() ? "icon-weaker" : "text-interactive",
            onPress: disabled || !draftName.trim() ? undefined : save,
          })
        : null,
    ]);
  }

  function iconChooser(disabled) {
    const key = "project-icon";
    const chosen = project.projectIcon;
    const open = host.isOpenSelect(key);
    const colors = ["gray", "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
    const names = ["folder", "search", "inbox", "branch", "machines"];
    function choose(projectIcon) {
      host.closeSelect();
      update({ projectIcon });
    }
    function choice(name, value) {
      return row(
        {
          key: key + "-" + name,
          role: "button",
          label: name,
          h: 32,
          w: 32,
          center: true,
          hover: "surface-hover",
          radius: radius.lg,
          focusable: true,
          onPress: () => choose(value),
        },
        [tile({ ...project, projectIcon: value }, 24)],
      );
    }
    return [
      chosen ? resetButton("project-icon-reset", { projectIcon: null }, disabled) : null,
      tile(project, 26),
      button({
        key,
        title: "Choose icon",
        selected: open,
        disabled,
        onPress: () => host.openSelect(key),
      }),
      open
        ? popup(
            key,
            "Choose icon",
            296,
            [
              row(
                { w: "full", justify: "center" },
                names.map((name) =>
                  choice(name, { kind: "lucide", name, color: chosen?.color ?? "blue" }),
                ),
              ),
              row(
                { w: "full" },
                colors.map((color) =>
                  choice(
                    color,
                    chosen?.kind === "lucide"
                      ? { ...chosen, color }
                      : {
                          kind: "monogram",
                          color,
                          text: project.title.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? "P",
                        },
                  ),
                ),
              ),
            ],
            host.closeSelect,
          )
        : null,
    ];
  }

  function overview(state, disabled) {
    const model = settingsModelPicker({
      key: "project-model",
      placeholder: "Providers default",
      inherited: !project.defaultModelSelection,
      value: project.defaultModelSelection ?? state.byId.get("threads.defaultModel")?.value,
      presets: state.byId.get("threads.modelPresets")?.value,
      providers,
      error: providerError,
      disabled,
      open: host.isOpenSelect("project-model"),
      onOpen: () => host.openSelect("project-model"),
      onDismiss: host.closeSelect,
      refresh: loadProviders,
      onChange: (value) => update({ defaultModelSelection: value }),
    });
    const count = detail?.threadCount;
    const archive = !project.archivedAt;
    return [
      heading("Identity"),
      setting("Name", [nameField(disabled)]),
      setting("Project icon", iconChooser(disabled)),
      state.spaceName
        ? setting("Space", [
            settingsSelectTrigger({
              key: "project-space",
              title: "Space",
              valueText: state.spaceName,
              valueNode: row({ align: "center", gap: 6 }, [
                spaceTile({ name: state.spaceName }, 18),
                label(state.spaceName, "control", {
                  color: "text-strong",
                  maxW: 180,
                  truncate: true,
                }),
              ]),
              disabled,
              onPress: () => host.navigate("spaces"),
            }),
          ])
        : null,
      setting("Pin project", [
        settingsSwitch({
          key: "project-pin",
          title: "Pin project",
          checked: !!project.pinnedAt,
          disabled,
          onPress: () => update({ pinned: !project.pinnedAt }),
        }),
      ]),
      box({ h: 16 }),
      heading("New threads"),
      setting("Default model", [
        project.defaultModelSelection
          ? resetButton("project-model-reset", { defaultModelSelection: null }, disabled)
          : null,
        model.trigger,
        model.overlay,
        model.options,
      ]),
      setting("Workspace", [
        project.defaultThreadEnvMode
          ? resetButton("project-workspace-reset", { defaultThreadEnvMode: null }, disabled)
          : null,
        settingsTabs({
          key: "project-workspace",
          disabled,
          value:
            project.defaultThreadEnvMode ??
            state.byId.get("threads.defaultWorkspace")?.value ??
            "local",
          options: [
            { key: "local", title: "Current checkout" },
            { key: "worktree", title: "New worktree" },
          ],
          onChange: (defaultThreadEnvMode) => update({ defaultThreadEnvMode }),
        }),
      ]),
      box({ w: "full", h: 1, mt: 24, mb: 16, fill: "border-weak" }),
      setting(
        archive ? "Hide from project pickers" : "Show in project pickers",
        [
          button({
            key: "project-archive",
            title: archive ? "Archive project" : "Restore project",
            disabled,
            onPress: () => update({ archived: archive }),
          }),
        ],
        archive ? "Keeps threads and files." : null,
        56,
      ),
      setting(
        "Remove from Unblock",
        [
          button({
            key: "project-remove",
            title: "Remove project",
            danger: true,
            disabled: disabled || count !== 0,
            onPress: () => {
              removing = true;
              error = null;
            },
          }),
        ],
        count === 1
          ? "Delete the remaining thread first."
          : count
            ? "Delete the " + count + " remaining threads first, including settled threads."
            : null,
        56,
      ),
      removing
        ? confirmDialog({
            key: "project-remove-dialog",
            title: "Remove " + project.title + "?",
            message:
              error ?? "This removes the project from Unblock. Its folder and files stay on disk.",
            confirmTitle: "Remove project",
            disabled,
            focusReturn: "project-remove",
            onCancel: closeDialog,
            onConfirm: () => {
              writeKey = host.invoke("projects.remove", { projectId: project.id });
            },
          })
        : null,
    ];
  }

  function hidden(key, title, text) {
    return privateText({
      key,
      title,
      text,
      style: "reference",
      revealed: revealed === key,
      onPress: () => {
        revealed = revealed === key ? null : key;
      },
    });
  }

  function folders(state, disabled) {
    const added =
      project.trackedFolders
        ?.filter((f) => !f.discovered)
        .map(({ name, path }) => ({ name, path })) ?? [];
    const current = project.id;
    const add = iconTextButton({
      key: "project-folder-add",
      title: "Add folder",
      symbol: "plus",
      disabled,
    });
    const addFolder = disabled
      ? add
      : pickFolder(
          {
            onPick({ folder, error: issue }) {
              if (current !== project?.id || tab !== "folders") return;
              if (issue) error = issue;
              else if (
                folder &&
                folder !== project.workspaceRoot &&
                !added.some((f) => f.path === folder)
              ) {
                update({
                  addedFolders: [
                    ...added,
                    { name: folder.split("/").at(-1) || folder, path: folder },
                  ],
                });
              }
            },
          },
          [add],
        );
    function folderRow(name, path, index) {
      const key = "project-folder-" + index;
      return row({ ...line, h: 56, key }, [
        icon(index === 0 ? "machines" : "folder"),
        col({ minW: 0, grow: 1, gap: 3 }, [
          label(name, "body", body),
          pathText(key + "-path", path),
        ]),
        settingsControls([
          index
            ? iconButton({
                key: key + "-remove",
                title: "Remove folder from project",
                symbol: "delete",
                size: 32,
                color: "status-danger",
                onPress: disabled
                  ? undefined
                  : () => update({ addedFolders: added.filter((f) => f.path !== path) }),
              })
            : null,
          folderButton(key + "-open", path),
        ]),
      ]);
    }
    function pathRow(key, name, path, trailing) {
      return row({ ...line, key, h: 56 }, [
        icon("branch"),
        col({ minW: 0, grow: 1, gap: 3 }, [
          label(name, "body", body),
          pathText(key + "-path", path),
        ]),
        trailing,
      ]);
    }
    const repositories = detail?.repositories ?? [];
    const checkouts = detail?.checkouts ?? [];
    const root = detail?.repository;
    const rootBranch = checkouts.find(
      (checkout) => checkout.path === project.workspaceRoot,
    )?.branch;
    return [
      heading("Project folders", addFolder),
      folderRow(state.machineName ?? "This machine", project.workspaceRoot, 0),
      ...added.map(({ name, path }, i) => folderRow(name, path, i + 1)),
      root || repositories.length ? box({ h: 16 }) : null,
      root || repositories.length ? heading("Repositories", null, 35) : null,
      root
        ? pathRow(
            "project-repository",
            root.name ?? project.title,
            root.rootPath ?? project.workspaceRoot,
            rootBranch
              ? label(rootBranch, "reference", { color: "text-weak", truncate: true })
              : null,
          )
        : null,
      ...repositories.map(({ name, path }, i) => pathRow("project-repository-" + i, name, path)),
      checkouts.length ? box({ h: 16 }) : null,
      checkouts.length ? heading("Checkouts", null, 35) : null,
      ...checkouts.map(({ path, branch }, i) =>
        pathRow(
          "project-checkout-" + i,
          branch ?? (path === project.workspaceRoot ? "Current checkout" : "Worktree"),
          path,
          folderButton("project-checkout-open-" + i, path),
        ),
      ),
    ];
  }

  function scriptDialog(state, disabled) {
    if (!script) return null;
    const draft = script;
    const editing = !!draft.id;
    const dialogTitle = editing ? "Edit script" : "Add script";
    const valid = !!(draft.name.trim() && draft.command.trim());
    function save() {
      if (disabled || !valid) return;
      const next = {
        ...draft,
        id: draft.id ?? crypto.randomUUID().replaceAll("-", "").slice(0, 24),
        name: draft.name.trim(),
        command: draft.command.trim(),
        previewUrl: draft.previewUrl?.trim() || undefined,
        autoOpenPreview: draft.previewUrl?.trim() ? draft.autoOpenPreview : undefined,
      };
      const scripts = project.scripts ?? [];
      update({
        scripts: editing ? scripts.map((s) => (s.id === next.id ? next : s)) : [...scripts, next],
      });
    }
    function input(id, key, name, placeholder = name) {
      return textField({
        id,
        name,
        placeholder,
        value: draft[key] ?? "",
        valueVersion: revision,
        mono: key !== "name",
        maxLines: key === "command" ? 4 : 1,
        keepText: true,
        transient: true,
        autoFocus: key === "name",
        onEscape: disabled ? undefined : closeDialog,
        onChange: ({ text }) => {
          draft[key] = text;
        },
      });
    }
    const iconKey = "project-script-icon";
    const dialog = col(
      {
        key: "project-script-dialog",
        role: "dialog",
        label: dialogTitle,
        w: 536,
        maxH: state.height,
        radius: radius.panel,
        shadow: "overlay",
        fill: "bg-base",
      },
      [
        col(
          {
            w: "full",
            px: 24,
            pb: 16,
            minH: 0,
            shrink: true,
            scrollY: true,
            radius: radius.panel,
            shadow: "raised",
            fill: "surface-1",
          },
          [
            row({ ...line, h: 56 }, [
              label(dialogTitle, "card", { grow: 1 }),
              iconButton({
                key: "project-script-close",
                title: "Close",
                symbol: "close",
                onPress: disabled ? undefined : closeDialog,
              }),
            ]),
            error ? feedback("project-script-error", error) : null,
            formRow(
              "Name",
              button({
                key: iconKey,
                title: "Choose script icon",
                symbol: scriptIcons[draft.icon],
                disabled,
                onPress: () => host.openSelect(iconKey),
              }),
              row(field, [
                col({ grow: 1, minW: 0 }, [input("project-script-name", "name", "Name")]),
              ]),
              host.isOpenSelect(iconKey)
                ? popup(
                    iconKey,
                    "Script icon",
                    200,
                    [
                      row(
                        { align: "center" },
                        Object.entries(scriptIcons).map(([name, symbol]) =>
                          iconButton({
                            key: iconKey + "-" + name,
                            title: name,
                            symbol,
                            size: 32,
                            pressed: name === draft.icon,
                            onPress: () => {
                              draft.icon = name;
                              host.closeSelect();
                            },
                          }),
                        ),
                      ),
                    ],
                    host.closeSelect,
                  )
                : null,
            ),
            col({ w: "full", my: 10, gap: 9, shrink: false }, [
              label("Command", "body", body),
              col(
                {
                  w: "full",
                  h: 76,
                  px: 12,
                  py: 8,
                  fill: "bg-base",
                  radius: radius.lg,
                  shadow: "input",
                },
                [input("project-script-command", "command", "Command", "Shell command")],
              ),
            ]),
            formRow(
              "Preview URL",
              row(field, [
                col({ grow: 1, minW: 0 }, [
                  input("project-script-preview", "previewUrl", "Preview URL", "Optional"),
                ]),
              ]),
            ),
          ],
        ),
        dialogActions(
          [
            editing
              ? iconTextButton({
                  key: "project-script-delete",
                  title: "Delete script",
                  symbol: "delete",
                  compact: true,
                  danger: true,
                  disabled,
                  onPress: () =>
                    update({ scripts: project.scripts.filter((s) => s.id !== draft.id) }),
                })
              : null,
            box({ grow: 1 }),
            button({
              key: "project-script-cancel",
              title: "Cancel",
              compact: true,
              disabled,
              onPress: closeDialog,
            }),
            button({
              key: "project-script-save",
              title: editing ? "Save changes" : "Add script",
              compact: true,
              primary: true,
              disabled: !valid || disabled,
              onPress: save,
            }),
          ],
          { px: 24, h: 64, shrink: false },
        ),
      ],
    );
    return ui.modal(
      {
        focusReturn: editing
          ? "project-script-edit-" + project.scripts.findIndex((s) => s.id === draft.id)
          : "project-script-add",
        onDismiss: disabled ? undefined : closeDialog,
        onPrimarySubmit: save,
      },
      [dialog],
    );
  }

  function edit(value) {
    closeDialog();
    revealed = null;
    script = { ...value };
  }

  function scriptRow(key, entry, when, action) {
    return row({ ...line, key, h: 62 }, [
      icon(scriptIcons[entry.icon] ?? "terminal"),
      col({ grow: 1, minW: 0, gap: 4 }, [
        label(entry.name, "body", body),
        hidden(key + "-command", "command", entry.command),
      ]),
      when ? label(when, "control", { shrink: false }) : null,
      settingsControls([
        copyText({ text: entry.command }, [
          iconButton({
            key: key + "-copy",
            title: "Copy command",
            symbol: "copy",
            onPress: () => {},
          }),
        ]),
        action,
      ]),
    ]);
  }

  function scriptList(state, disabled) {
    const file = detail?.projectFile;
    return [
      heading(
        "Scripts",
        iconTextButton({
          key: "project-script-add",
          title: "Add script",
          symbol: "plus",
          disabled,
          onPress: () => edit({ name: "", command: "", icon: "play", runOnWorktreeCreate: false }),
        }),
      ),
      ...(project.scripts ?? []).map((s, i) =>
        scriptRow(
          "project-script-" + i,
          s,
          null,
          iconButton({
            key: "project-script-edit-" + i,
            title: "Edit script",
            symbol: "more",
            onPress: disabled ? undefined : () => edit(s),
          }),
        ),
      ),
      file?.error || file?.setup.length || file?.settle.length ? heading(".un/project.json") : null,
      file?.error ? feedback("project-file-error", file.error) : null,
      ...(file?.setup ?? []).map((s, i) => scriptRow("project-setup-" + i, s, "New worktree")),
      ...(file?.settle ?? []).map((s, i) => scriptRow("project-settle-" + i, s, "On settle")),
      scriptDialog(state, disabled),
    ];
  }

  function render(state) {
    const disabled = state.disabled || !!writeKey || !detail || !!detailKey;
    const issue =
      !script && !removing && error
        ? feedback("project-settings-error", error, {
            dismiss: () => {
              error = null;
            },
          })
        : null;
    const pane = { w: "full", shrink: false, enter: "none", exit: "none" };
    if (!project) return [issue, col({ ...pane, key: "projects-index" }, projectIndex(state))];
    if (tab === "overrides") {
      return [
        issue,
        col({ ...pane, key: "project-settings-overrides" }, [
          heading("Source control"),
          accounts.render(state),
        ]),
      ];
    }
    const content =
      tab === "scripts"
        ? scriptList(state, disabled)
        : tab === "folders"
          ? folders(state, disabled)
          : overview(state, disabled);
    return [
      issue,
      row({ key: "project-settings-navigation", h: 48, w: "full", shrink: false, align: "start" }, [
        settingsTabs({
          key: "project-settings-tabs",
          options: tabs,
          value: tab,
          disabled: !!writeKey,
          onChange: section,
        }),
      ]),
      col({ ...pane, key: "project-settings-" + tab }, content),
    ];
  }

  return {
    "projects.settings": {
      localOnly: true,
      onShow(state) {
        if (!state.connected) return;
        if (!projects && !listKey) {
          list();
          if (state.initialProjectId) select(state.initialProjectId);
        }
        if (tab === "overrides") accounts?.onShow(state);
      },
      onHide: reset,
      onTargetChange: reset,
      disconnect: reset,
      projectsChanged(id) {
        list();
        select(id);
      },
      title: titleBar,
      header,
      receive,
      render,
    },
  };
};
