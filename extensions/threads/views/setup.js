const rpc = require("./rpc");
const createProviders = require("./providers");
const {
  agentIcon,
  box,
  button,
  chip,
  col,
  copyText,
  dialog,
  divider,
  icon,
  input,
  label,
  layer,
  radius,
  row,
  selection,
  settingsSwitch,
  spaceTile,
  tooltip,
} = require("./view");

const STEP_META = {
  space: { label: "Space", title: "Welcome to Unblock" },
  import: { label: "Import", title: "Import from another tool" },
  provider: { label: "Providers", title: "Connect your providers" },
  model: { label: "Models", title: "Choose your models" },
  extensions: { label: "Extensions", title: "Choose extensions" },
};

const optional = [
  ["github", "GitHub", "See pull requests and check results in your threads."],
  ["inbox", "Inbox", "See issues and reviews that need your attention."],
  ["automations", "Automations", "Start threads on a schedule or in response to an event."],
];
const prompt = "Build an extension that shows my open pull requests in the sidebar.";

function plural(count, one, many = one + "s") {
  return count + " " + (count === 1 ? one : many);
}

function summarizePreview(preview) {
  const parts = [];
  if (preview.projects?.length) parts.push(plural(preview.projects.length, "project"));
  if (preview.threads?.length) parts.push(plural(preview.threads.length, "thread"));
  if (preview.schedules?.length) parts.push(plural(preview.schedules.length, "schedule"));
  return parts.length ? parts.join(" · ") : "Nothing found at " + preview.from;
}

function summarizeImported(result) {
  const parts = [];
  const p = result.projects?.imported ?? 0;
  const t = result.threads?.imported ?? 0;
  const s = result.schedules?.imported ?? 0;
  if (p) parts.push(plural(p, "project"));
  if (t) parts.push(plural(t, "thread"));
  if (s) parts.push(plural(s, "schedule"));
  if (parts.length) return "Imported " + parts.join(", ");
  const existing =
    (result.projects?.existing ?? 0) +
    (result.threads?.existing ?? 0) +
    (result.schedules?.existing ?? 0);
  return existing ? "Already imported" : "Nothing new to import";
}

function sourceIcon(sourceId) {
  if (sourceId === "claude-code") return agentIcon("claudeAgent", 18, "claudeAgent");
  if (sourceId === "codex") return agentIcon("codex", 18, "codex");
  if (sourceId === "t3code") return icon("t3code", "icon-strong", 18);
  return row({ w: 20, h: 20, radius: radius.md, fill: "bg-weak", center: true, shrink: false }, [
    icon("inbox", "icon-strong", 14),
  ]);
}

function friendlyImportError(error, fallback) {
  const raw = rpc.reason(error, fallback);
  const cleaned = raw.replace(/\s*Pass from with the path to .+$/i, "").trim();
  return cleaned || fallback;
}

function importPathPlaceholder(sourceId) {
  if (sourceId === "claude-code") return "~/.claude/projects";
  if (sourceId === "codex") return "~/.codex/sessions";
  if (sourceId === "t3code") return "~/.t3/userdata/statev2.sqlite";
  return "Custom folder or database path";
}

