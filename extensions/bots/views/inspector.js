const rpc = require("./rpc");
const {
  accessLevels,
  anchored,
  avatar,
  box,
  button,
  col,
  confirmDialog,
  dragHandle,
  feedback,
  icon,
  iconButton,
  label,
  menu,
  menuItem,
  radius,
  row,
  settingsSwitch,
  textField,
} = require("./view");

const AVATAR_COLORS = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple"];

const WEEKDAYS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

const WIDTH = { initial: 320, min: 280, max: 560 };
const MIN_CHAT_WIDTH = 400;
const GUTTER = 8;

const ACCESS_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"];

function routineIcon(automation) {
  const trigger = automation?.triggers?.[0];
  if (!trigger) return "clock";
  if (trigger.kind === "events.topic") return "automations";
  if (trigger.kind === "inbox.item" || trigger.kind === "github") return "github";
  if (trigger.kind === "webhook") return "link";
  if (trigger.kind === "thread-finished") return "comment";
  if (trigger.kind === "manual") return "play";
  return "clock";
}

function summarizeTrigger(automation) {
  const trigger = automation?.triggers?.[0];
  if (!trigger) return "Manual";
  if (trigger.kind === "schedule") {
    if (typeof trigger.timeOfDay === "string") {
      if (Array.isArray(trigger.weekdays) && trigger.weekdays.length === 1) {
        return (WEEKDAYS[trigger.weekdays[0]] ?? "Weekly") + " " + trigger.timeOfDay;
      }
      if (Array.isArray(trigger.weekdays) && trigger.weekdays.length === 5) {
        return "Weekdays " + trigger.timeOfDay;
      }
      return "Daily " + trigger.timeOfDay;
    }
    if (typeof trigger.everyMinutes === "number") {
      return trigger.everyMinutes === 60 ? "Every hour" : "Every " + trigger.everyMinutes + "m";
    }
    if (typeof trigger.cron === "string") return trigger.cron;
    if (typeof trigger.once === "string") return "Once";
    return "Scheduled";
  }
  if (trigger.kind === "events.topic") {
    return typeof trigger.topic === "string" && trigger.topic
      ? "Event · " + trigger.topic
      : "Event topic";
  }
  if (trigger.kind === "inbox.item") {
    const k =
      trigger.itemKind === "pull_request" ? "PR" : trigger.itemKind === "issue" ? "Issue" : "Inbox";
    return trigger.repository ? "GitHub · " + trigger.repository : "GitHub · " + k;
  }
  if (trigger.kind === "webhook") return "Webhook";
  if (trigger.kind === "github") return "GitHub";
  if (trigger.kind === "thread-finished") return "When thread finishes";
  if (trigger.kind === "manual") return "Manual";
  return trigger.kind || "Manual";
}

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
  onBotUpdated,
  onRefreshBot,
  onAddRoutine,
  onEditRoutine,
  onOpenMemory,
}) {
  let activeBotId = null;

  let identityOpen = false;
  let identityName = "";
  let identityColor = "blue";
  let identityVersion = 0;
  let identityKey = null;

  let instructionsDraft = "";
  let instructionsBase = "";
  let instructionsVersion = 0;
  let instructionsKey = null;

  let permissionsOpen = false;
  let permissionsKey = null;

  let routines = [];
  let routinesKey = null;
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

  function fetchRoutines(botId, routineIds) {
    if (!botId) return;
    if (!routineIds?.length) {
      routines = [];
      return;
    }
    routinesKey = invoke("automations.list", {});
  }

  function clear() {
    activeBotId = null;
    identityOpen = false;
    permissionsOpen = false;
    routines = [];
    routinesKey = null;
    routineMenuId = null;
    confirmDeleteRoutine = null;
    error = null;
  }

  function handle(key, frame) {
    if (key === identityKey) {
      identityKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not update bot.");
      } else {
        identityOpen = false;
        error = null;
        if (frame.result?.bot) onBotUpdated?.(frame.result.bot);
      }
      return true;
    }
    if (key === instructionsKey) {
      instructionsKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not save instructions.");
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
        error = rpc.message(frame.error, "Could not update permissions.");
      } else {
        permissionsOpen = false;
        error = null;
        if (frame.result?.bot) onBotUpdated?.(frame.result.bot);
      }
      return true;
    }
    if (key === routinesKey) {
      routinesKey = null;
      if (!frame.error) {
        routines = frame.result?.automations ?? [];
      }
      return true;
    }
    if (key === routineActionKey) {
      routineActionKey = null;
      if (frame.error) {
        error = rpc.message(frame.error, "Could not update routine.");
      } else {
        const updated = frame.result?.automation;
        if (updated) {
          routines = routines.map((item) => (item.id === updated.id ? updated : item));
        } else if (frame.result?.removed) {
          const removedId = frame.result.automationId;
          routines = routines.filter((item) => item.id !== removedId);
          onRefreshBot?.(activeBotId);
        }
      }
      return true;
    }
    return false;
  }

  function render({ bot, detail, machine, connected, chrome, sidebar }) {
    syncBot(bot);
    const room = chrome.width - sidebar - 2 * GUTTER - MIN_CHAT_WIDTH;
    const clamp = (value) => Math.max(WIDTH.min, Math.min(WIDTH.max, room, value));
    const width = clamp(preferredWidth);
    const machineLabel = machineDisplay(bot, machine);
    const machineConnected = connected && !!machine?.machine && machine.machine === bot.machine;
    const botRoutines = (bot.routines ?? []).map((id) => {
      const found = routines.find((a) => a.id === id);
      return found ?? { id, name: id, enabled: true, triggers: [] };
    });
    const instructionsDirty = instructionsDraft !== instructionsBase;
    const accessInfo = accessLevels[bot.accessMode] ?? {
      title: bot.accessMode,
      symbol: "access",
    };
    const notesCount = detail?.notes?.length ?? 0;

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
          identityName = bot.name;
          identityColor = bot.avatar?.color ?? "blue";
          identityVersion++;
          identityOpen = !identityOpen;
          permissionsOpen = false;
          routineMenuId = null;
        },
      },
      [
        col({ align: "center", gap: 10 }, [
          avatar(bot.name, bot.avatar?.color, 60, { circle: true }),
          label(bot.name, "title", { color: "text-strong", weight: 600 }),
        ]),
      ],
    );

    const instructionsSection = col({ w: "full", gap: 8, shrink: false }, [
      label("Instructions", "meta", { color: "text-weaker", weight: 500 }),
      col(
        {
          w: "full",
          minH: 96,
          px: 12,
          py: 10,
          radius: radius.lg,
          fill: "bg-base",
          shadow: "input",
          ...(instructionsDirty ? { border: "border-focus", borderWidth: 1 } : {}),
        },
        [
          textField({
            id: "bot-inspector-instructions",
            value: instructionsDraft,
            valueVersion: instructionsVersion,
            transient: true,
            placeholder: "Add standing instructions for this bot.",
            maxLines: 8,
            onChange: ({ text }) => {
              instructionsDraft = text;
            },
          }),
        ],
      ),
      instructionsDirty
        ? row({ w: "full", justify: "end", gap: 6 }, [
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
      if (idx > 0) routineRows.push(box({ w: "full", h: 1, fill: "border-weak", shrink: false }));
      const lastFailed = item.lastRun?.status === "failed";
      const subtitle = lastFailed
        ? item.lastRun.error || "Last run failed"
        : summarizeTrigger(item);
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
              routineIcon(item),
              lastFailed ? "status-danger" : item.enabled === false ? "icon-weaker" : "icon-base",
              14,
            ),
            col({ grow: 1, minW: 0, gap: 2 }, [
              label(item.name, "control", {
                color: item.enabled === false ? "text-weak" : "text-strong",
                truncate: true,
              }),
              label(subtitle, "meta", {
                color: lastFailed ? "status-danger" : "text-weaker",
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
            row({ w: "full", px: 12, py: 10, gap: 10, align: "center" }, [
              icon("machines", "icon-base", 15),
              label(machineLabel, "control", { grow: 1, color: "text-strong", truncate: true }),
              machineConnected
                ? row({ align: "center", gap: 6, shrink: false }, [
                    box({ w: 6, h: 6, radius: 3, fill: "status-success" }),
                    label("Connected", "meta", { color: "text-weak" }),
                  ])
                : null,
            ]),
            box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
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
                  identityOpen = false;
                  routineMenuId = null;
                },
              },
              [
                icon(accessInfo.symbol, accessInfo.warning ? "status-warning" : "icon-base", 13),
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
        icon("book", "icon-base", 14),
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
      ? anchored(
          {
            anchor: "bot-inspector-identity",
            side: "bottom",
            align: "end",
            gap: 6,
            onDismiss: () => {
              identityOpen = false;
            },
          },
          [
            col(
              {
                key: "bot-identity-popover",
                w: 284,
                pad: 14,
                gap: 12,
                radius: radius.panel,
                fill: "surface-floating",
                shadow: "floating",
              },
              [
                label("Edit identity", "meta", { color: "text-weak", weight: 500 }),
                row(
                  { w: "full", justify: "center", align: "center", gap: 6 },
                  AVATAR_COLORS.map((color) => {
                    const selected = identityColor === color;
                    return row(
                      {
                        key: "bot-identity-color-" + color,
                        role: "button",
                        label: color,
                        focusable: true,
                        w: 22,
                        h: 22,
                        center: true,
                        radius: 11,
                        border: selected ? "border-focus" : undefined,
                        borderWidth: selected ? 1.5 : 0,
                        onPress: () => {
                          identityColor = color;
                        },
                      },
                      [box({ w: 14, h: 14, radius: 7, fill: "avatar-" + color })],
                    );
                  }),
                ),
                row(
                  {
                    w: "full",
                    h: 32,
                    px: 10,
                    align: "center",
                    radius: radius.lg,
                    fill: "bg-base",
                    shadow: "input",
                  },
                  [
                    textField({
                      id: "bot-identity-name-" + identityVersion,
                      initial: identityName,
                      transient: true,
                      autoFocus: true,
                      placeholder: "Bot name",
                      maxLines: 1,
                      onChange: ({ text }) => {
                        identityName = text;
                      },
                      onSubmit: () => {
                        const trimmed = identityName.trim();
                        if (!trimmed || !connected || identityKey) return;
                        identityKey = invoke("bots.update", {
                          bot: bot.id,
                          name: trimmed,
                          avatar: { color: identityColor },
                        });
                      },
                      onEscape: () => {
                        identityOpen = false;
                      },
                    }),
                  ],
                ),
                row({ w: "full", justify: "end", gap: 8 }, [
                  button({
                    key: "bot-identity-cancel",
                    title: "Cancel",
                    compact: true,
                    disabled: !!identityKey,
                    onPress: () => {
                      identityOpen = false;
                    },
                  }),
                  button({
                    key: "bot-identity-save",
                    title: "Save",
                    primary: true,
                    compact: true,
                    disabled: !connected || !!identityKey || !identityName.trim(),
                    onPress: () => {
                      const trimmed = identityName.trim();
                      if (!trimmed || !connected || identityKey) return;
                      error = null;
                      identityKey = invoke("bots.update", {
                        bot: bot.id,
                        name: trimmed,
                        avatar: { color: identityColor },
                      });
                    },
                  }),
                ]),
              ],
            ),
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
                    disabled: !connected || !!routineActionKey,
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
            feedback("bot-inspector-error", error, {
              dismiss: () => {
                error = null;
              },
            }),
            instructionsSection,
            routinesSection,
            computerSection,
            memorySection,
            overlay,
            confirmDeleteRoutine
              ? confirmDialog({
                  key: "bot-inspector-routine-delete-dialog",
                  title: "Delete “" + (confirmDeleteRoutine.name || "routine") + "”?",
                  message: "This permanently deletes the routine and its run history.",
                  cancelKey: "bot-inspector-routine-delete-cancel",
                  confirmKey: "bot-inspector-routine-delete-confirm",
                  confirmTitle: "Delete",
                  confirmSymbol: "delete",
                  disabled: !connected || !!routineActionKey,
                  onCancel: () => {
                    confirmDeleteRoutine = null;
                  },
                  onConfirm: () => {
                    const id = confirmDeleteRoutine.id;
                    confirmDeleteRoutine = null;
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
    routinesKey = null;
    routineActionKey = null;
  }

  return {
    session: () => ({ botInspectorWidth: Math.round(dragStart ?? preferredWidth) }),
    restore(saved) {
      const width = saved?.botInspectorWidth;
      if (Number.isFinite(width)) preferredWidth = Math.max(WIDTH.min, Math.min(WIDTH.max, width));
    },
    fetchRoutines,
    routinesFor: (botId) =>
      activeBotId === botId
        ? routines.map((r) => ({
            automationId: r.id,
            name: r.name,
            detail: summarizeTrigger(r),
            triggerKind: r.triggers?.[0]?.kind ?? "schedule",
          }))
        : [],
    findRoutine: (automationId) => routines.find((r) => r.id === automationId) ?? null,
    clear,
    receive: (frame) => handle(frame?.id, frame),
    disconnect,
    render,
  };
};
