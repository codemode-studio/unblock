const rpc = require("./rpc");
const { settingsModelPicker, worksUnattended } = require("./pickers");
const {
  accessLevels,
  box,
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

const { colorForName, picker } = require("./avatar-picker");
const { threadPlaces } = require("./bot-homes");

const BOT_ACCESS_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"];

const NAV_ITEMS = [
  { id: "general", title: "General", symbol: "settings" },
  { id: "instructions", title: "Instructions", symbol: "details" },
  { id: "memory", title: "Memory", symbol: "book" },
];

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const isReady = ({ available, installed, auth }) =>
  available !== false && installed !== false && auth?.status !== "unauthenticated";
const suits = (provider) => isReady(provider) && worksUnattended(provider);
const allows = (providers, { instanceId }) =>
  worksUnattended(providers?.find(({ id }) => id === instanceId));

function firstReadyModel(providers) {
  const ready = providers?.find((each) => suits(each) && each.models?.[0]?.slug);
  return ready ? { instanceId: ready.id, model: ready.models[0].slug } : null;
}

const offers = (providers, { instanceId, model }) =>
  providers?.some(
    (each) =>
      each.id === instanceId && suits(each) && each.models?.some(({ slug }) => slug === model),
  );

module.exports = function createNewBotModal({ homes, modelsAt, onCreated }) {
  let open = false;
  let tab = "general";
  let name = "";
  let avatar;
  let colorPicked = false;
  let instructions = "";
  let picked = null;
  let link;
  let threadsOn;
  let accessMode = "auto-accept-edits";
  let dailyMemory = false;
  let dailyMemoryTime = "03:00";
  let openMenu = null;
  let createKey = null;
  let error = null;
  let fieldVersion = 0;

  /** The machine the bot is to live on: this one again once the one chosen isn't linked anymore. */
  const home = () => homes.at(link) ?? homes.here;

  /** The model picked, or else one that machine has. */
  function modelSelection() {
    const { providers } = modelsAt(home());
    const fits = home().link ? offers : allows;
    if (picked && fits(providers, picked)) return picked;
    return firstReadyModel(providers);
  }

  function readModels() {
    const { providers, error: problem, refresh } = modelsAt(home());
    if (!providers?.length || problem) refresh();
  }

  function show(initialModel, style) {
    open = true;
    tab = "general";
    name = "";
    avatar = { color: "blue", face: { style, character: "rover" } };
    colorPicked = false;
    instructions = "";
    picked = initialModel;
    link = undefined;
    threadsOn = "auto";
    accessMode = "auto-accept-edits";
    dailyMemory = false;
    dailyMemoryTime = "03:00";
    openMenu = null;
    error = null;
    createKey = null;
    fieldVersion++;
    readModels();
  }

  function close() {
    if (createKey) return;
    open = false;
    openMenu = null;
    error = null;
  }

  function receive(frame) {
    if (!frame.id) return false;
    if (frame.id === createKey) {
      createKey = null;
      if (frame.error) {
        error = rpc.interrupted(frame.error)
          ? "Connection lost while creating the bot. Check your bots before trying again."
          : rpc.reason(frame.error, "Unable to create bot.");
      } else if (frame.result?.bot) {
        const bot = frame.result.bot;
        close();
        onCreated(home(), bot);
      }
      return true;
    }
    return false;
  }

  function disconnect() {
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
    const model = modelSelection();
    if (!model) {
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
      avatar,
      ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
      modelSelection: model,
      accessMode,
      threadsOn,
      ...(dailyMemory && canDaily
        ? {
            dailyMemory: true,
            ...(trimmedTime ? { dailyMemoryTime: trimmedTime } : {}),
          }
        : {}),
    };
    createKey = home().invoke("bots.create", input);
  }

  function renderGeneral(connected, presets, hiddenModels, modelOrder) {
    const { providers, error: modelsError } = modelsAt(home());
    const model = settingsModelPicker({
      key: "bot-create-model",
      unattended: true,
      providers,
      hiddenModels,
      modelOrder,
      value: modelSelection(),
      presets,
      open: openMenu === "model",
      error: modelsError,
      disabled: !connected || !!createKey,
      onOpen: () => {
        openMenu = "model";
      },
      onDismiss: () => {
        if (openMenu === "model") openMenu = null;
      },
      refresh: readModels,
      onChange: (next) => {
        picked = next;
        error = null;
      },
    });
    const accessInfo = accessLevels[accessMode] ?? accessLevels["auto-accept-edits"];
    const accessOpen = openMenu === "access";
    const accessDisabled = !connected || !!createKey;
    return col({ key: "new-bot-body-general", w: "full", gap: 14, shrink: false }, [
      col({ w: "full", align: "center", gap: 10, shrink: false }, [
        picker("bot-create", avatar, !!createKey, (next, field) => {
          if (field === "color") colorPicked = true;
          avatar = next;
        }),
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
            if (!colorPicked) avatar = { ...avatar, color: colorForName(text) };
          },
          onSubmit: () => submit(connected),
        }),
      ]),
      card({}, [
        col({ w: "full", radius: radius.panel, clip: true }, [
          row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
            col({ grow: 1, minW: 0, gap: 2 }, [label("Model", "card"), model.shown.notice]),
            model.trigger,
            model.overlay,
            model.options,
          ]),
          divider(),
          row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
            col({ grow: 1, minW: 0, gap: 2 }, [label("Permissions", "card")]),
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
          ...livesOn(connected),
        ]),
      ]),
    ]);
  }

  function livesOn(connected) {
    const machines = homes.machines();
    if (machines.length === 1) return [];
    const { title, symbol } = machines.find((each) => each.home === home());
    return [
      divider(),
      row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
        col({ grow: 1, minW: 0, gap: 2 }, [label("Lives on", "card")]),
        select({
          key: "bot-create-home",
          title: "Lives on",
          symbol: home().icon(),
          open: openMenu === "home",
          disabled: !connected || !!createKey,
          width: 204,
          value: home().link,
          options: machines.map((each) => ({
            ...each,
            value: each.home.link,
            key: "bot-create-home-" + each.key,
          })),
          onOpen: () => {
            openMenu = "home";
          },
          onDismiss: () => {
            if (openMenu === "home") openMenu = null;
          },
          onSelect: (next) => {
            link = next;
            error = null;
            readModels();
          },
        }),
      ]),
      divider(),
      row({ w: "full", px: 14, py: 12, gap: 12, align: "center", shrink: false }, [
        col({ grow: 1, minW: 0, gap: 2 }, [label("Threads run on", "card")]),
        select({
          key: "bot-create-threads",
          title: "Threads run on",
          symbol: threadsOn === "auto" ? "machines" : symbol,
          open: openMenu === "threads",
          disabled: !connected || !!createKey,
          width: 240,
          value: threadsOn,
          options: threadPlaces({ title, symbol }).map((each) => ({
            ...each,
            key: "bot-create-threads-" + each.value,
          })),
          onOpen: () => {
            openMenu = "threads";
          },
          onDismiss: () => {
            if (openMenu === "threads") openMenu = null;
          },
          onSelect: (next) => {
            threadsOn = next;
          },
        }),
      ]),
    ];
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
    const height = Math.min(625, chrome.height - 48);
    const compact = width < 640;
    const canSubmit =
      connected && !home().away && !createKey && !!name.trim() && !!modelSelection();

    const rail = col(
      {
        key: "new-bot-nav",
        w: compact ? 52 : 204,
        h: "full",
        px: compact ? 8 : 12,
        py: 16,
        shrink: false,
        fill: "bg-base",
      },
      [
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
                icon(item.symbol, active ? "icon-strong" : "icon-base", 16),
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
        title: "New bot",
        headerDivider: true,
        width,
        height,
        focusReturn: "bot-new",
        onDismiss: close,
        closeKey: "bot-create-close",
        rail,
        railDivider: false,
        flush: true,
        pending: !!createKey,
        cancelKey: "bot-create-cancel",
        submit: {
          key: "bot-create-submit",
          title: "Create bot",
          disabled: !canSubmit,
          onPress: () => submit(connected),
        },
      },
      [
        error
          ? box({ key: "bot-create-error-wrap", w: "full", px: 20, pt: 16, shrink: false }, [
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
            px: 20,
            pt: 16,
            pb: 20,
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