module.exports = function createSetup({
  invoke,
  subscribe,
  unsubscribe,
  close,
  open,
  ctx,
  enabled: available,
}) {
  const providers = createProviders({ invoke, subscribe, unsubscribe, close, open, ctx });
  let stepId = "space";
  let space;
  let machine;
  let name;
  let spaceKey;
  let machineKey;
  let nearby;
  let nearbyKey;
  let links = [];
  let linksKey;
  let renameKey;
  let importSources;
  let importSourcesKey;
  let importPreviews = {};
  let importResults = {};
  let importPaths = {};
  let importPreviewKey;
  let importRunKey;
  let importSyncs;
  let importSyncsKey;
  let importSyncKey;
  let importError;
  let extensions;
  let listKey;
  let toggleKey;
  let copied;
  let error;

  function stepList() {
    const ids = ["space"];
    if (available("import")) ids.push("import");
    ids.push("provider", "model", "extensions");
    return ids;
  }

  function stepIndex(id = stepId) {
    const ids = stepList();
    const index = ids.indexOf(id);
    return index === -1 ? 0 : index;
  }

  function fetchSpace() {
    error = null;
    if (!space) spaceKey = invoke("spaces.current", {});
    if (available("machines") && !machine && !machineKey)
      machineKey = invoke("machines.status", {});
    if (available("machines") && !nearbyKey && !linksKey) {
      nearbyKey = invoke("machines.nearby", {});
      linksKey = invoke("machines.links", {});
    }
  }

  function start() {
    providers.disconnect();
    stepId = "space";
    space = ctx.space;
    machine = ctx.localMachine;
    name = space?.name;
    spaceKey = machineKey = nearbyKey = linksKey = renameKey = listKey = toggleKey = null;
    importSources = null;
    importSourcesKey = null;
    importPreviews = {};
    importResults = {};
    importPaths = {};
    importPreviewKey = null;
    importRunKey = null;
    importSyncs = null;
    importSyncsKey = null;
    importSyncKey = null;
    importError = null;
    extensions = null;
    copied = false;
    error = null;
    if (ctx.connected) fetchSpace();
  }

  function go(next) {
    error = null;
    importError = null;
    stepId = next;
    if (stepId === "import" && !importSources && !importSourcesKey && ctx.connected) {
      importSourcesKey = invoke("import.sources", {});
    }
    if (stepId === "import" && !importSyncs && !importSyncsKey && ctx.connected) {
      importSyncsKey = invoke("import.syncs", {});
    }
    if (stepId === "provider") providers.start();
    if (stepId === "extensions" && !extensions && !listKey) {
      listKey = invoke("extensions.list", {});
    }
  }

  function previewSource(sourceId) {
    if (!ctx.connected || importPreviewKey || importRunKey) return;
    importError = null;
    const from = (importPaths[sourceId] ?? "").trim();
    importPreviewKey = {
      key: invoke("import.preview", { source: sourceId, ...(from ? { from } : {}) }),
      sourceId,
    };
  }

  function runImport(sourceId) {
    if (!ctx.connected || importPreviewKey || importRunKey) return;
    importError = null;
    const from = (importPaths[sourceId] ?? "").trim();
    importRunKey = {
      key: invoke("import.run", {
        source: sourceId,
        includeSchedules: true,
        ...(from ? { from } : {}),
      }),
      sourceId,
    };
  }

  function toggleSync(sourceId) {
    if (!ctx.connected || importPreviewKey || importRunKey || importSyncKey) return;
    importError = null;
    const from = (importPaths[sourceId] ?? importSyncs?.[sourceId]?.from ?? "").trim();
    importSyncKey = {
      key: invoke("import.keepSyncing", {
        source: sourceId,
        enabled: !importSyncs?.[sourceId],
        ...(from ? { from } : {}),
      }),
      sourceId,
    };
  }

  function receive(frame) {
    if (!frame.id) return false;
    if (frame.id === spaceKey || frame.id === renameKey) {
      const renamed = frame.id === renameKey;
      spaceKey = renameKey = null;
      if (frame.error)
        error = renamed ? "Couldn’t save the space name. Try again." : "Couldn’t read this space.";
      else {
        space = ctx.space = frame.result.space;
        name = space.name;
        if (renamed) go(available("import") ? "import" : "provider");
      }
    } else if (frame.id === machineKey) {
      machineKey = null;
      if (!frame.error) {
        machine = ctx.localMachine = frame.result;
        ctx.machineIcons.setHere(machine);
      }
    } else if (frame.id === nearbyKey) {
      nearbyKey = null;
      if (!frame.error) nearby = frame.result;
    } else if (frame.id === linksKey) {
      linksKey = null;
      if (!frame.error) links = frame.result.links;
    } else if (frame.id === importSourcesKey) {
      importSourcesKey = null;
      if (frame.error) importError = "Couldn’t read import sources.";
      else importSources = frame.result?.sources ?? [];
    } else if (importPreviewKey && frame.id === importPreviewKey.key) {
      const { sourceId } = importPreviewKey;
      importPreviewKey = null;
      if (frame.error) {
        importPreviews = {
          ...importPreviews,
          [sourceId]: { error: friendlyImportError(frame.error, "Couldn’t preview this source.") },
        };
      } else {
        importPreviews = {
          ...importPreviews,
          [sourceId]: { preview: frame.result.preview },
        };
      }
    } else if (importRunKey && frame.id === importRunKey.key) {
      const { sourceId } = importRunKey;
      importRunKey = null;
      if (frame.error) {
        importError = friendlyImportError(frame.error, "Couldn’t import from this source.");
      } else {
        importResults = { ...importResults, [sourceId]: frame.result };
      }
    } else if (frame.id === importSyncsKey) {
      importSyncsKey = null;
      importSyncs = Object.fromEntries(
        (frame.error ? [] : (frame.result?.syncs ?? [])).map((sync) => [sync.source, sync]),
      );
    } else if (importSyncKey && frame.id === importSyncKey.key) {
      const { sourceId } = importSyncKey;
      importSyncKey = null;
      if (frame.error) {
        importError = friendlyImportError(frame.error, "Couldn’t change syncing for this source.");
      } else {
        const { [sourceId]: _stopped, ...others } = importSyncs ?? {};
        importSyncs = frame.result.syncing
          ? { ...others, [sourceId]: { source: sourceId } }
          : others;
        if (frame.result.result)
          importResults = { ...importResults, [sourceId]: frame.result.result };
      }
    } else if (frame.id === listKey) {
      listKey = null;
      if (frame.error) error = "Couldn’t read installed extensions.";
      else extensions = frame.result;
    } else if (frame.id === toggleKey) {
      toggleKey = null;
      if (frame.error) error = "Couldn’t change the extension. Try again.";
      else extensions = extensions.map((ext) => (ext.id === frame.result.id ? frame.result : ext));
    } else return providers.receive(frame);
    return true;
  }

  function disconnect() {
    spaceKey = machineKey = nearbyKey = linksKey = renameKey = listKey = toggleKey = null;
    importSourcesKey = importPreviewKey = importRunKey = importSyncsKey = importSyncKey = null;
    providers.disconnect();
    error = "Connection lost. Reopen Setup to check your changes.";
  }

  function busy() {
    const providerStep = stepId === "provider" || stepId === "model";
    return !!(
      !ctx.connected ||
      spaceKey ||
      renameKey ||
      importSourcesKey ||
      importPreviewKey ||
      importRunKey ||
      importSyncKey ||
      listKey ||
      toggleKey ||
      (providerStep && providers.busy())
    );
  }

  function validName() {
    return name?.trim() && name.trim().length <= 80;
  }

  function advance() {
    if (busy()) return;
    if (stepId === "space") {
      if (!space) return fetchSpace();
      if (!validName()) return;
      if (name.trim() === space.name) return go(available("import") ? "import" : "provider");
      error = null;
      renameKey = invoke("spaces.update", { id: space.id, name: name.trim() });
    } else if (stepId === "import") {
      go("provider");
    } else if (stepId === "provider") {
      if (providers.canContinue()) go("model");
    } else if (stepId === "model") {
      const suggested = providers.suggestedModel();
      if (!suggested || suggested === providers.modelValue()) go("extensions");
      else providers.saveDefault(suggested, () => go("extensions"));
    } else close({ completed: true });
  }

  function back() {
    if (stepId === "space") return close();
    if (stepId === "extensions" && !providers.canContinue()) return go("provider");
    const ids = stepList();
    const index = stepIndex();
    go(ids[Math.max(0, index - 1)]);
  }

  function rail(compact) {
    const ids = stepList();
    const current = stepIndex();
    return col(
      {
        key: "setup-steps",
        w: compact ? 52 : 176,
        px: compact ? 8 : 12,
        pb: 16,
        shrink: false,
        fill: "bg-base",
      },
      [
        row({ w: "full", h: 64, px: 9, align: "center", shrink: false }, [
          compact
            ? tooltip({ text: "Setup", side: "right" }, [icon("settings")])
            : label("Setup", "card"),
        ]),
        col(
          { w: "full", gap: 2 },
          ids.map((id, i) => {
            const meta = STEP_META[id];
            const active = id === stepId;
            const requiresProvider = id === "model";
            const enabled =
              !busy() && i < current && (!requiresProvider || providers.canContinue());
            const stepNode = row(
              {
                key: "setup-step-" + i,
                role: "tab",
                label: meta.label,
                selected: active,
                focusable: enabled,
                onPress: enabled ? () => go(id) : undefined,
                w: "full",
                h: 32,
                px: 9,
                gap: 10,
                align: "center",
                radius: radius.lg,
                hover: enabled ? "surface-hover" : undefined,
              },
              [
                selection("setup-step", active, radius.lg, false),
                row(
                  {
                    w: 18,
                    h: 18,
                    radius: 9,
                    center: true,
                    shrink: false,
                    fill: active ? "accent" : "surface-2",
                  },
                  [
                    label(String(i + 1), "meta", {
                      weight: 500,
                      color: active ? "text-on-accent" : "text-weak",
                    }),
                  ],
                ),
                compact
                  ? null
                  : label(meta.label, "control", {
                      weight: 500,
                      color: active ? "text-strong" : "text-weak",
                    }),
              ],
            );
            const wrapped = compact
              ? tooltip({ text: meta.label, side: "right" }, [stepNode])
              : stepNode;
            return active ? layer(-1, wrapped) : wrapped;
          }),
        ),
      ],
    );
  }

  function otherMachines() {
    const linked = new Set(
      links
        .filter((link) => link.status !== "expired")
        .flatMap((link) => (link.addresses ?? []).map(({ url }) => url)),
    );
    const found = (nearby?.machines ?? [])
      .filter((other) => other.answers !== "offline")
      .map((other) => ({
        ...other,
        state: other.addresses.some((url) => linked.has(url)) ? "linked" : other.answers,
      }));
    return ["unblock", "linked"]
      .flatMap((state) => found.filter((other) => other.state === state))
      .concat(found.filter(({ state }) => state !== "unblock" && state !== "linked"));
  }

  function nearbyRow(other, index) {
    const route = nearby.routes.find(({ id }) => id === other.route)?.title ?? other.route;
    return row({ h: 36, w: "full", align: "center", gap: 10, shrink: false }, [
      tooltip({ text: "On " + route }, [icon("machines")]),
      label(other.name, "card", { grow: 1, minW: 0, color: "text-strong", truncate: true }),
      other.state !== "unblock"
        ? label(other.state === "linked" ? "Linked" : "Unblock not found", "meta", {
            shrink: false,
          })
        : button({
            key: "setup-link-" + index,
            title: "Link",
            compact: true,
            disabled: busy(),
            onPress: () => open("machines", { link: other.name }),
          }),
    ]);
  }

  function spaceStep() {
    const others = otherMachines();
    return col({ w: "full", gap: 8, shrink: false }, [
      label(
        "Agents work in threads. You can close Unblock and they’ll keep working as long as this machine stays awake.",
        "prose",
        { wrap: true },
      ),
      col({ w: "full" }, [
        row({ w: "full", h: 34, align: "center" }, [
          label("Space name", "control", { weight: 500 }),
        ]),
        space
          ? input({
              id: "setup-space-name",
              name: "Space name",
              initial: name,
              autoFocus: true,
              transient: true,
              highlighted: true,
              leading: spaceTile({ ...space, name: name.trim() || space.name }, 18),
              onChange: ({ text }) => {
                name = text;
                error = null;
              },
              onSubmit: advance,
            })
          : row({ w: "full", h: 32, shrink: false }, []),
      ]),
      label(
        space && !validName()
          ? "Use 1 to 80 characters."
          : "Each space has its own threads, settings and accounts.",
        "hint",
        {
          color: space && !validName() ? "status-warning" : "text-weak",
          wrap: true,
        },
      ),
      available("machines")
        ? col({ w: "full" }, [
            row({ h: 34, w: "full", align: "center" }, [
              label("Machines", "control", { weight: 500 }),
            ]),
            row({ h: 36, w: "full", align: "center", gap: 10 }, [
              tooltip({ text: "This machine" }, [icon(ctx.machineIcons.here())]),
              machine?.name
                ? label(machine.name, "card", { color: "text-strong", truncate: true })
                : null,
              chip({ key: "setup-this-machine", text: "This" }),
            ]),
            others.length
              ? col(
                  { key: "setup-nearby", w: "full", maxH: 198, scrollY: true },
                  others.map(nearbyRow),
                )
              : null,
          ])
        : null,
    ]);
  }

  function importStep() {
    const sources = importSources ?? [];
    return col({ key: "setup-import-pane", w: "full", gap: 10, shrink: false }, [
      label(
        "Bring projects, conversations and schedules from other tools into this space without modifying their files.",
        "prose",
        { wrap: true },
      ),
      importError ? label(importError, "meta", { color: "status-danger", wrap: true }) : null,
      sources.length
        ? box(
            {
              w: "full",
              radius: radius.panel,
              fill: "surface-1",
              shadow: "raised",
              shrink: false,
            },
            [
              col(
                {
                  w: "full",
                  maxH: 300,
                  scrollY: true,
                  radius: radius.panel,
                  clip: true,
                },
                sources.map((source, index) => {
                  const entry = importPreviews[source.id];
                  const result = importResults[source.id];
                  const preview = entry?.preview;
                  const previewCount = preview
                    ? (preview.projects?.length ?? 0) +
                      (preview.threads?.length ?? 0) +
                      (preview.schedules?.length ?? 0)
                    : 0;
                  const previewing = importPreviewKey?.sourceId === source.id;
                  const importing = importRunKey?.sourceId === source.id;
                  const sync = importSyncs?.[source.id];
                  const changingSync = importSyncKey?.sourceId === source.id;
                  const showPathInput =
                    !result && !sync && (!!entry?.error || (preview && previewCount === 0));
                  return col(
                    { key: "setup-import-source-" + source.id, w: "full", shrink: false },
                    [
                      index > 0 ? divider() : null,
                      col({ w: "full", px: 12, py: 10, gap: 8, shrink: false }, [
                        row({ w: "full", gap: 10, align: "center", shrink: false }, [
                          sourceIcon(source.id),
                          col({ grow: 1, minW: 0, gap: 2 }, [
                            label(source.title, "card", { truncate: true }),
                            result
                              ? row({ align: "center", gap: 5 }, [
                                  box({
                                    w: 6,
                                    h: 6,
                                    radius: 3,
                                    fill: "status-success",
                                    shrink: false,
                                  }),
                                  label(summarizeImported(result), "meta", {
                                    color: "text-weak",
                                    truncate: true,
                                  }),
                                ])
                              : sync?.lastError
                                ? label(sync.lastError, "meta", { color: "text-weak", wrap: true })
                                : entry?.error
                                  ? label(entry.error, "meta", {
                                      color: "text-weak",
                                      wrap: true,
                                    })
                                  : preview
                                    ? label(summarizePreview(preview), "meta", {
                                        color: previewCount ? "text-weak" : "text-weaker",
                                        truncate: true,
                                      })
                                    : label(source.description, "meta", {
                                        color: "text-weaker",
                                        truncate: true,
                                      }),
                          ]),
                          result || sync
                            ? button({
                                key: "setup-import-sync-" + source.id,
                                title: changingSync
                                  ? sync
                                    ? "Stopping…"
                                    : "Syncing…"
                                  : sync
                                    ? "Stop Syncing"
                                    : "Keep Syncing",
                                compact: true,
                                disabled: busy(),
                                onPress: () => toggleSync(source.id),
                              })
                            : preview && previewCount > 0
                              ? button({
                                  key: "setup-import-run-" + source.id,
                                  title: importing ? "Importing…" : "Import",
                                  compact: true,
                                  primary: true,
                                  disabled: busy(),
                                  onPress: () => runImport(source.id),
                                })
                              : button({
                                  key: "setup-import-preview-" + source.id,
                                  title: previewing ? "Scanning…" : preview ? "Rescan" : "Preview",
                                  compact: true,
                                  disabled: busy(),
                                  onPress: () => previewSource(source.id),
                                }),
                        ]),
                        showPathInput
                          ? row(
                              {
                                key: "setup-import-path-row-" + source.id,
                                w: "full",
                                pl: 28,
                                align: "center",
                                gap: 8,
                                shrink: false,
                              },
                              [
                                input({
                                  id: "setup-import-from-" + source.id,
                                  name: source.title + " path",
                                  placeholder: importPathPlaceholder(source.id),
                                  value: importPaths[source.id] ?? "",
                                  mono: true,
                                  keepText: true,
                                  transient: true,
                                  w: undefined,
                                  grow: 1,
                                  minW: 0,
                                  compact: true,
                                  onChange: ({ text }) => {
                                    importPaths = { ...importPaths, [source.id]: text };
                                  },
                                  onSubmit: () => previewSource(source.id),
                                }),
                              ],
                            )
                          : null,
                      ]),
                    ],
                  );
                }),
              ),
            ],
          )
        : importSources
          ? label("No import sources are installed.", "meta")
          : null,
    ]);
  }

  function extensionStep() {
    const cards = optional.flatMap(([id, title, description]) => {
      const ext = extensions?.find((item) => item.id === id);
      if (!ext || !ext.canDisable) return [];
      return [
        row(
          {
            key: "setup-card-" + id,
            w: "full",
            h: 56,
            px: 12,
            gap: 10,
            align: "center",
            radius: radius.panel,
            fill: "surface-1",
            shadow: "button",
            shrink: false,
          },
          [
            row({ w: 26, h: 26, radius: radius.lg, center: true, shrink: false, fill: "bg-weak" }, [
              icon(id, "icon-strong", 14),
            ]),
            col({ grow: 1, minW: 0, gap: 2 }, [
              label(title, "card"),
              label(description, "meta", { truncate: true }),
            ]),
            settingsSwitch({
              key: "setup-extension-" + id,
              title: "Enable " + title,
              checked: ext.enabled,
              disabled: busy(),
              onPress() {
                error = null;
                toggleKey = invoke("extensions.setEnabled", { id, enabled: !ext.enabled });
              },
            }),
          ],
        ),
      ];
    });
    return col({ w: "full", gap: 8, shrink: false }, [
      ...cards,
      !cards.length && extensions
        ? button({
            key: "setup-extensions",
            title: "Manage extensions",
            onPress: () => open("extensions"),
          })
        : null,
      error && !extensions
        ? button({
            key: "setup-retry",
            title: "Retry",
            disabled: busy(),
            onPress: () => go("extensions"),
          })
        : null,
      row({ w: "full", align: "center", gap: 16, pt: 6, shrink: false }, [
        col({ grow: 1, minW: 0, gap: 3 }, [
          label("Try asking your agent", "control", { color: "text-strong", weight: 500 }),
          label(prompt, "meta", { key: "setup-prompt", color: "text-weak", wrap: true }),
        ]),
        copyText(
          {
            text: prompt,
            onCopied() {
              copied = true;
            },
          },
          [
            button({
              key: "setup-copy-prompt",
              title: copied ? "Copied" : "Copy prompt",
              compact: true,
              minW: 100,
              onPress() {},
            }),
          ],
        ),
      ]),
    ]);
  }

  function actionTitle() {
    if (stepId === "extensions") return "Open space";
    if (stepId === "space" && !space && error) return "Retry";
    return "Continue";
  }

  function render(chrome) {
    const width = Math.min(712, chrome.width - 32);
    const compact = width < 650;
    const contentWidth = width - (compact ? 52 : 176) - 40;
    const check = stepId === "provider" && !providers.canContinue();
    const failure =
      error || (stepId === "provider" || stepId === "model" ? providers.error() : null);
    let content;
    if (stepId === "model") {
      content = col(
        { key: "setup-body-model", w: "full", px: 6, shrink: false },
        providers.modelRows({ defaultValue: providers.suggestedModel(), writer: true, mt: 0 }),
      );
    } else if (stepId === "provider") {
      content = col({ key: "setup-body-provider", w: "full", px: 6, shrink: false }, [
        providers.choices(contentWidth < 410),
      ]);
    } else if (stepId === "import") {
      content = col({ key: "setup-body-import", w: "full", px: 6, shrink: false }, [importStep()]);
    } else {
      content = col({ key: "setup-body-" + stepId, w: "full", px: 6, shrink: false }, [
        stepId === "space" ? spaceStep() : extensionStep(),
      ]);
    }
    const minH = Math.min(384, chrome.height - 32);
    const maxH = Math.min(640, chrome.height - 48);
    return dialog(
      {
        key: "page-setup",
        label: "Setup",
        width,
        minH,
        maxH,
        focusReturn: "spaces",
        onDismiss: () => close(),
        rail: rail(compact),
        railDivider: false,
        title: STEP_META[stepId].title,
        titleStyle: "title",
        flush: true,
        pending: !!(spaceKey || renameKey || importRunKey || importSyncKey || toggleKey),
        cancelKey: "setup-cancel",
        footerLeft:
          stepId === "space"
            ? null
            : [
                button({
                  key: "setup-back",
                  title: "Back",
                  compact: true,
                  disabled: busy(),
                  onPress: back,
                }),
                check
                  ? button({
                      key: "setup-skip",
                      title: "Skip for now",
                      quiet: true,
                      compact: true,
                      disabled: busy(),
                      onPress: () => go("extensions"),
                    })
                  : null,
              ],
        submit: {
          key: "setup-continue",
          title: actionTitle(),
          disabled: busy() || !!(stepId === "space" && space && !validName()) || check,
          onPress: advance,
        },
      },
      [
        col({ grow: 1, minW: 0, px: 14, pb: 18 }, [
          failure
            ? label(failure, "control", {
                key: "setup-error",
                mx: 6,
                wrap: true,
                color: "status-danger",
              })
            : null,
          content,
          box({ grow: 1, minH: 0 }),
        ]),
      ],
    );
  }

  return { start, receive, disconnect, render };
};
