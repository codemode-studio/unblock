const rpc = require("./rpc");
const browserSettings = require("./browser-settings");
const githubSettings = require("./github-settings");
const { settingsModelPicker } = require("./pickers");
const {
  anchored,
  box,
  button,
  col,
  confirmDialog,
  dialog,
  divider,
  feedback,
  formRow: sharedFormRow,
  icon,
  iconButton,
  iconTextButton,
  input: textInput,
  label,
  menu,
  menuDivider,
  menuItem,
  copyText,
  openFolder,
  pickFile,
  pickFolder,
  privateText,
  radius,
  row,
  searchField,
  sectionHeading,
  settingRow,
  settingsControls,
  settingsSwitch,
  spaceTile,
  textarea,
  tile,
  tooltip,
  emptyState,
  control,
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
const ICON_FILE_EXTENSIONS = "png,jpg,jpeg,gif,webp,svg,ico,icns,avif";
const line = { w: "full", gap: 10, align: "center", shrink: false };
const body = { truncate: true, minW: 0 };

function heading(title, action) {
  return sectionHeading({ title, action, variant: "settings" });
}

function setting(title, children, hint) {
  return settingRow({ title, hint }, children);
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
  return sharedFormRow({ title }, controls);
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

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function relativeInside(root, file) {
  if (!root || !file) return null;
  const cleanRoot = root.replace(/\/+$/, "");
  const cleanFile = file.replace(/\/+$/, "");
  if (!cleanRoot || !cleanFile.startsWith(cleanRoot + "/")) return null;
  const rel = cleanFile.slice(cleanRoot.length + 1);
  return rel && !rel.startsWith("..") ? rel : null;
}

function localSpaceKey(state) {
  return state?.otherSpace ? (state.spaceId ?? "other") : "default";
}

function machineCacheKey(machine, state) {
  if (machine?.remote) return "remote:" + machine.machine;
  return "local:" + localSpaceKey(state);
}

function providerScopeFor(target, spaceKey) {
  return target?.remote ? "remote:" + target.machine : "local:" + (spaceKey ?? "default");
}

function localTargetOf(state) {
  return (
    state?.localMachine ?? {
      machine: "local",
      name: state?.machineName ?? "This machine",
      remote: false,
    }
  );
}

function machineIdOf(target) {
  return target?.remote ? "remote:" + target.machine : "local";
}

function sameTarget(a, b) {
  if (a?.remote || b?.remote) return !!a?.remote && !!b?.remote && a.machine === b.machine;
  return true;
}

const BROADCAST_FIELDS = new Set([
  "title",
  "projectIcon",
  "faviconPath",
  "defaultModelSelection",
  "defaultThreadEnvMode",
  "pinned",
]);

/** A kernel from before linked machines could read projects refuses instead of answering. */
function isOutdated(error) {
  return /not available to agents|no command named/i.test(rpc.reason(error, ""));
}

function namesOf(machines) {
  return machines.map((m) => m.name).join(", ");
}

function workspaceLabel(value) {
  return value === "worktree" ? "New worktree" : "Current checkout";
}

function modelLabel(value) {
  if (!value?.model) return "Default";
  return value.model;
}

function targetMachines(state) {
  const local = state.localMachine ?? {
    machine: "local",
    name: state.machineName ?? "This machine",
    remote: false,
  };
  if (state.target?.remote) return [state.target];
  if (!state.allMachines) return [local];
  const remotes = (state.machines ?? []).filter((m) => m.remote && !m.disabled);
  return [local, ...remotes];
}

module.exports = function createProjectSettingsViews(host) {
  const { settingsTabs, settingsSelectTrigger } = host.shared;
  const machineProjects = new Map();
  const pendingLists = new Map();
  const pendingWrites = new Map();
  let detailKey = null;
  let providersKey = null;
  let providersScope = null;
  let writeKey = null;
  let providers = null;
  let providerError = null;
  let detail = null;
  let project = null;
  let projectTarget = null;
  let projectSpaceKey = null;
  let projectGroup = null;
  let accounts = null;
  let browserAccess = null;
  let tab = "overview";
  let error = null;
  let script = null;
  let deletingScript = false;
  let removing = false;
  let removalKey = null;
  let losses = null;
  let query = "";
  let draftName = null;
  let revealed = null;
  let revision = 0;

  function checkRemoval() {
    losses = null;
    removalKey = invokeFor(projectTarget, "projects.checkRemove", { projectId: project.id });
  }

  /** After a refusal the project may have other threads than the dialog counted. */
  function rereadForRemoval() {
    losses = null;
    const id = invokeFor(projectTarget, "projects.get", { projectId: project.id });
    detailKey = id
      ? { id, projectId: project.id, target: projectTarget, spaceKey: projectSpaceKey }
      : null;
  }

  function removalMessage(count) {
    if (!count) return "This removes the project from Unblock. Its folder and files stay on disk.";
    const threads =
      count === 1 ? "its thread" : "its " + count + " threads, settled ones included,";
    const lost = losses?.length ? " Unsaved or unmerged work in those worktrees is lost." : "";
    return (
      "This stops and permanently deletes " +
      threads +
      " and Unblock’s worktrees for them." +
      lost +
      " The project’s own folder stays on disk."
    );
  }

  function closeDialog() {
    host.closeSelect();
    removing = false;
    removalKey = null;
    losses = null;
    script = null;
    deletingScript = false;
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

  function clearSelection() {
    section("overview");
    detail = accounts = browserAccess = draftName = detailKey = null;
    project = projectTarget = projectSpaceKey = projectGroup = null;
  }

  function reset() {
    clearSelection();
    machineProjects.clear();
    pendingLists.clear();
    pendingWrites.clear();
    providersKey = providersScope = writeKey = null;
    providers = providerError = null;
    query = "";
  }

  function invokeFor(target, command, input) {
    if (target?.remote && host.invokeOnMachine) {
      return host.invokeOnMachine(target, command, input);
    }
    return host.invoke(command, input);
  }

  function ensureListed(target, state, force = false) {
    const key = machineCacheKey(target, state);
    let bucket = machineProjects.get(key);
    if (!bucket) {
      bucket = { target, projects: null, key: null, failed: false };
      machineProjects.set(key, bucket);
    } else {
      bucket.target = target;
    }
    if (force || (bucket.projects === null && !bucket.key && !bucket.failed)) {
      const id = invokeFor(target, "projects.list", {});
      if (id) {
        bucket.key = id;
        bucket.failed = false;
        pendingLists.set(id, { key, target });
      }
    }
  }

  function loadProviders(target = projectTarget, spaceKey = projectSpaceKey) {
    const scope = providerScopeFor(target, spaceKey);
    if (providersKey?.scope === scope) return;
    if (providersScope && providersScope !== scope) {
      providers = null;
    }
    providerError = null;
    providersScope = scope;
    const id = invokeFor(target, "threads.providers", {});
    providersKey = id ? { id, target, scope } : null;
  }

  function ensureProvidersForSelection(state) {
    const scope = providerScopeFor(projectTarget, projectSpaceKey ?? localSpaceKey(state));
    if (providersScope !== scope) {
      providers = null;
      providerError = null;
      providersKey = null;
      loadProviders(projectTarget, projectSpaceKey ?? localSpaceKey(state));
    } else if (!providers && !providersKey) {
      loadProviders(projectTarget, projectSpaceKey ?? localSpaceKey(state));
    }
  }

  function findProjectEntry(id, state) {
    const machines = targetMachines(state);
    for (const m of machines) {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      const found = bucket?.projects?.find((p) => p.id === id);
      if (found) return { project: found, target: m };
    }
    return null;
  }

  function selectGroup(group, state) {
    section("overview");
    detail = accounts = browserAccess = draftName = detailKey = null;
    if (!group) {
      project = projectTarget = projectSpaceKey = projectGroup = null;
      return;
    }
    const primary = group.instances[0];
    projectGroup = group;
    project = primary.project;
    projectTarget = primary.target;
    projectSpaceKey = localSpaceKey(state);
    const id = invokeFor(projectTarget, "projects.get", { projectId: project.id });
    detailKey = id
      ? { id, projectId: project.id, target: projectTarget, spaceKey: projectSpaceKey }
      : null;
    ensureProvidersForSelection(state);
  }

  function selectById(id, state) {
    if (!id) return selectGroup(null, state);
    const found = findProjectEntry(id, state);
    if (!found) {
      detail = accounts = browserAccess = draftName = detailKey = null;
      project = null;
      projectTarget = null;
      projectSpaceKey = localSpaceKey(state);
      projectGroup = null;
      const reqId = host.invoke("projects.get", { projectId: id });
      detailKey = reqId
        ? { id: reqId, projectId: id, target: null, spaceKey: projectSpaceKey }
        : null;
      ensureProvidersForSelection(state);
      return;
    }
    const grouped = buildGroupedRows(state).find((g) =>
      g.instances.some((inst) => inst.project.id === id),
    );
    selectGroup(
      grouped ?? {
        key: found.project.id,
        primary: found.project,
        instances: [found],
      },
      state,
    );
  }

  function update(changes, state) {
    if (writeKey || !detail || !project) return;
    error = null;
    const originTarget = projectTarget;
    const originSpaceKey = localSpaceKey(state);
    const originCacheKey = machineCacheKey(originTarget, state);
    const id = invokeFor(originTarget, "projects.update", { projectId: project.id, ...changes });
    if (!id) return;
    writeKey = {
      id,
      projectId: project.id,
      target: originTarget,
      spaceKey: originSpaceKey,
      cacheKey: originCacheKey,
      pinnedAt: project.pinnedAt,
    };
    const sharedChanges = {};
    for (const [k, v] of Object.entries(changes)) {
      if (BROADCAST_FIELDS.has(k)) sharedChanges[k] = v;
    }
    if (
      Object.keys(sharedChanges).length > 0 &&
      state?.allMachines &&
      projectGroup &&
      projectGroup.instances.length > 1
    ) {
      writeKey.changes = sharedChanges;
      for (const inst of projectGroup.instances) {
        if (sameTarget(inst.target, originTarget)) continue;
        const extraKey = invokeFor(inst.target, "projects.update", {
          projectId: inst.project.id,
          ...sharedChanges,
        });
        if (extraKey) {
          pendingWrites.set(extraKey, {
            changes: sharedChanges,
            target: inst.target,
            spaceKey: originSpaceKey,
            cacheKey: machineCacheKey(inst.target, state),
            projectId: inst.project.id,
            pinnedAt: inst.project.pinnedAt,
          });
        }
      }
    }
  }

  function invalidateBucket(cacheKey) {
    const bucket = machineProjects.get(cacheKey);
    if (bucket) {
      bucket.projects = null;
      bucket.failed = false;
    }
  }

  function replaceProjectInCache(updated, target, cacheKey, spaceKey) {
    const merge = (prev) =>
      !updated.repositoryIdentity && prev?.repositoryIdentity
        ? { ...updated, repositoryIdentity: prev.repositoryIdentity }
        : updated;
    const bucket = cacheKey ? machineProjects.get(cacheKey) : null;
    const buckets = bucket ? [bucket] : [...machineProjects.values()];
    for (const entry of buckets) {
      if (!bucket && !sameTarget(entry.target, target)) continue;
      if (entry.projects) {
        entry.projects = entry.projects.map((p) => (p.id === updated.id ? merge(p) : p));
      }
    }
    if (projectGroup && (target?.remote || (spaceKey && projectSpaceKey === spaceKey))) {
      const nextInstances = projectGroup.instances.map((inst) =>
        inst.project.id === updated.id && sameTarget(inst.target, target)
          ? { ...inst, project: merge(inst.project) }
          : inst,
      );
      projectGroup = {
        ...projectGroup,
        primary: nextInstances[0]?.project ?? projectGroup.primary,
        instances: nextInstances,
      };
    }
  }

  function receive(frame, unwrap) {
    if (accounts?.receive(frame, unwrap) || browserAccess?.receive(frame)) return true;
    const { id } = frame;
    if (!id) return false;
    if (pendingLists.has(id)) {
      const req = pendingLists.get(id);
      pendingLists.delete(id);
      const bucket = machineProjects.get(req.key);
      const result = host.unwrapForMachine(frame, req.target ?? null);
      if (bucket) {
        if (bucket.key === id) bucket.key = null;
        if (Array.isArray(result?.projects)) {
          bucket.projects = result.projects;
          bucket.failed = false;
        } else {
          bucket.failed = isOutdated(frame.error) ? "outdated" : "unanswered";
          if (!req.target?.remote) {
            bucket.projects = bucket.projects ?? [];
            error = rpc.reason(frame.error, "Couldn’t read projects.");
          }
        }
      }
      return true;
    }
    if (pendingWrites.has(id)) {
      const req = pendingWrites.get(id);
      const result = host.unwrapForMachine(frame, req.target ?? null);
      if (frame.error || !result?.project) {
        error =
          "Couldn’t save project on " +
          (req.target?.name ?? "remote machine") +
          ": " +
          rpc.reason(frame.error, "Unable to update project.");
      } else {
        for (const [key, earlier] of pendingWrites) {
          if (key === id) break;
          if (earlier.cacheKey === req.cacheKey && earlier.projectId === req.projectId)
            pendingWrites.delete(key);
        }
        if (result.project.pinnedAt !== req.pinnedAt) invalidateBucket(req.cacheKey);
        else replaceProjectInCache(result.project, req.target, req.cacheKey, req.spaceKey);
      }
      pendingWrites.delete(id);
      return true;
    }
    if (providersKey && id === providersKey.id) {
      const req = providersKey;
      providersKey = null;
      if (req.scope !== providersScope) return true;
      const result = host.unwrapForMachine(frame, req.target ?? null);
      if (Array.isArray(result)) providers = result;
      else providerError = rpc.reason(frame.error, "Couldn’t read models.");
      return true;
    }
    if (detailKey && id === detailKey.id) {
      const req = detailKey;
      detailKey = null;
      const result = host.unwrapForMachine(frame, req.target ?? null);
      if (!result?.project) {
        error = rpc.reason(frame.error, "Couldn’t read the project.");
      } else {
        detail = result;
        if (removing && detail.threadCount) checkRemoval();
        const identity =
          result.project.repositoryIdentity ??
          project?.repositoryIdentity ??
          (result.repository?.canonicalKey
            ? { canonicalKey: result.repository.canonicalKey }
            : null);
        project = identity ? { ...result.project, repositoryIdentity: identity } : result.project;
        projectTarget = req.target;
        projectSpaceKey = req.spaceKey;
        accounts = !projectTarget?.remote
          ? githubSettings.forProject(host, project, result.repository)
          : null;
      }
      return true;
    }
    if (removalKey && id === removalKey) {
      removalKey = null;
      const result = host.unwrapForMachine(frame, projectTarget ?? null);
      if (result?.losses) losses = result.losses;
      else error = rpc.reason(frame.error, "Couldn’t check the project’s threads.");
      return true;
    }
    if (writeKey && id === writeKey.id) {
      const req = writeKey;
      writeKey = null;
      const result = host.unwrapForMachine(frame, req.target ?? null);
      if (!result?.project && !result?.removed) {
        error = rpc.reason(frame.error, "Couldn’t save the project.");
        if (removing) rereadForRemoval();
        return true;
      }
      revealed = null;
      if (!req.target?.remote) host.projectsChanged();
      const stillActive =
        project?.id === req.projectId &&
        sameTarget(projectTarget, req.target) &&
        (req.target?.remote || projectSpaceKey === req.spaceKey);
      if (result.removed) {
        if (stillActive) clearSelection();
        invalidateBucket(req.cacheKey);
      } else {
        const updated =
          stillActive && !result.project.repositoryIdentity && project?.repositoryIdentity
            ? { ...result.project, repositoryIdentity: project.repositoryIdentity }
            : result.project;
        if (stillActive) {
          project = updated;
          if (draftName?.trim() === updated.title) {
            draftName = null;
            revision++;
          }
          if (script) closeDialog();
        }
        if (updated.pinnedAt !== req.pinnedAt) {
          invalidateBucket(req.cacheKey);
        } else {
          replaceProjectInCache(updated, req.target, req.cacheKey, req.spaceKey);
        }
      }
      return true;
    }
    return false;
  }

  function ambiguousCanonicalKeys(machines, state) {
    const ambiguous = new Set();
    for (const m of machines) {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      const list = bucket?.projects ?? [];
      const seen = new Set();
      for (const p of list) {
        const key = p.repositoryIdentity?.canonicalKey;
        if (!key) continue;
        if (seen.has(key)) ambiguous.add(key);
        else seen.add(key);
      }
    }
    return ambiguous;
  }

  function buildGroupedRows(state) {
    const machines = targetMachines(state);
    const canGroup = state.allMachines && machines.length > 1;
    const ambiguous = canGroup ? ambiguousCanonicalKeys(machines, state) : null;
    const groups = [];
    const byCanonical = new Map();
    for (const m of machines) {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      const list = bucket?.projects ?? [];
      for (const p of list) {
        const rawCanonical = canGroup ? p.repositoryIdentity?.canonicalKey : null;
        const canonical = rawCanonical && !ambiguous.has(rawCanonical) ? rawCanonical : null;
        if (canonical && byCanonical.has(canonical)) {
          byCanonical.get(canonical).instances.push({ project: p, target: m });
          continue;
        }
        const entry = {
          key: canonical ?? (m.remote ? m.machine + ":" : "") + p.id,
          primary: p,
          instances: [{ project: p, target: m }],
        };
        if (canonical) byCanonical.set(canonical, entry);
        groups.push(entry);
      }
    }
    return groups;
  }

  function titleBar() {
    if (!project) return null;
    function crumb(key, text, onPress) {
      return row(
        {
          key,
          role: onPress ? "button" : undefined,
          label: text,
          minW: 0,
          shrink: !onPress,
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
            minW: 0,
            shrink: true,
            color: onPress ? "text-weak" : "text-strong",
            hoverGroupColor: onPress ? "text-strong" : undefined,
          }),
        ],
      );
    }
    return row({ minW: 0, shrink: true, align: "center", gap: 8 }, [
      crumb("projects-back", "Projects", clearSelection),
      label("/", "body", { color: "text-weaker" }),
      crumb("project-title", project.title, null),
    ]);
  }

  function addButton(state) {
    if (state.otherSpace || state.target?.remote) return null;
    return iconTextButton({
      key: "projects-add",
      title: "Add project",
      symbol: "plus",
      disabled: state.disabled,
      onPress: host.addProject,
    });
  }

  function isLoaded(state) {
    return targetMachines(state).some((m) => {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      return !!bucket && bucket.projects !== null;
    });
  }

  function isListing(m, state) {
    return !!machineProjects.get(machineCacheKey(m, state))?.key;
  }

  function hasNoProjects(state) {
    return isLoaded(state) && !buildGroupedRows(state).length;
  }

  function header(state) {
    if (project) return null;
    return hasNoProjects(state) ? null : addButton(state);
  }

  function projectRow(state, g, i) {
    const p = g.primary;
    const pinned = g.instances.some((inst) => inst.project.pinnedAt);
    return row(
      {
        ...line,
        key: "project-settings-" + i,
        role: "button",
        label: p.title,
        h: 46,
        px: 10,
        hover: "surface-hover",
        press: "surface-press",
        radius: radius.lg,
        focusable: !state.disabled,
        onPress: state.disabled ? undefined : () => selectGroup(g, state),
      },
      [
        tile({ ...p, look: host.lookOf(p, g.instances[0].target) }),
        label(p.title, "setting", { ...body, grow: 1, weight: 500 }),
        pinned ? tooltip({ text: "Pinned" }, [icon("pin", "icon-base", 14)]) : null,
        state.allMachines
          ? row(
              { align: "center", gap: 4, shrink: false },
              g.instances.map((inst, idx) =>
                tooltip(
                  {
                    key: "project-machine-" + i + "-" + idx,
                    text: inst.target.name,
                  },
                  [
                    row(
                      {
                        w: 20,
                        h: 20,
                        center: true,
                        shrink: false,
                      },
                      [icon(host.machineIcon(inst.target.machine), "icon-base", 14)],
                    ),
                  ],
                ),
              ),
            )
          : null,
        icon("right", "icon-base", 14),
      ],
    );
  }

  function projectIndex(state) {
    const needle = query.trim().toLowerCase();
    const matches = (group) =>
      group.instances.some(({ project: p }) =>
        [
          p.title,
          p.workspaceRoot,
          p.repositoryIdentity?.displayName,
          p.repositoryIdentity?.name,
        ].some((text) => text?.toLowerCase().includes(needle)),
      );
    function clear() {
      query = "";
      revision++;
    }
    const rows = buildGroupedRows(state)
      .filter(matches)
      .map((group, index) => projectRow(state, group, index));
    const loaded = isLoaded(state);
    const clone = state.byId.get("threads.cloneFolder");
    const none = hasNoProjects(state);
    return [
      none
        ? null
        : row({ key: "projects-search-row", w: "full", h: 32, shrink: false }, [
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
      none ? null : box({ key: "projects-search-gap", h: 10, shrink: false }),
      ...rows,
      loaded && rows.length === 0 && !error
        ? needle
          ? emptyState({
              key: "projects-empty",
              symbol: "find",
              title: "No matching projects",
              grow: 0,
            })
          : emptyState({
              key: "projects-empty",
              symbol: "folder",
              title: "No projects yet",
              detail: "Add a project to manage its name, icon, checkouts and actions.",
              action: addButton(state),
              grow: 0,
            })
        : null,
      clone ? box({ key: "projects-clone-gap", h: 12, shrink: false }) : null,
      clone ? heading("New projects") : null,
      clone ? host.settingRow(clone, { inputWidth: 254 }) : null,
    ];
  }

  function resetButton(key, title, changes, disabled, state) {
    return iconButton({
      key,
      title,
      symbol: "revert",
      size: control.h,
      onPress: disabled ? undefined : () => update(changes, state),
    });
  }

  function machineDiffControl(key, instances, formatValue, disabled) {
    if (!instances || instances.length <= 1) return { button: null, popover: null };
    const open = host.isOpenSelect(key);
    return {
      button: iconButton({
        key,
        title: "Values differ across machines",
        symbol: "machines",
        size: control.h,
        iconSize: 14,
        color: "icon-base",
        pressed: open,
        onPress: disabled
          ? undefined
          : () => {
              if (open) host.closeSelect();
              else host.openSelect(key);
            },
      }),
      popover: open
        ? popup(
            key,
            "Values across machines",
            260,
            [
              row({ w: "full", px: 6, py: 4, shrink: false }, [
                label("Differs across machines", "meta", {
                  color: "text-weak",
                  weight: 500,
                }),
              ]),
              ...instances.map((inst, idx) =>
                row(
                  {
                    key: key + "-row-" + idx,
                    w: "full",
                    minH: 30,
                    px: 6,
                    py: 4,
                    gap: 8,
                    align: "center",
                    shrink: false,
                  },
                  [
                    icon(host.machineIcon(inst.target?.machine), "icon-base", 14),
                    label(inst.target?.name ?? "This machine", "control", {
                      color: "text-strong",
                      grow: 1,
                      minW: 0,
                      truncate: true,
                    }),
                    label(formatValue(inst.project), "meta", {
                      color: "text-weak",
                      maxW: 110,
                      truncate: true,
                      shrink: false,
                    }),
                  ],
                ),
              ),
            ],
            host.closeSelect,
          )
        : null,
    };
  }

  function nameField(disabled, state) {
    const dirty = draftName != null && draftName !== project.title;
    const save = () => {
      if (!disabled && dirty && draftName.trim()) update({ title: draftName.trim() }, state);
    };
    function discard() {
      draftName = null;
      revision++;
    }
    return textInput({
      id: "project-name",
      name: "Name",
      placeholder: "Project name",
      value: draftName ?? project.title,
      valueVersion: revision,
      transient: true,
      keepText: true,
      w: 254,
      trailing: [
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
      ],
      onChange: ({ text }) => {
        draftName = text;
      },
      onSubmit: save,
      onEscape: dirty ? discard : undefined,
    });
  }

  function iconChooser(disabled, state) {
    const key = "project-icon";
    const chosen = project.projectIcon;
    const hasCustom = !!chosen || !!project.faviconPath;
    const open = host.isOpenSelect(key);
    const colors = ["gray", "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
    const names = ["folder", "search", "inbox", "branch", "machines"];
    function choose(projectIcon) {
      host.closeSelect();
      update({ projectIcon }, state);
    }
    function choice(name, value) {
      const tip = name[0].toUpperCase() + name.slice(1);
      return tooltip({ text: tip }, [
        row(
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
        ),
      ]);
    }
    const currentId = project.id;
    const fileBtn = button({
      key: "project-icon-file",
      title: "Choose file",
      disabled,
    });
    const chooseFileControl = projectTarget?.remote
      ? null
      : disabled
        ? fileBtn
        : pickFile(
            {
              title: "Choose project icon",
              directory: project.workspaceRoot,
              filterName: "Images",
              extensions: ICON_FILE_EXTENSIONS,
              onPick({ file, error: issue }) {
                if (currentId !== project?.id || tab !== "overview") return;
                if (issue) {
                  error = issue;
                  return;
                }
                const rel = relativeInside(project.workspaceRoot, file);
                if (!rel) {
                  error = "Choose an image file inside the project folder.";
                  return;
                }
                update({ faviconPath: rel, projectIcon: null }, state);
              },
            },
            [fileBtn],
          );
    const resetChanges = {
      ...(chosen ? { projectIcon: null } : {}),
      ...(project.faviconPath ? { faviconPath: null } : {}),
    };
    return [
      hasCustom
        ? resetButton(
            "project-icon-reset",
            "Reset to automatic icon",
            resetChanges,
            disabled,
            state,
          )
        : null,
      tile({ ...project, look: host.lookOf(project, projectTarget) }, 26),
      button({
        key,
        title: "Choose icon",
        selected: open,
        disabled,
        onPress: () => {
          if (open) host.closeSelect();
          else host.openSelect(key);
        },
      }),
      chooseFileControl,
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

  function spaceControl(state, disabled) {
    const ownerSpaceName = state.spaceName ?? state.activeSpaceName;
    if (!ownerSpaceName || projectTarget?.remote) return null;
    const key = "project-space";
    const open = host.isOpenSelect(key);
    const choices = host.spaceChoices?.() ?? [];
    const ownerSpace = choices.find((s) => s.name === ownerSpaceName) ??
      state.activeSpace ?? { name: ownerSpaceName };
    return setting(
      "Space",
      [
        settingsSelectTrigger({
          key,
          title: "Space",
          valueText: ownerSpaceName,
          valueNode: row({ align: "center", gap: 6 }, [
            spaceTile(ownerSpace, 18),
            label(ownerSpaceName, "control", {
              color: "text-strong",
              maxW: 180,
              truncate: true,
            }),
          ]),
          open,
          disabled,
          onPress: () => {
            if (open) host.closeSelect();
            else host.openSelect(key);
          },
        }),
        open
          ? popup(
              key,
              "Project space",
              240,
              [
                ...choices.map((choice) => {
                  const isOwner = choice.name === ownerSpaceName;
                  return menuItem({
                    key: "project-space-option-" + (choice.id ?? choice.name),
                    title: choice.name,
                    lead: 18,
                    leading: spaceTile(choice, 18),
                    marked: isOwner,
                    disabled: !isOwner,
                    detail: isOwner ? "Owns this project" : undefined,
                    onPress: isOwner ? () => host.closeSelect() : undefined,
                  });
                }),
                choices.length ? menuDivider() : null,
                menuItem({
                  key: "project-space-manage",
                  lead: 18,
                  symbol: "grid",
                  title: "Manage spaces",
                  onPress: () => {
                    host.closeSelect();
                    host.navigate("spaces", { pushHistory: true, returnProjectId: project.id });
                  },
                }),
              ],
              host.closeSelect,
            )
          : null,
      ],
      "Space that owns this project.",
    );
  }

  function pendingDefaults(current, target, state) {
    if (!pendingWrites.size && !writeKey?.changes) return current;
    const key = machineCacheKey(target, state);
    const value = { ...current };
    for (const request of [...pendingWrites.values(), writeKey]) {
      if (request?.changes && request.cacheKey === key && request.projectId === value.id)
        Object.assign(value, request.changes);
    }
    return value;
  }

  function overview(state, disabled) {
    const instances =
      state.allMachines && projectGroup?.instances?.length > 1
        ? projectGroup.instances.map((inst) => ({
            ...inst,
            project: pendingDefaults(inst.project, inst.target, state),
          }))
        : null;
    const defaults = instances ? pendingDefaults(project, projectTarget, state) : project;
    const modelMixed =
      !!instances &&
      instances.some(
        (inst) =>
          !sameValue(
            inst.project.defaultModelSelection ?? null,
            instances[0].project.defaultModelSelection ?? null,
          ),
      );
    const inheritedWorkspace = state.byId.get("threads.defaultWorkspace")?.value ?? "local";
    const workspaceMixed =
      !!instances &&
      instances.some(
        (inst) =>
          (inst.project.defaultThreadEnvMode ?? inheritedWorkspace) !==
          (instances[0].project.defaultThreadEnvMode ?? inheritedWorkspace),
      );
    const modelDiff = modelMixed
      ? machineDiffControl(
          "project-model-mixed",
          instances,
          (p) => modelLabel(p.defaultModelSelection),
          disabled,
        )
      : { button: null, popover: null };
    const workspaceDiff = workspaceMixed
      ? machineDiffControl(
          "project-workspace-mixed",
          instances,
          (p) => workspaceLabel(p.defaultThreadEnvMode ?? inheritedWorkspace),
          disabled,
        )
      : { button: null, popover: null };
    const model = settingsModelPicker({
      key: "project-model",
      placeholder: "Providers default",
      mixed: modelMixed,
      inherited: !modelMixed && !defaults.defaultModelSelection,
      value: defaults.defaultModelSelection ?? state.byId.get("threads.defaultModel")?.value,
      presets: state.byId.get("threads.modelPresets")?.value,
      hiddenModels: state.byId.get("threads.hiddenModels")?.value,
      modelOrder: state.byId.get("threads.modelOrder")?.value,
      providers,
      error: providerError,
      disabled,
      open: host.isOpenSelect("project-model"),
      onOpen: () => host.openSelect("project-model"),
      onDismiss: host.closeSelect,
      refresh: loadProviders,
      onChange: (value) => update({ defaultModelSelection: value }, state),
    });
    const hasWorkspaceOverride =
      !workspaceMixed &&
      !!defaults.defaultThreadEnvMode &&
      defaults.defaultThreadEnvMode !== inheritedWorkspace;
    const effectiveWorkspace = workspaceMixed
      ? null
      : (defaults.defaultThreadEnvMode ?? inheritedWorkspace);
    const count = detail?.threadCount;
    return [
      heading("Identity"),
      setting("Name", [nameField(disabled, state)]),
      setting(
        "Project icon",
        iconChooser(disabled, state),
        !project.projectIcon && project.faviconPath ? project.faviconPath : null,
      ),
      spaceControl(state, disabled),
      setting("Pin project", [
        settingsSwitch({
          key: "project-pin",
          title: "Pin project",
          checked: !!project.pinnedAt,
          disabled,
          onPress: () => update({ pinned: !project.pinnedAt }, state),
        }),
      ]),
      box({ h: 16 }),
      heading("New threads"),
      setting("Default model", [
        modelDiff.button,
        defaults.defaultModelSelection || modelMixed
          ? resetButton(
              "project-model-reset",
              "Reset to default model",
              { defaultModelSelection: null },
              disabled,
              state,
            )
          : null,
        model.trigger,
        modelDiff.popover,
        model.overlay,
        model.options,
      ]),
      setting("Workspace", [
        workspaceDiff.button,
        hasWorkspaceOverride || workspaceMixed
          ? resetButton(
              "project-workspace-reset",
              "Reset to default (" + workspaceLabel(inheritedWorkspace) + ")",
              { defaultThreadEnvMode: null },
              disabled,
              state,
            )
          : null,
        workspaceMixed ? label("Mixed", "meta", { color: "text-weak", shrink: false }) : null,
        settingsTabs({
          key: "project-workspace",
          disabled,
          value: effectiveWorkspace,
          options: [
            { key: "local", title: "Current checkout" },
            { key: "worktree", title: "New worktree" },
          ],
          onChange: (defaultThreadEnvMode) =>
            update(
              {
                defaultThreadEnvMode:
                  !workspaceMixed && defaultThreadEnvMode === inheritedWorkspace
                    ? null
                    : defaultThreadEnvMode,
              },
              state,
            ),
        }),
        workspaceDiff.popover,
      ]),
      browserAccess?.known() ? box({ h: 16 }) : null,
      browserAccess?.known() ? heading("Browser") : null,
      browserAccess?.known() ? browserAccess.render({ disabled }) : null,
      accounts ? box({ h: 16 }) : null,
      accounts ? heading("Source control") : null,
      accounts ? accounts.render(state) : null,
      box({ w: "full", pt: 24, pb: 16, shrink: false }, [divider()]),
      setting(
        "Remove from Unblock",
        [
          button({
            key: "project-remove",
            title: count ? "Delete project" : "Remove project",
            danger: true,
            disabled,
            onPress: () => {
              removing = true;
              error = null;
              if (count) checkRemoval();
            },
          }),
        ],
        null,
        56,
      ),
      removing
        ? confirmDialog({
            key: "project-remove-dialog",
            title: count
              ? "Delete " + project.title + " and its " + (count === 1 ? "thread?" : "threads?")
              : "Remove " + project.title + "?",
            message: error ?? removalMessage(count),
            confirmTitle: losses?.length
              ? "Delete anyway"
              : count
                ? "Delete project"
                : "Remove project",
            disabled: !!writeKey,
            confirmDisabled: disabled || (!!count && !losses),
            focusReturn: "project-remove",
            onCancel: closeDialog,
            onConfirm: () => {
              const reqId = invokeFor(projectTarget, "projects.remove", {
                projectId: project.id,
                ...(count ? { deleteThreads: true } : {}),
                ...(losses?.length ? { discardChanges: true } : {}),
              });
              if (reqId) {
                writeKey = {
                  id: reqId,
                  projectId: project.id,
                  target: projectTarget,
                  spaceKey: localSpaceKey(state),
                  cacheKey: machineCacheKey(projectTarget, state),
                  pinnedAt: project.pinnedAt,
                };
              }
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
    const addFolder = projectTarget?.remote
      ? null
      : disabled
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
                  update(
                    {
                      addedFolders: [
                        ...added,
                        { name: folder.split("/").at(-1) || folder, path: folder },
                      ],
                    },
                    state,
                  );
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
          label(name, "setting", body),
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
                  : () => update({ addedFolders: added.filter((f) => f.path !== path) }, state),
              })
            : null,
          projectTarget?.remote ? null : folderButton(key + "-open", path),
        ]),
      ]);
    }
    function pathRow(key, name, path, trailing) {
      return row({ ...line, key, h: 56 }, [
        icon("branch"),
        col({ minW: 0, grow: 1, gap: 3 }, [
          label(name, "setting", body),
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
      folderRow(
        projectTarget?.name ?? state.machineName ?? "This machine",
        project.workspaceRoot,
        0,
      ),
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
          projectTarget?.remote ? null : folderButton("project-checkout-open-" + i, path),
        ),
      ),
    ];
  }

  function scriptDialog(state, disabled) {
    if (!script) return null;
    const draft = script;
    const editing = !!draft.id;
    const index = editing ? project.scripts.findIndex((s) => s.id === draft.id) : -1;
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
      update(
        {
          scripts: editing ? scripts.map((s) => (s.id === next.id ? next : s)) : [...scripts, next],
        },
        state,
      );
    }
    function fieldProps(id, key, name, placeholder = name) {
      return {
        id,
        name,
        placeholder,
        value: draft[key] ?? "",
        valueVersion: revision,
        mono: key !== "name",
        keepText: true,
        transient: true,
        autoFocus: key === "name",
        onEscape: writeKey || deletingScript ? undefined : closeDialog,
        onChange: ({ text }) => {
          draft[key] = text;
        },
      };
    }
    const iconKey = "project-script-icon";
    return dialog(
      {
        key: "project-script-dialog",
        title: dialogTitle,
        width: 536,
        maxH: state.height,
        focusReturn: editing ? "project-script-edit-" + index : "project-script-add",
        closeKey: "project-script-close",
        onDismiss: closeDialog,
        pending: !!writeKey,
        scrollY: true,
        footerLeft:
          index >= 0
            ? iconTextButton({
                key: "project-script-delete",
                title: "Delete script",
                symbol: "delete",
                compact: true,
                danger: true,
                disabled,
                onPress: () => {
                  error = null;
                  deletingScript = true;
                },
              })
            : null,
        cancelKey: "project-script-cancel",
        submit: {
          key: "project-script-save",
          title: editing ? "Save" : "Add script",
          disabled: !valid || disabled || deletingScript,
          onPress: save,
        },
        overlay: deletingScript
          ? confirmDialog({
              key: "project-script-removal",
              title: "Delete “" + (project.scripts[index]?.name ?? draft.name) + "”?",
              message: error ?? "This removes the script from the project’s settings.",
              focusReturn: "project-script-delete",
              disabled: !!writeKey,
              confirmDisabled: disabled,
              onCancel: () => {
                deletingScript = false;
                error = null;
              },
              onConfirm: () =>
                update({ scripts: project.scripts.filter((s) => s.id !== draft.id) }, state),
            })
          : null,
      },
      [
        error && !deletingScript ? feedback("project-script-error", error) : null,
        formRow(
          "Name",
          button({
            key: iconKey,
            title: "Choose script icon",
            symbol: scriptIcons[draft.icon],
            disabled,
            onPress: () => host.openSelect(iconKey),
          }),
          textInput({
            ...fieldProps("project-script-name", "name", "Name"),
            w: 254,
          }),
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
        sharedFormRow({ title: "Command", vertical: true }, [
          textarea({
            ...fieldProps("project-script-command", "command", "Command", "Shell command"),
            h: 76,
            maxLines: 4,
          }),
        ]),
        formRow(
          "Preview URL",
          textInput({
            ...fieldProps("project-script-preview", "previewUrl", "Preview URL", "Optional"),
            w: 254,
          }),
        ),
      ],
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
        label(entry.name, "setting", body),
        hidden(key + "-command", "command", entry.command),
      ]),
      when ? label(when, "control", { shrink: false }) : null,
      settingsControls([
        copyText({ text: entry.command }, [
          iconButton({
            key: key + "-copy",
            title: "Copy command",
            symbol: "copy",
            size: control.h,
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
            symbol: "rename",
            size: control.h,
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

  function syncProjectGroup(state) {
    if (!project) return;
    const allTargets = state?.allMachines
      ? targetMachines(state)
      : [localTargetOf(state), ...(state?.machines ?? []).filter((m) => m.remote && !m.disabled)];
    const resolvedTarget = projectTarget?.remote ? projectTarget : localTargetOf(state);
    const canonical =
      project.repositoryIdentity?.canonicalKey ?? detail?.repository?.canonicalKey ?? null;
    const ambiguous =
      canonical && allTargets.length > 1 ? ambiguousCanonicalKeys(allTargets, state) : null;
    const canMatchCanonical = !!canonical && allTargets.length > 1 && !ambiguous?.has(canonical);
    const instances = [];
    const seenMachines = new Set();
    const addInstance = (p, t) => {
      const mKey = machineIdOf(t);
      if (seenMachines.has(mKey)) return;
      seenMachines.add(mKey);
      instances.push({ project: p, target: t });
    };
    if (canMatchCanonical) {
      for (const m of allTargets) {
        const bucket = machineProjects.get(machineCacheKey(m, state));
        const list = bucket?.projects ?? [];
        const match = sameTarget(m, resolvedTarget)
          ? (list.find((p) => p.id === project.id) ?? null)
          : (list.find((p) => p.repositoryIdentity?.canonicalKey === canonical) ?? null);
        if (match) addInstance(match, m);
      }
    }
    if (!seenMachines.has(machineIdOf(resolvedTarget))) {
      addInstance(project, resolvedTarget);
    }
    if (instances.length > 0) {
      projectGroup = {
        key:
          (canMatchCanonical ? canonical : null) ??
          (resolvedTarget?.remote ? resolvedTarget.machine + ":" : "") + project.id,
        primary: instances[0].project,
        instances,
      };
    }
  }

  function render(state) {
    if (project && projectSpaceKey !== localSpaceKey(state)) {
      clearSelection();
    }
    if (detailKey && detailKey.spaceKey !== localSpaceKey(state)) {
      detailKey = null;
    }
    if (project) syncProjectGroup(state);
    const remoteTargets = state.allMachines ? targetMachines(state).filter((m) => m.remote) : [];
    const remotesLoading = remoteTargets.some((m) => {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      return !bucket || !!bucket.key || (bucket.projects === null && !bucket.failed);
    });
    const failedRemotes = remoteTargets.filter((m) => {
      const bucket = machineProjects.get(machineCacheKey(m, state));
      return !!bucket?.failed;
    });
    const disabled = state.disabled || !!writeKey || !detail || !!detailKey || remotesLoading;
    const failedBy = (failed) =>
      failedRemotes.filter((m) => machineProjects.get(machineCacheKey(m, state)).failed === failed);
    const outdated = failedBy("outdated");
    const unanswered = failedBy("unanswered");
    const remoteNotice =
      !script && !removing && failedRemotes.length
        ? col({ w: "full", pb: 12, gap: 8, shrink: false }, [
            outdated.length
              ? feedback(
                  "project-settings-remote-outdated",
                  "Update Unblock on " + namesOf(outdated) + " to see its projects here.",
                )
              : null,
            unanswered.length
              ? feedback(
                  "project-settings-remote-unavailable",
                  "Couldn’t read projects on " + namesOf(unanswered) + ".",
                  {
                    action: button({
                      key: "project-settings-remote-retry",
                      title: "Retry",
                      compact: true,
                      onPress: () => {
                        for (const m of unanswered) ensureListed(m, state, true);
                      },
                    }),
                  },
                )
              : null,
          ])
        : null;
    const issue =
      !script && !removing && error
        ? feedback("project-settings-error", error, {
            dismiss: () => {
              error = null;
            },
          })
        : null;
    const pane = { w: "full", shrink: false, enter: "none", exit: "none" };
    if (!project) {
      return [issue, remoteNotice, col({ ...pane, key: "projects-index" }, projectIndex(state))];
    }
    const content =
      tab === "scripts"
        ? scriptList(state, disabled)
        : tab === "folders"
          ? folders(state, disabled)
          : overview(state, disabled);
    return [
      issue,
      remoteNotice,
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
      onShow(state) {
        if (!state.connected) return;
        const targets = targetMachines(state);
        for (const m of targets) {
          if (!m?.remote) ensureListed(m, state);
        }
        if (project && projectSpaceKey !== localSpaceKey(state)) {
          clearSelection();
        }
        if (detailKey && detailKey.spaceKey !== localSpaceKey(state)) {
          detailKey = null;
        }
        if (project) syncProjectGroup(state);
        if (project && !state.allMachines && state.target) {
          const sameMachine = state.target.remote
            ? projectTarget?.remote && projectTarget.machine === state.target.machine
            : !projectTarget?.remote;
          if (!sameMachine) {
            const match = projectGroup?.instances?.find((inst) =>
              state.target.remote
                ? inst.target?.remote && inst.target.machine === state.target.machine
                : !inst.target?.remote,
            );
            if (match) {
              project = match.project;
              projectTarget = match.target;
              projectSpaceKey = localSpaceKey(state);
              detail = accounts = browserAccess = draftName = null;
              const id = invokeFor(projectTarget, "projects.get", { projectId: project.id });
              detailKey = id
                ? { id, projectId: project.id, target: projectTarget, spaceKey: projectSpaceKey }
                : null;
              ensureProvidersForSelection(state);
            } else {
              clearSelection();
            }
          }
        }
        if (state.initialProjectId && !project && !detailKey) {
          const initialId = host.consumeInitialProject?.() ?? state.initialProjectId;
          selectById(initialId, state);
          if (state.initialProjectTab) tab = state.initialProjectTab;
        }
        for (const m of targets) {
          if (m?.remote) ensureListed(m, state);
        }
        if (project && tab === "overview") {
          accounts?.onShow(state);
          if (detail && !browserAccess && state.byId.has("browser.agents")) {
            const instances = projectGroup?.instances?.map((each) => ({
              target: each.target,
              id: each.project.id,
            }));
            browserAccess = browserSettings.forProject(
              instances ?? [{ target: projectTarget, id: project.id }],
              invokeFor,
              host.unwrapForMachine,
            );
          }
        }
      },
      pending(state) {
        if (project) return !detail && !!detailKey;
        return !isLoaded(state) && targetMachines(state).some((m) => isListing(m, state));
      },
      onScopeChange() {
        closeDialog();
        accounts?.onScopeChange?.();
      },
      onHide() {
        clearSelection();
        accounts?.onHide?.();
      },
      onTargetChange: reset,
      disconnect: reset,
      projectsChanged(id) {
        for (const bucket of machineProjects.values()) {
          if (!bucket.target?.remote) {
            bucket.projects = null;
          }
        }
        if (id) {
          detail = accounts = browserAccess = draftName = detailKey = null;
          project = null;
          projectTarget = null;
          projectSpaceKey = "default";
          projectGroup = null;
          const reqId = host.invoke("projects.get", { projectId: id });
          detailKey = reqId
            ? { id: reqId, projectId: id, target: null, spaceKey: "default" }
            : null;
          loadProviders(null, "default");
        }
      },
      title: titleBar,
      header,
      receive,
      render,
    },
  };
};
