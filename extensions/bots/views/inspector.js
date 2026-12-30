const rpc = require("./rpc");
const { settingsModelPicker } = require("./pickers");
const {
  createTriggerKinds,
  projectNames,
  startsWhen,
  triggerSymbol,
  waitingTitle,
} = require("./automation-triggers");
const { isRunning, schedulesHere } = require("./automation-runs");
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
  dragHandle,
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

const WIDTH = { initial: 320, min: 280, max: 560 };
const MIN_CHAT_WIDTH = 400;
const GUTTER = 8;

const ACCESS_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"];

function machineDisplay(bot, machine) {
  if (
    machine?.name &&
    (!bot?.machine || bot.machine === "local" || machine.machine === bot.machine)
  ) {
    return machine.name;
  }
  if (!bot?.machine || bot.machine === "local") return "This machine";
  if (bot.machine.startsWith("ed25519:")) return "Linked machine";
  return bot.machine;
}

module.exports = function createBotInspector({
  invoke,
  subscribe,
  unsubscribe,
  ctx,
  onBotUpdated,
  onIdentitySaved,
  onRefreshBot,
  onRoutineChanged,
  onAddRoutine,
  onEditRoutine,
  onOpenMemory,
}) {
  let activeBotId = null;

  let identityOpen = false;
  let identityName = "";
  let identityAvatar;
  let identityVersion = 0;
  let identityKey = null;

  let instructionsDraft = "";
  let instructionsBase = "";
  let instructionsVersion = 0;
  let instructionsKey = null;

  let permissionsOpen = false;
  let permissionsKey = null;

  let modelOpen = false;
  /** The model picked for the bot until it is saved: a newer pick waits for the one on its way. */
  let model = null;

  let routines = new Map();
  let routinesStream = null;
  const kinds = createTriggerKinds(invoke);
  const nameProject = projectNames(ctx);
  let routineMenuId = null;
  let routineActionKey = null;
  let confirmDeleteRoutine = null;

  let error = null;

  let preferredWidth = WIDTH.initial;
  let dragStart;

  function syncBot(bot) {
    if (!bot) {
      activeBotId = null;
      return;
    }
    if (bot.id !== activeBotId) {
      activeBotId = bot.id;
      identityOpen = false;
      identityKey = null;
      instructionsBase = bot.instructions ?? "";
      instructionsDraft = instructionsBase;
      instructionsVersion++;
      instructionsKey = null;
      permissionsOpen = false;
      permissionsKey = null;
      modelOpen = false;
      model = null;
      routineMenuId = null;
      confirmDeleteRoutine = null;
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

  function saveModel() {
    model.sent = model.chosen;
    model.key = invoke("bots.update", { bot: activeBotId, modelSelection: model.sent });
  }

  const summarize = (automation) => startsWhen(automation, kinds, { name: nameProject });

  function followRoutines() {
    if (routinesStream) return;
    routinesStream = subscribe("automations.all", {});
    kinds.load();
  }

  function hide() {
    if (routinesStream) unsubscribe(routinesStream);
    routinesStream = null;
  }

  function routineChange(item) {
    if (item._tag === "Snapshot") {
      routines = new Map(item.documents.map((each) => [each.id, each]));
      for (const each of item.documents) onRoutineChanged(each);
    } else if (item._tag === "Put") {
      routines.set(item.document.id, item.document);
      onRoutineChanged(item.document);
    } else if (item._tag === "Deleted") routines.delete(item.key);
  }

  function clear() {
    activeBotId = null;
    identityOpen = false;
    permissionsOpen = false;
    modelOpen = false;
    routineMenuId = null;
    confirmDeleteRoutine = null;
    error = null;
  }

  function handle(key, frame) {
    if (key === identityKey) {
      identityKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update bot.");
      } else {
        identityOpen = false;
        error = null;
        if (frame.result?.bot) onIdentitySaved(frame.result.bot);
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
        onBotUpdated?.(frame.result.bot);
      }
      return true;
    }
    if (key === permissionsKey) {
      permissionsKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update permissions.");
      } else {
        permissionsOpen = false;
        error = null;
        if (frame.result?.bot) onBotUpdated?.(frame.result.bot);
      }
      return true;
    }
    if (model && key === model.key) {
      const { chosen, sent } = model;
      if (frame.error) {
        model = null;
        error = rpc.reason(frame.error, "Could not change the model.");
      } else {
        error = null;
        if (frame.result?.bot) onBotUpdated?.(frame.result.bot);
        if (chosen === sent) model = null;
        else saveModel();
      }
      return true;
    }
    if (routinesStream && key === routinesStream) {
      if (frame.chunk) for (const { item } of frame.result) routineChange(item);
      else routinesStream = null;
      return true;
    }
    if (kinds.receive(frame)) return true;
    if (key === routineActionKey) {
      routineActionKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Could not update routine.");
      } else {
        confirmDeleteRoutine = null;
        if (frame.result?.removed) onRefreshBot?.(activeBotId);
      }
      return true;
    }
    return false;
  }

  function render({
    bot,
    detail,
    machine,
    machineIcon,
    models,
    connected,
    chrome,
    sidebar,
    state,
  }) {
    syncBot(bot);
    const room = chrome.width - sidebar - 2 * GUTTER - MIN_CHAT_WIDTH;
    const clamp = (value) => Math.max(WIDTH.min, Math.min(WIDTH.max, room, value));
    const width = clamp(preferredWidth);
    const machineLabel = machineDisplay(bot, machine);
    const machineConnected = connected && !!machine?.machine && machine.machine === bot.machine;
    const botRoutines = (bot.routines ?? []).flatMap((id) => routines.get(id) ?? []);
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
      identityKey = invoke("bots.update", { bot: bot.id, name, avatar: identityAvatar });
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
        hover: "surface-hover",
        onPress: () => {
          error = null;
          identityName = bot.name;
          identityAvatar = {
            color: "blue",
            ...bot.avatar,
            face: bot.avatar?.face ?? { style: "dither", character: "rover" },
          };
          identityVersion++;
          identityOpen = !identityOpen;
          permissionsOpen = false;
          routineMenuId = null;
        },
      },
      [
        col({ w: "full", align: "center", gap: 10 }, [
          botPortrait(bot.name, bot.avatar, 60, { state }),
          label(bot.name, "title", {
            color: "text-strong",
            weight: 600,
            wrap: true,
            textAlign: "center",
            maxLines: 2,
          }),
        ]),
      ],
    );

    const instructionsSection = col({ w: "full", gap: 8, shrink: false }, [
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
                instructionsKey = invoke("bots.update", {
                  bot: bot.id,
                  instructions: instructionsDraft,
                });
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
            : (waitingTitle(item) ?? summarize(item));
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
              triggerSymbol(item.triggers[0], kinds.of(item.triggers[0]?.kind)),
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
                routineActionKey = invoke("automations.setEnabled", {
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
                permissionsOpen = false;
              },
            }),
          ],
        ),
      );
    });

    const routinesSection = col({ w: "full", gap: 8, shrink: false }, [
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
            permissionsOpen = false;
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
      labelPrefix: "Model: ",
      value: model?.chosen ?? bot.modelSelection,
      open: modelOpen,
      disabled: !connected,
      onOpen: () => {
        modelOpen = true;
        identityOpen = false;
        permissionsOpen = false;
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

    const computerSection = col({ w: "full", gap: 8, shrink: false }, [
      label("Computer", "meta", { color: "text-weaker", weight: 500 }),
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
            row({ w: "full", px: 12, py: 10, gap: 8, align: "center" }, [
              icon(machineIcon, "icon-base", 15),
              label(machineLabel, "control", { grow: 1, color: "text-strong", truncate: true }),
              machineConnected
                ? row({ align: "center", gap: 6, shrink: false }, [
                    box({ w: 6, h: 6, radius: 3, fill: "status-success" }),
                    label("Connected", "meta", { color: "text-weak" }),
                  ])
                : null,
            ]),
            divider(),
            shortcuts(
              { commands: connected ? ["modelPicker.toggle"] : [], onPress: picked.onPress },
              [
                row(
                  {
                    key: "bot-inspector-model",
                    role: "button",
                    label: picked.label,
                    focusable: connected,
                    disabled: !connected,
                    w: "full",
                    px: 12,
                    py: 9,
                    gap: 8,
                    align: "center",
                    hover: "surface-hover",
                    onPress: picked.onPress,
                  },
                  [
                    icon("agent", "icon-base", 15),
                    label("Model", "control", { grow: 1, color: "text-weak" }),
                    label(picked.detail ? picked.name + " " + picked.detail : picked.name, "meta", {
                      color: "text-strong",
                      weight: 500,
                      truncate: true,
                    }),
                    icon("down", "icon-weak", 11),
                  ],
                ),
              ],
            ),
            divider(),
            row(
              {
                key: "bot-inspector-permissions",
                role: "button",
                label: "Permissions: " + accessInfo.title,
                focusable: connected && !permissionsKey,
                disabled: !connected || !!permissionsKey,
                w: "full",
                px: 12,
                py: 9,
                gap: 8,
                align: "center",
                hover: "surface-hover",
                onPress: () => {
                  permissionsOpen = !permissionsOpen;
                  modelOpen = false;
                  identityOpen = false;
                  routineMenuId = null;
                },
              },
              [
                icon(accessInfo.symbol, accessInfo.warning ? "status-warning" : "icon-base", 15),
                label("Permissions", "control", { grow: 1, color: "text-weak" }),
                label(accessInfo.title, "meta", {
                  color: accessInfo.warning ? "status-warning" : "text-strong",
                  weight: 500,
                  truncate: true,
                }),
                icon("down", "icon-weak", 11),
              ],
            ),
          ]),
        ],
      ),
    ]);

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
        hover: "surface-2",
        shadow: "raised",
        shrink: false,
        onPress: () => {
          identityOpen = false;
          permissionsOpen = false;
          routineMenuId = null;
          onOpenMemory?.(bot);
        },
      },
      [
        icon("book", "icon-base", 15),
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
      : permissionsOpen
        ? anchored(
            {
              anchor: "bot-inspector-permissions",
              side: "top",
              align: "end",
              gap: 6,
              onDismiss: () => {
                permissionsOpen = false;
              },
            },
            [
              menu(
                { key: "bot-permissions-menu", width: 240, label: "Permissions" },
                ACCESS_ORDER.map((mode) => {
                  const info = accessLevels[mode];
                  return menuItem({
                    key: "bot-perm-" + mode,
                    symbol: info.symbol,
                    title: info.title,
                    warning: !!info.warning,
                    marked: bot.accessMode === mode,
                    onPress: () => {
                      permissionsOpen = false;
                      if (!connected || permissionsKey || bot.accessMode === mode) return;
                      error = null;
                      permissionsKey = invoke("bots.update", {
                        bot: bot.id,
                        accessMode: mode,
                      });
                    },
                  });
                }),
              ),
            ],
          )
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
                    disabled:
                      !connected ||
                      !schedulesHere(activeRoutineItem, machine) ||
                      !!routineActionKey,
                    onPress: () => {
                      const id = activeRoutineItem.id;
                      routineMenuId = null;
                      error = null;
                      routineActionKey = invoke("automations.run", { automationId: id });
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

    const resize = dragHandle(
      {
        horizontal: true,
        pitch: 1,
        onMove({ phase, steps, keyboard }) {
          dragStart ??= width;
          preferredWidth = clamp(dragStart - steps * (keyboard ? 16 : 1));
          if (phase !== "move") dragStart = undefined;
        },
      },
      [
        box({
          key: "bot-inspector-resize",
          label: "Resize bot inspector",
          focusable: true,
          w: GUTTER,
          h: "full",
          shrink: false,
        }),
      ],
    );

    const inspector = box(
      {
        key: "bot-inspector",
        w: width,
        h: "full",
        shrink: false,
        fill: "bg-base",
        radius: radius.panel,
        shadow: "raised",
      },
      [
        col(
          {
            w: "full",
            h: "full",
            radius: radius.panel,
            px: 18,
            pt: 20,
            pb: 18,
            gap: 18,
            scrollY: true,
          },
          [
            identity,
            feedback("bot-inspector-error", identityOpen || confirmDeleteRoutine ? null : error, {
              dismiss: () => {
                error = null;
              },
            }),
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
                    routineActionKey = invoke("bots.removeRoutine", {
                      bot: bot.id,
                      automationId: id,
                    });
                  },
                })
              : null,
          ],
        ),
      ],
    );
    return row({ h: "full", shrink: false }, [resize, inspector]);
  }

  function disconnect() {
    identityKey = null;
    instructionsKey = null;
    permissionsKey = null;
    model = null;
    routinesStream = null;
    kinds.disconnect();
    routineActionKey = null;
  }

  return {
    session: () => ({ botInspectorWidth: Math.round(dragStart ?? preferredWidth) }),
    restore(saved) {
      const width = saved?.botInspectorWidth;
      if (Number.isFinite(width)) preferredWidth = Math.max(WIDTH.min, Math.min(WIDTH.max, width));
    },
    followRoutines,
    hide,
    routinesOf: (bot) =>
      (bot.routines ?? []).flatMap((id) => {
        const found = routines.get(id);
        return found
          ? {
              automationId: id,
              name: found.name,
              detail: summarize(found),
              triggerKind: found.triggers[0]?.kind ?? "schedule",
            }
          : [];
      }),
    findRoutine: (automationId) => routines.get(automationId) ?? null,
    clear,
    receive: (frame) => handle(frame?.id, frame),
    disconnect,
    render,
  };
};
