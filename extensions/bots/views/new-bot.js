const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");
const {
  accessLevels,
  avatar,
  box,
  button,
  card,
  col,
  dialog,
  divider,
  feedback,
  icon,
  input: textInput,
  label,
  layer,
  radius,
  row,
  select,
  selection,
  settingsSwitch,
  textarea,
  tooltip,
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

  function renderGeneral(connected, presets, hiddenModels, modelOrder) {
    const model = settingsModelPicker({
      key: "bot-create-model",
      providers,
      hiddenModels,
      modelOrder,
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
            const tip = swatch[0].toUpperCase() + swatch.slice(1);
            return tooltip({ text: tip }, [
              row(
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
              ),
            ]);
          }),
        ),
        textInput({
          id: "bot-create-name",
          name: "Bot name",
          placeholder: "Bot name",
          value: name,
          valueVersion: fieldVersion,
          autoFocus: true,
          keepText: true,
          transient: true,
          w: 240,
          onChange: ({ text }) => {
            name = text;
            error = null;
            if (!colorPicked) color = colorForName(text);
          },
          onSubmit: () => submit(connected),
        }),
      ]),
      col({ w: "full", gap: 8, shrink: false }, [
        label("Model", "control", { weight: 500, color: "text-weak" }),
        card({}, [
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
            divider(),
            row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
              col({ grow: 1, minW: 0, gap: 2 }, [
                label("Permissions", "card"),
                label("What it may do without asking.", "meta", { color: "text-weaker" }),
              ]),
              select({
                key: "bot-create-access",
                menuKey: "bot-create-access-menu",
                title: "Permissions",
                symbol: accessInfo.symbol,
                symbolColor: accessInfo.warning ? "status-warning" : "icon-base",
                valueText: accessInfo.title,
                valueColor: accessInfo.warning ? "status-warning" : "text-strong",
                open: accessOpen,
                disabled: accessDisabled,
                width: 204,
                value: accessMode,
                options: BOT_ACCESS_ORDER.map((id) => {
                  const entry = accessLevels[id];
                  return {
                    id,
                    key: "bot-create-access-" + id,
                    title: entry.title,
                    symbol: entry.symbol,
                    warning: !!entry.warning,
                  };
                }),
                onOpen: () => {
                  openMenu = "access";
                },
                onDismiss: () => {
                  if (openMenu === "access") openMenu = null;
                },
                onSelect: (id) => {
                  accessMode = id;
                  if (id === "approval-required") dailyMemory = false;
                  openMenu = null;
                  error = null;
                },
              }),
            ]),
          ]),
        ]),
      ]),
    ]);
  }

  function renderInstructions() {
    return col({ key: "new-bot-body-instructions", w: "full", gap: 10, shrink: false }, [
      label("Standing instructions sent with every message to this bot.", "control", {
        color: "text-weak",
        wrap: true,
      }),
      textarea({
        id: "bot-create-instructions",
        name: "Instructions",
        placeholder:
          "Describe what this bot watches, how it should reply, and what to leave for you.",
        value: instructions,
        valueVersion: fieldVersion,
        minH: 220,
        maxLines: 12,
        keepText: true,
        transient: true,
        onChange: ({ text }) => {
          instructions = text;
          error = null;
        },
      }),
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
      card({}, [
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
          enabled ? divider() : null,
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
                  textInput({
                    id: "bot-create-memory-time",
                    name: "Consolidation time",
                    placeholder: "03:00",
                    value: dailyMemoryTime,
                    valueVersion: fieldVersion,
                    mono: true,
                    keepText: true,
                    transient: true,
                    w: 96,
                    onChange: ({ text }) => {
                      dailyMemoryTime = text;
                      error = null;
                    },
                  }),
                ],
              )
            : null,
        ]),
      ]),
    ]);
  }

  function render(chrome, connected, presets, hiddenModels, modelOrder) {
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
          compact
            ? tooltip({ text: "New bot", side: "right" }, [icon("settings")])
            : label("New bot", "control", { weight: 500 }),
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
            const wrapped = compact
              ? tooltip({ text: item.title, side: "right" }, [navRow])
              : navRow;
            return active ? layer(-1, wrapped) : wrapped;
          }),
        ),
      ],
    );

    const body =
      tab === "instructions"
        ? renderInstructions()
        : tab === "memory"
          ? renderMemory(connected)
          : renderGeneral(connected, presets, hiddenModels, modelOrder);

    return dialog(
      {
        key: "modal-new-bot",
        label: "New bot",
        title: activeItem.title,
        width,
        height,
        focusReturn: "bot-new",
        onDismiss: close,
        closeKey: "bot-create-close",
        rail,
        railDivider: false,
        flush: true,
        footer: [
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
        ],
      },
      [
        error
          ? box({ key: "bot-create-error-wrap", w: "full", px: 24, pb: 8, shrink: false }, [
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
            px: 24,
            pt: 4,
            pb: 24,
            scrollY: true,
            enter: "none",
            exit: "none",
          },
          [body],
        ),
      ],
    );
  }

  return { show, close, isOpen: () => open, receive, disconnect, render };
};
