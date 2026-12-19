const ui = require("@rune/ui");
const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");
const {
  accessLevels,
  anchored,
  avatar,
  box,
  button,
  col,
  control,
  feedback,
  icon,
  iconButton,
  label,
  layer,
  menu,
  menuItem,
  radius,
  row,
  selection,
  settingsSwitch,
  textField,
} = require("./view");

const BOT_COLORS = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple"];

const BOT_ACCESS_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"];

const NAV_ITEMS = [
  { id: "general", title: "General", symbol: "settings" },
  { id: "instructions", title: "Instructions", symbol: "details" },
  { id: "memory", title: "Memory", symbol: "book" },
];

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function colorForName(name) {
  const trimmed = name.trim();
  if (!trimmed) return "blue";
  let hash = 0;
  for (let i = 0; i < trimmed.length; i++) {
    hash = (hash * 31 + trimmed.charCodeAt(i)) >>> 0;
  }
  return BOT_COLORS[hash % BOT_COLORS.length] ?? "blue";
}

function firstReadyModel(providers) {
  if (!Array.isArray(providers)) return null;
  for (const provider of providers) {
    if (
      provider.available === false ||
      provider.installed === false ||
      provider.auth?.status === "unauthenticated"
    ) {
      continue;
    }
    const model = provider.models?.[0];
    if (model?.slug) return { instanceId: provider.id, model: model.slug };
  }
  return null;
}

