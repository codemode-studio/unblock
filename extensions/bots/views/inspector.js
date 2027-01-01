const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");
const { triggerSymbol, waitingTitle } = require("./automation-triggers");
const { isRunning } = require("./automation-runs");
const {
  accessLevels,
  anchored,
  botPortrait,
  box,
  button,
  col,
  confirmDialog,
  dialog,
  dialogActions,
  divider,
  feedback,
  icon,
  iconButton,
  input,
  label,
  menu,
  menuItem,
  radius,
  row,
  settingsSwitch,
  shortcuts,
  textarea,
} = require("./view");

const { picker } = require("./avatar-picker");
const { threadPlaces } = require("./bot-homes");

const ACCESS_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"];

module.exports = function createBotInspector({
  onBotUpdated,
  onIdentitySaved,
  onRefreshBot,
  onAddRoutine,
  onEditRoutine,
  onOpenMemory,
  onMove,
}) {
  let active = null;
  let home = null;

  let identityOpen = false;
  let identityName = "";
  let identityAvatar;
  let identityVersion = 0;
  let identityKey = null;

  let instructionsDraft = "";
  let instructionsBase = "";
  let instructionsVersion = 0;
  let instructionsKey = null;

  /** Which setting of the Computer card is being picked. */
  let openMenu = null;
  let permissionsKey = null;
  let threadsKey = null;

  let modelOpen = false;
  /** The model picked for the bot until it is saved: a newer pick waits for the one on its way. */
  let model = null;

  let routineMenuId = null;
  let routineActionKey = null;
  let confirmDeleteRoutine = null;

  let error = null;

  function syncBot(bot, at) {
    const isAnother = bot.id !== active?.id;
    active = bot;
    home = at;
    if (isAnother) {
      fold();
      identityKey = null;
      instructionsBase = bot.instructions ?? "";
      instructionsDraft = instructionsBase;
      instructionsVersion++;
      instructionsKey = null;
      permissionsKey = null;
      threadsKey = null;
      model = null;
      error = null;
    } else if (!instructionsKey && (bot.instructions ?? "") !== instructionsBase) {
      const wasClean = instructionsDraft === instructionsBase;
      instructionsBase = bot.instructions ?? "";
      if (wasClean) {
        instructionsDraft = instructionsBase;
        instructionsVersion++;
      }
    }
  }

  /** Keeps what is being written for the bot `from`, which the window now calls `to`. */
  function moved(from, to) {
    if (active?.id !== from) return;
    active = { ...active, id: to };
    disconnect();
  }

  function saveModel() {
    model.sent = model.chosen;
    model.key = update({ modelSelection: model.sent });
  }

  const update = (change) => home.invoke("bots.update", { bot: active.botId, ...change });

  /** Closes the menus and dialogs opened from the panel. */
  function fold() {
    identityOpen = false;
    openMenu = null;
    modelOpen = false;
    routineMenuId = null;
    confirmDeleteRoutine = null;
  }

  function clear() {
    fold();
    active = null;
    error = null;
  }

  const problem = (key) =>
    feedback(key, error, {
      dismiss: () => {
        error = null;
      },
    });

  /** What the page of `bot` shows in place of a panel that is hidden: a change that failed. */
  function hidden(bot, at) {
    syncBot(bot, at);
    fold();
    return problem("bot-hidden-panel-error");
  }

  function handle(key, frame) {
    if (key === identityKey) {
      identityKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update bot.");
      } else {
        identityOpen = false;
        error = null;
        if (frame.result?.bot) onIdentitySaved(home, frame.result.bot);
      }
      return true;
    }
    if (key === instructionsKey) {
      instructionsKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not save instructions.");
      } else if (frame.result?.bot) {
        instructionsBase = frame.result.bot.instructions ?? "";
        instructionsDraft = instructionsBase;
        instructionsVersion++;
        error = null;
        onBotUpdated(home, frame.result.bot);
      }
      return true;
    }
    if (key === permissionsKey) {
      permissionsKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update permissions.");
      } else {
        openMenu = null;
        error = null;
        if (frame.result?.bot) onBotUpdated(home, frame.result.bot);
      }
      return true;
    }
    if (key === threadsKey) {
      threadsKey = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t change where its threads run.");
      else onBotUpdated(home, frame.result.bot);
      return true;
    }
    if (model && key === model.key) {
      const { chosen, sent } = model;
      if (frame.error) {
        model = null;
        error = rpc.reason(frame.error, "Could not change the model.");
      } else {
        error = null;
        if (frame.result?.bot) onBotUpdated(home, frame.result.bot);
        if (chosen === sent) model = null;
        else saveModel();
      }
      return true;
    }
    if (key === routineActionKey) {
      routineActionKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update routine.");
      } else {
        confirmDeleteRoutine = null;
        if (frame.result?.removed) onRefreshBot?.(active?.id);
      }
      return true;
    }
    return false;
  }

  function render({ bot, at, machines, detail, models, connected: isOnline, chrome, state }) {
    syncBot(bot, at);
    const machine = home.machine();
    const connected = isOnline && !bot.isAway && !bot.isCard && !bot.moving;
    const botRoutines = home.routines.of(bot);
    const instructionsDirty = instructionsDraft !== instructionsBase;
    const accessInfo = accessLevels[bot.accessMode] ?? {
      title: bot.accessMode,
      symbol: "access",
    };
    const notesCount = detail?.notes?.length ?? 0;

    function saveIdentity() {
      const name = identityName.trim();
      if (!name || !connected || identityKey) return;
      error = null;
      identityKey = update({ name, avatar: identityAvatar });
    }
    const identity = row(
      {
        key: "bot-inspector-identity",
        role: "button",
        label: "Edit " + bot.name,
        focusable: connected,
        w: "full",
        justify: "center",
        py: 8,
        radius: radius.lg,
        hover: connected ? "surface-hover" : undefined,
        onPress: () => {
          if (!connected) return;
          error = null;
          identityName = bot.name;
          identityAvatar = {
            color: "blue",
            ...bot.avatar,
            face: bot.avatar?.face ?? { style: "dither", character: "rover" },
          };
          identityVersion++;
          identityOpen = !identityOpen;
          openMenu = null;
          routineMenuId = null;
        },
      },
      [
        col({ w: "full", align: "center", gap: 10 }, [
          box({ opacity: bot.isAway ? 0.5 : 1 }, [
            botPortrait(bot.name, bot.avatar, 60, { state }),
          ]),
          label(bot.name, "title", {
            color: "text-strong",
            weight: 600,
            wrap: true,
            textAlign: "center",
            maxLines: 3,
          }),
        ]),
      ],
    );

    const instructionsSection = col({ key: "bot-instructions", w: "full", gap: 8, shrink: false }, [
      label("Instructions", "meta", { color: "text-weaker", weight: 500 }),
      textarea({
        id: "bot-inspector-instructions",
        value: instructionsDraft,
        valueVersion: instructionsVersion,
        transient: true,
        placeholder: "Add standing instructions for this bot.",
        minH: 96,
        maxLines: 8,
        highlighted: instructionsDirty,
        onChange: ({ text }) => {
          instructionsDraft = text;
        },
      }),
      instructionsDirty
        ? dialogActions([
            button({
              key: "bot-instructions-cancel",
              title: "Cancel",
              compact: true,
              disabled: !!instructionsKey,
              onPress: () => {
                instructionsDraft = instructionsBase;
                instructionsVersion++;
              },
            }),
            button({
              key: "bot-instructions-save",
              title: "Save",
              primary: true,
              compact: true,
              disabled: !connected || !!instructionsKey,
              onPress: () => {
                if (!connected || instructionsKey) return;
                error = null;
                instructionsKey = update({ instructions: instructionsDraft });
              },
            }),
          ])
        : null,
    ]);

    const routineRows = [];
    botRoutines.forEach((item, idx) => {
      if (idx > 0) routineRows.push(divider());
      const lastFailed = item.lastRun?.status === "failed";
      const needsYou = item.lastRun?.status === "waiting";
      const subtitle = lastFailed
        ? item.lastRun.error || "Last run failed"
        : needsYou
          ? "Needs you"
          : isRunning(item)
            ? "Running"
            : bot.isAway && item.enabled
              ? "Waits for " + machine.name
              : (waitingTitle(item) ?? home.routines.summarize(item));
      routineRows.push(
        row(
          {
            key: "bot-routine-" + item.id,
            role: "button",
            label: item.name,
            focusable: connected,
            w: "full",
            px: 12,
            pt: 11,
            pb: 9,
            gap: 8,
            align: "center",
            hover: "surface-hover",
            onPress: () => {
              if (!connected) return;
              routineMenuId = null;
              onEditRoutine?.(bot, item, lastFailed ? "runs" : "settings");
            },
          },
          [
            icon(
              triggerSymbol(item.triggers[0], home.routines.kinds.of(item.triggers[0]?.kind)),
              lastFailed ? "status-danger" : item.enabled === false ? "icon-weaker" : "icon-base",
              14,
            ),
            col({ grow: 1, minW: 0, gap: 2 }, [
              label(item.name, "control", {
                color: item.enabled === false ? "text-weak" : "text-strong",
                truncate: true,
              }),
              label(subtitle, "meta", {
                color: lastFailed ? "status-danger" : needsYou ? "status-warning" : "text-weaker",
                truncate: true,
              }),
            ]),
            settingsSwitch({
              key: "bot-routine-toggle-" + item.id,
              title: "Toggle " + item.name,
              compact: true,
              checked: item.enabled !== false,
              disabled: !connected || !!routineActionKey,
              onPress: () => {
                if (!connected || routineActionKey) return;
                error = null;
                routineActionKey = home.invoke("automations.setEnabled", {
                  automationId: item.id,
                  enabled: item.enabled === false,
                });
              },
            }),
            iconButton({
              key: "bot-routine-menu-" + item.id,
              title: "Routine options",
              symbol: "more",
              size: 22,
              onPress: () => {
                routineMenuId = routineMenuId === item.id ? null : item.id;
                identityOpen = false;
                openMenu = null;
              },
            }),
          ],
        ),
      );
    });

    const routinesSection = col({ key: "bot-routines", w: "full", gap: 8, shrink: false }, [
      row({ w: "full", align: "center" }, [
        label("Routines", "meta", { grow: 1, color: "text-weaker", weight: 500 }),
        iconButton({
          key: "bot-routine-add",
          title: "Add routine",
          symbol: "plus",
          size: 22,
          disabled: !connected,
          onPress: () => {
            identityOpen = false;
            openMenu = null;
            routineMenuId = null;
            onAddRoutine?.(bot);
          },
        }),
      ]),
      botRoutines.length
        ? box(
            {
              w: "full",
              radius: radius.panel,
              fill: "surface-1",
              shadow: "raised",
              shrink: false,
            },
            [col({ w: "full", radius: radius.panel, clip: true }, routineRows)],
          )
        : row(
            {
              w: "full",
              px: 12,
              py: 10,
              radius: radius.panel,
              fill: "surface-1",
              shadow: "raised",
            },
            [label("No routines yet", "meta", { color: "text-weaker" })],
          ),
    ]);

    const modelPicker = settingsModelPicker({
      ...models,
      key: "bot-inspector-model",
      unattended: true,
      labelPrefix: "Model: ",
      value: model?.chosen ?? bot.modelSelection,
      open: modelOpen,
      disabled: !connected,
      onOpen: () => {
        modelOpen = true;
        identityOpen = false;
        openMenu = null;
        routineMenuId = null;
      },
      onDismiss: () => {
        modelOpen = false;
      },
      onChange: (chosen) => {
        if (!connected) return;
        error = null;
        model = { ...model, chosen };
        if (!model.key) saveModel();
      },
    });
    const { shown: picked } = modelPicker;

    /** One of the settings in a card: what it is, and its value, which opens a menu once pressed. */
    const setting = ({ key, symbol, title, value, warning, lead, disabled, onPress }) =>
      row(
        {
          key,
          role: onPress ? "button" : undefined,
          label: title + ": " + value,
          ...(onPress && { focusable: !disabled, disabled, hover: "surface-hover", onPress }),
          w: "full",
          px: 12,
          py: 9,
          gap: 8,
          align: "center",
        },
        [
          icon(symbol, warning ? "status-warning" : "icon-base", 16),
          label(title, "control", { grow: 1, color: "text-weak" }),
          lead ?? null,
          label(value, "meta", {
            color: warning ? "status-warning" : "text-strong",
            weight: 500,
            truncate: true,
          }),
          onPress ? icon("down", "icon-weak", 12) : null,
        ],
      );
    const toggle = (name) => () => {
      const isOpen = openMenu === name;
      fold();
      openMenu = isOpen ? null : name;
    };

    const machineName = machine?.name ?? "This machine";
    const canMove = machines.length > 1;
    const livesOn = setting({
      key: "bot-inspector-home",
      symbol: home.icon(),
      title: "Lives on",
      value: machineName,
      lead: bot.isAway
        ? label("Away", "meta", { shrink: false })
        : isOnline && machine
          ? box({ w: 6, h: 6, radius: 3, fill: "status-success", shrink: false })
          : null,
      disabled: !connected,
      onPress: canMove && !bot.isCard ? toggle("home") : undefined,
    });
    const places = threadPlaces({ title: machineName, symbol: home.icon() });
    const place = places.find(({ value }) => value === (bot.threadsOn ?? "home"));

    const computer = (rows) =>
      col({ key: "bot-computer", w: "full", gap: 8, shrink: false }, [
        label("Computer", "meta", { color: "text-weaker", weight: 500 }),
        box(
          { w: "full", radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false },
          [col({ w: "full", radius: radius.panel, clip: true }, rows)],
        ),
      ]);
    const panel = (children) =>
      col(
        {
          key: "bot-inspector",
          w: "full",
          h: "full",
          px: 18,
          pt: 20,
          pb: 18,
          gap: 18,
          scrollY: true,
        },
        [row({ key: "bot-who", w: "full", px: 32, shrink: false }, [identity]), ...children],
      );
    if (bot.isCard) return panel([computer([livesOn])]);

    const computerSection = computer([
      livesOn,
      ...(canMove
        ? [
            divider(),
            setting({
              key: "bot-inspector-threads",
              symbol: "to-thread",
              title: "Threads run on",
              value: place.title,
              disabled: !connected || !!threadsKey,
              onPress: toggle("threads"),
            }),
          ]
        : []),
      divider(),
      shortcuts(
        {
          key: "bot-model",
          commands: connected ? ["modelPicker.toggle"] : [],
          onPress: picked.onPress,
        },
        [
          setting({
            key: "bot-inspector-model",
            symbol: "agent",
            title: "Model",
            value: picked.detail ? picked.name + " " + picked.detail : picked.name,
            disabled: !connected,
            onPress: picked.onPress,
          }),
        ],
      ),
      picked.notice ? col({ w: "full", px: 12, pb: 9 }, [picked.notice]) : null,
      divider(),
      setting({
        key: "bot-inspector-permissions",
        symbol: accessInfo.symbol,
        title: "Permissions",
        value: accessInfo.title,
        warning: accessInfo.warning,
        disabled: !connected || !!permissionsKey,
        onPress: toggle("permissions"),
      }),
    ]);

    const menus = {
      home: () => ({
        width: 220,
        label: "Lives on",
        items: machines.map((to) =>
          menuItem({
            key: "bot-home-" + to.key,
            symbol: to.symbol,
            title: to.title,
            detail: to.detail,
            disabled: to.disabled,
            marked: to.home === home,
            onPress: () => {
              openMenu = null;
              if (to.home !== home) onMove(bot, to);
            },
          }),
        ),
      }),
      threads: () => ({
        width: 264,
        label: "Threads run on",
        items: places.map(({ value, ...shown }) =>
          menuItem({
            ...shown,
            key: "bot-threads-" + value,
            marked: value === place.value,
            onPress: () => {
              openMenu = null;
              if (value === place.value) return;
              error = null;
              threadsKey = update({ threadsOn: value });
            },
          }),
        ),
      }),
      permissions: () => ({
        width: 240,
        label: "Permissions",
        items: ACCESS_ORDER.map((mode) => {
          const info = accessLevels[mode];
          return menuItem({
            key: "bot-perm-" + mode,
            symbol: info.symbol,
            title: info.title,
            warning: !!info.warning,
            marked: bot.accessMode === mode,
            onPress: () => {
              openMenu = null;
              if (permissionsKey || bot.accessMode === mode) return;
              error = null;
              permissionsKey = update({ accessMode: mode });
            },
          });
        }),
      }),
    };

    function settingMenu() {
      const { width, label: title, items } = menus[openMenu]();
      const key = "bot-inspector-" + openMenu;
      return anchored(
        {
          anchor: key,
          side: "bottom",
          align: "end",
          gap: 6,
          onDismiss: () => {
            openMenu = null;
          },
        },
        [menu({ key: "bot-" + openMenu + "-menu", width, label: title }, items)],
      );
    }

    const memorySection = row(
      {
        key: "bot-memory",
        role: "button",
        label: "Memory",
        focusable: connected,
        w: "full",
        h: 40,
        px: 12,
        gap: 8,
        align: "center",
        radius: radius.panel,
        fill: "surface-1",
        hover: connected ? "surface-2" : undefined,
        shadow: "raised",
        shrink: false,
        onPress: () => {
          if (!connected) return;
          identityOpen = false;
          openMenu = null;
          routineMenuId = null;
          onOpenMemory?.(bot);
        },
      },
      [
        icon("book", "icon-base", 16),
        label("Memory", "control", { grow: 1, color: "text-strong" }),
        label(notesCount + (notesCount === 1 ? " note" : " notes"), "meta", {
          color: "text-weaker",
        }),
        icon("right", "icon-weak", 10),
      ],
    );

    const activeRoutineItem = routineMenuId
      ? botRoutines.find((r) => r.id === routineMenuId)
      : null;

    const overlay = identityOpen
      ? dialog(
          {
            key: "bot-identity-dialog",
            focusReturn: "bot-inspector-identity",
            width: Math.min(400, chrome.width - 40),
            title: "Edit bot",
            pending: !!identityKey,
            onDismiss: () => {
              identityOpen = false;
              error = null;
            },
            cancelKey: "bot-identity-cancel",
            submit: {
              key: "bot-identity-save",
              title: "Save",
              disabled: !connected || !identityName.trim(),
              onPress: saveIdentity,
            },
          },
          [
            picker("bot-identity", identityAvatar, !!identityKey, (next) => {
              identityAvatar = next;
            }),
            input({
              id: "bot-identity-name-" + identityVersion,
              initial: identityName,
              transient: true,
              autoFocus: true,
              placeholder: "Bot name",
              onChange: ({ text }) => {
                identityName = text;
              },
              onSubmit: saveIdentity,
              error,
            }),
          ],
        )
      : openMenu && connected
        ? settingMenu()
        : activeRoutineItem
          ? anchored(
              {
                anchor: "bot-routine-menu-" + activeRoutineItem.id,
                side: "bottom",
                align: "end",
                gap: 6,
                onDismiss: () => {
                  routineMenuId = null;
                },
              },
              [
                menu({ key: "bot-routine-actions", width: 160, label: "Routine options" }, [
                  menuItem({
                    key: "bot-routine-edit",
                    symbol: "settings",
                    title: "Edit",
                    onPress: () => {
                      const target = activeRoutineItem;
                      routineMenuId = null;
                      onEditRoutine?.(bot, target, "settings");
                    },
                  }),
                  menuItem({
                    key: "bot-routine-run",
                    symbol: "play",
                    title: "Run now",
                    disabled: !connected || !!routineActionKey,
                    onPress: () => {
                      const id = activeRoutineItem.id;
                      routineMenuId = null;
                      error = null;
                      routineActionKey = home.invoke("automations.run", { automationId: id });
                    },
                  }),
                  menuItem({
                    key: "bot-routine-delete",
                    symbol: "delete",
                    title: "Delete",
                    danger: true,
                    disabled: !connected || !!routineActionKey,
                    onPress: () => {
                      confirmDeleteRoutine = activeRoutineItem;
                      routineMenuId = null;
                      error = null;
                    },
                  }),
                ]),
              ],
            )
          : null;

    return panel([
      identityOpen || confirmDeleteRoutine ? null : problem("bot-inspector-error"),
      instructionsSection,
      routinesSection,
      computerSection,
      memorySection,
      overlay,
      modelPicker.overlay,
      modelPicker.options ?? null,
      confirmDeleteRoutine
        ? confirmDialog({
            key: "bot-inspector-routine-delete-dialog",
            title: "Delete “" + (confirmDeleteRoutine.name || "routine") + "”?",
            message: error ?? "This also deletes its run history.",
            cancelKey: "bot-inspector-routine-delete-cancel",
            confirmKey: "bot-inspector-routine-delete-confirm",
            confirmTitle: "Delete",
            confirmSymbol: "delete",
            disabled: !!routineActionKey,
            confirmDisabled: !connected,
            onCancel: () => {
              confirmDeleteRoutine = null;
              error = null;
            },
            onConfirm: () => {
              const id = confirmDeleteRoutine.id;
              error = null;
              routineActionKey = home.invoke("bots.removeRoutine", {
                bot: bot.botId,
                automationId: id,
              });
            },
          })
        : null,
    ]);
  }

  function disconnect() {
    identityKey = null;
    instructionsKey = null;
    permissionsKey = null;
    threadsKey = null;
    model = null;
    routineActionKey = null;
  }

  return {
    clear,
    receive: (frame) => handle(frame?.id, frame),
    moved,
    disconnect,
    render,
    hidden,
  };
};