module.exports = function createNewBotModal({ invoke, onCreated }) {
  let open = false;
  let tab = "general";
  let name = "";
  let color = "blue";
  let colorPicked = false;
  let instructions = "";
  let modelSelection = null;
  let accessMode = "auto-accept-edits";
  let dailyMemory = false;
  let dailyMemoryTime = "03:00";
  let openMenu = null;
  let providers = null;
  let providersKey = null;
  let providersError = null;
  let createKey = null;
  let error = null;
  let fieldVersion = 0;

  function fetchProviders() {
    if (providersKey) return;
    providersError = null;
    providersKey = invoke("threads.providers", {});
  }

  function show(initialModel, cachedProviders) {
    open = true;
    tab = "general";
    name = "";
    color = "blue";
    colorPicked = false;
    instructions = "";
    modelSelection = initialModel ?? firstReadyModel(cachedProviders ?? providers);
    accessMode = "auto-accept-edits";
    dailyMemory = false;
    dailyMemoryTime = "03:00";
    openMenu = null;
    error = null;
    createKey = null;
    fieldVersion++;
    if (Array.isArray(cachedProviders) && cachedProviders.length) {
      providers = cachedProviders;
    }
    if (!providers) fetchProviders();
  }

  function close() {
    open = false;
    openMenu = null;
    error = null;
  }

  function receive(frame) {
    if (!frame.id) return false;
    if (frame.id === providersKey) {
      providersKey = null;
      if (frame.error) {
        providersError = rpc.reason(frame.error, "Unable to read models.");
      } else {
        providersError = null;
        providers = Array.isArray(frame.result) ? frame.result : [];
        if (!modelSelection) modelSelection = firstReadyModel(providers);
      }
      return true;
    }
    if (frame.id === createKey) {
      createKey = null;
      if (frame.error) {
        error = rpc.interrupted(frame.error)
          ? "Connection lost while creating the bot. Check your bots before trying again."
          : rpc.reason(frame.error, "Unable to create bot.");
      } else if (frame.result?.bot) {
        const bot = frame.result.bot;
        close();
        onCreated?.(bot);
      }
      return true;
    }
    return false;
  }

  function disconnect() {
    providersKey = null;
    if (createKey) {
      createKey = null;
      error = "Connection lost while creating the bot. Check your bots before trying again.";
    }
    openMenu = null;
  }

  function submit(connected) {
    if (!connected || createKey) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      tab = "general";
      error = "Enter a name for this bot.";
      return;
    }
    if (!modelSelection?.instanceId || !modelSelection?.model) {
      tab = "general";
      error = "Choose a model for this bot.";
      return;
    }
    const canDaily = accessMode !== "approval-required";
    const trimmedTime = dailyMemoryTime.trim();
    if (dailyMemory && canDaily && trimmedTime && !TIME_RE.test(trimmedTime)) {
      tab = "memory";
      error = "Enter consolidation time as 24-hour HH:MM (for example, 03:00).";
      return;
    }
    error = null;
    openMenu = null;
    const trimmedInstructions = instructions.trim();
    const input = {
      name: trimmedName,
      avatar: { color },
      ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
      modelSelection,
      accessMode,
      ...(dailyMemory && canDaily
        ? {
            dailyMemory: true,
            ...(trimmedTime ? { dailyMemoryTime: trimmedTime } : {}),
          }
        : {}),
    };
    createKey = invoke("bots.create", input);
  }

  function renderGeneral(connected, presets) {
    const model = settingsModelPicker({
      key: "bot-create-model",
      providers,
      value: modelSelection,
      presets,
      open: openMenu === "model",
      error: providersError,
      disabled: !connected || !!createKey,
      onOpen: () => {
        openMenu = "model";
      },
      onDismiss: () => {
        if (openMenu === "model") openMenu = null;
      },
      refresh: () => {
        if (!providers || providersError) fetchProviders();
      },
      onChange: (next) => {
        modelSelection = next;
        error = null;
      },
    });
    const accessInfo = accessLevels[accessMode] ?? accessLevels["auto-accept-edits"];
    const accessOpen = openMenu === "access";
    const accessDisabled = !connected || !!createKey;
    return col({ key: "new-bot-body-general", w: "full", gap: 20, shrink: false }, [
      col({ w: "full", align: "center", gap: 12, shrink: false }, [
        avatar(name.trim() || "Bot", color, 64),
        row(
          { align: "center", gap: 6, shrink: false },
          BOT_COLORS.map((swatch) => {
            const chosen = color === swatch;
            return row(
              {
                key: "bot-create-color-" + swatch,
                role: "radio",
                label: "Avatar color " + swatch,
                selected: chosen,
                focusable: !createKey,
                disabled: !!createKey,
                onPress: createKey
                  ? undefined
                  : () => {
                      color = swatch;
                      colorPicked = true;
                    },
                w: 20,
                h: 20,
                radius: 10,
                center: true,
                border: chosen ? "border-focus" : undefined,
                borderWidth: chosen ? 1.5 : 0,
              },
              [box({ w: 12, h: 12, radius: 6, fill: "avatar-" + swatch })],
            );
          }),
        ),
        row(
          {
            w: 240,
            h: 32,
            px: 12,
            align: "center",
            radius: radius.lg,
            fill: "bg-base",
            shadow: "input",
            shrink: false,
          },
          [
            col({ grow: 1, minW: 0, clip: true }, [
              textField({
                id: "bot-create-name",
                name: "Bot name",
                placeholder: "Bot name",
                value: name,
                valueVersion: fieldVersion,
                maxLines: 1,
                autoFocus: true,
                keepText: true,
                transient: true,
                onChange: ({ text }) => {
                  name = text;
                  error = null;
                  if (!colorPicked) color = colorForName(text);
                },
                onSubmit: () => submit(connected),
              }),
            ]),
          ],
        ),
      ]),
      col({ w: "full", gap: 8, shrink: false }, [
        label("Model", "control", { weight: 500, color: "text-weak" }),
        box(
          {
            w: "full",
            radius: radius.panel,
            fill: "surface-1",
            shadow: "raised",
            shrink: false,
          },
          [
            col({ w: "full", radius: radius.panel, clip: true }, [
              row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label("Model", "card"),
                  label("What it thinks and replies with.", "meta", { color: "text-weaker" }),
                ]),
                model.trigger,
                model.overlay,
                model.options,
              ]),
              box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
              row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label("Permissions", "card"),
                  label("What it may do without asking.", "meta", { color: "text-weaker" }),
                ]),
                row(
                  {
                    key: "bot-create-access",
                    ...control,
                    role: "button",
                    label: "Permissions: " + accessInfo.title,
                    selected: accessOpen,
                    disabled: accessDisabled,
                    focusable: !accessDisabled,
                    hoverTransition: 0.1,
                    fill: accessOpen ? "surface-press" : "surface-hover",
                    hover: accessDisabled ? undefined : "surface-2",
                    press: "surface-press",
                    onPress: accessDisabled
                      ? undefined
                      : () => {
                          openMenu = accessOpen ? null : "access";
                        },
                  },
                  [
                    icon(
                      accessInfo.symbol,
                      accessDisabled
                        ? "icon-weaker"
                        : accessInfo.warning
                          ? "status-warning"
                          : "icon-base",
                      14,
                    ),
                    label(accessInfo.title, "control", {
                      color: accessDisabled
                        ? "text-weaker"
                        : accessInfo.warning
                          ? "status-warning"
                          : "text-strong",
                      shrink: false,
                    }),
                    icon("down", accessDisabled ? "icon-weaker" : "icon-base", 12),
                  ],
                ),
                accessOpen
                  ? anchored(
                      {
                        anchor: "bot-create-access",
                        side: "bottom",
                        align: "end",
                        gap: 4,
                        onDismiss: () => {
                          if (openMenu === "access") openMenu = null;
                        },
                        focusReturn: "bot-create-access",
                      },
                      [
                        menu(
                          { key: "bot-create-access-menu", width: 204, label: "Permissions" },
                          BOT_ACCESS_ORDER.map((id) => {
                            const entry = accessLevels[id];
                            return menuItem({
                              key: "bot-create-access-" + id,
                              title: entry.title,
                              symbol: entry.symbol,
                              warning: !!entry.warning,
                              marked: accessMode === id,
                              onPress: () => {
                                accessMode = id;
                                if (id === "approval-required") dailyMemory = false;
                                openMenu = null;
                                error = null;
                              },
                            });
                          }),
                        ),
                      ],
                    )
                  : null,
              ]),
            ]),
          ],
        ),
      ]),
    ]);
  }

  function renderInstructions() {
    return col({ key: "new-bot-body-instructions", w: "full", gap: 10, shrink: false }, [
      label("Standing instructions sent with every message to this bot.", "control", {
        color: "text-weak",
        wrap: true,
      }),
      row(
        {
          w: "full",
          minH: 220,
          px: 12,
          py: 10,
          radius: radius.lg,
          fill: "bg-base",
          shadow: "input",
          shrink: false,
        },
        [
          col({ grow: 1, minW: 0 }, [
            textField({
              id: "bot-create-instructions",
              name: "Instructions",
              placeholder:
                "Describe what this bot watches, how it should reply, and what to leave for you.",
              value: instructions,
              valueVersion: fieldVersion,
              maxLines: 12,
              keepText: true,
              transient: true,
              onChange: ({ text }) => {
                instructions = text;
                error = null;
              },
            }),
          ]),
        ],
      ),
    ]);
  }

  function renderMemory(connected) {
    const canDaily = accessMode !== "approval-required";
    const enabled = dailyMemory && canDaily;
    return col({ key: "new-bot-body-memory", w: "full", gap: 12, shrink: false }, [
      label(
        "Each bot keeps an editable folder of plain-text notes it can read and update as it works.",
        "control",
        { color: "text-weak", wrap: true },
      ),
      box(
        {
          w: "full",
          radius: radius.panel,
          fill: "surface-1",
          shadow: "raised",
          shrink: false,
        },
        [
          col({ w: "full", radius: radius.panel, clip: true }, [
            row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
              col({ grow: 1, minW: 0, gap: 2 }, [
                label("Daily memory", "card"),
                label(
                  canDaily
                    ? "Consolidate recent conversations into durable notes each day."
                    : "Requires Accept edits or higher permissions.",
                  "meta",
                  { color: canDaily ? "text-weaker" : "status-warning", wrap: true },
                ),
              ]),
              settingsSwitch({
                key: "bot-create-daily-memory",
                title: "Enable daily memory",
                checked: enabled,
                disabled: !connected || !!createKey || !canDaily,
                onPress: () => {
                  dailyMemory = !dailyMemory;
                  error = null;
                },
              }),
            ]),
            enabled ? box({ w: "full", h: 1, fill: "border-weak", shrink: false }) : null,
            enabled
              ? row(
                  {
                    key: "bot-create-memory-time-row",
                    w: "full",
                    px: 14,
                    py: 12,
                    gap: 12,
                    align: "center",
                    shrink: false,
                  },
                  [
                    col({ grow: 1, minW: 0, gap: 2 }, [
                      label("Consolidation time", "card"),
                      label("24-hour local time (HH:MM).", "meta", { color: "text-weaker" }),
                    ]),
                    row(
                      {
                        w: 96,
                        h: 32,
                        px: 10,
                        align: "center",
                        radius: radius.lg,
                        fill: "bg-base",
                        shadow: "input",
                        shrink: false,
                      },
                      [
                        col({ grow: 1, minW: 0, clip: true }, [
                          textField({
                            id: "bot-create-memory-time",
                            name: "Consolidation time",
                            placeholder: "03:00",
                            value: dailyMemoryTime,
                            valueVersion: fieldVersion,
                            mono: true,
                            maxLines: 1,
                            keepText: true,
                            transient: true,
                            onChange: ({ text }) => {
                              dailyMemoryTime = text;
                              error = null;
                            },
                          }),
                        ]),
                      ],
                    ),
                  ],
                )
              : null,
          ]),
        ],
      ),
    ]);
  }

  function render(chrome, connected, presets) {
    if (!open) return null;
    const width = Math.min(800, chrome.width - 32);
    const height = Math.min(540, chrome.height - 48);
    const compact = width < 640;
    const activeItem = NAV_ITEMS.find((item) => item.id === tab) ?? NAV_ITEMS[0];
    const canSubmit = connected && !createKey && !!name.trim() && !!modelSelection?.model;

    const rail = col(
      {
        key: "new-bot-nav",
        w: compact ? 52 : 204,
        h: "full",
        px: compact ? 8 : 12,
        pb: 16,
        shrink: false,
        fill: "bg-base",
      },
      [
        row({ w: "full", h: 56, px: 9, align: "center", shrink: false }, [
          compact ? icon("settings") : label("New bot", "control", { weight: 500 }),
        ]),
        col(
          { w: "full", gap: 2 },
          NAV_ITEMS.map((item) => {
            const active = item.id === tab;
            const navRow = row(
              {
                key: "new-bot-nav-" + item.id,
                role: "tab",
                label: item.title,
                selected: active,
                focusable: true,
                onPress: () => {
                  tab = item.id;
                  openMenu = null;
                },
                w: "full",
                h: 32,
                px: 9,
                gap: 10,
                align: "center",
                radius: radius.lg,
                hover: active ? undefined : "surface-hover",
              },
              [
                selection("new-bot-nav", active, radius.lg, false),
                icon(item.symbol, active ? "icon-strong" : "icon-base", 15),
                compact
                  ? null
                  : label(item.title, "control", {
                      weight: 500,
                      color: active ? "text-strong" : "text-weak",
                    }),
              ],
            );
            return active ? layer(-1, navRow) : navRow;
          }),
        ),
      ],
    );

    const body =
      tab === "instructions"
        ? renderInstructions()
        : tab === "memory"
          ? renderMemory(connected)
          : renderGeneral(connected, presets);

    return ui.modal({ focusReturn: "bot-new", onDismiss: close }, [
      box(
        {
          key: "modal-new-bot",
          role: "dialog",
          label: "New bot",
          w: width,
          h: height,
          fill: "surface-floating",
          radius: radius.panel,
          shadow: "overlay",
        },
        [
          row({ w: "full", h: "full", radius: radius.panel, clip: true }, [
            rail,
            col({ grow: 1, minW: 0, h: "full", px: 24 }, [
              row({ w: "full", h: 56, align: "center", gap: 8, shrink: false }, [
                label(activeItem.title, "card", { grow: 1, truncate: true }),
                iconButton({
                  key: "bot-create-close",
                  title: "Close",
                  symbol: "close",
                  size: 28,
                  iconSize: 14,
                  corner: radius.lg,
                  onPress: close,
                }),
              ]),
              error
                ? box({ key: "bot-create-error-wrap", w: "full", pb: 8, shrink: false }, [
                    feedback("bot-create-error", error, {
                      dismiss: () => {
                        error = null;
                      },
                    }),
                  ])
                : null,
              col(
                {
                  key: "new-bot-scroll",
                  grow: 1,
                  minH: 0,
                  mx: -24,
                  px: 24,
                  pt: 4,
                  pb: 24,
                  scrollY: true,
                  enter: "none",
                  exit: "none",
                },
                [body],
              ),
              row({ w: "full", h: 64, align: "center", justify: "end", gap: 4, shrink: false }, [
                button({
                  key: "bot-create-cancel",
                  title: "Cancel",
                  compact: true,
                  onPress: close,
                }),
                button({
                  key: "bot-create-submit",
                  title: "Create bot",
                  compact: true,
                  primary: true,
                  disabled: !canSubmit,
                  onPress: () => submit(connected),
                }),
              ]),
            ]),
          ]),
        ],
      ),
    ]);
  }

  return { show, close, isOpen: () => open, receive, disconnect, render };
};
