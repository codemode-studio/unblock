const rpc = require("./rpc");
const {
  accessLevels,
  anchored,
  avatar,
  box,
  button,
  col,
  dialogActions,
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

const WEEKDAYS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function routineIcon(automation) {
  const trigger = automation?.triggers?.[0];
  if (!trigger) return "clock";
  if (trigger.kind === "github") return "github";
  if (trigger.kind === "webhook") return "link";
  if (trigger.kind === "thread-finished") return "done";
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
    return "Scheduled";
  }
  if (trigger.kind === "webhook") return "Webhook";
  if (trigger.kind === "github") return "GitHub";
  if (trigger.kind === "thread-finished") return "When thread finishes";
  return trigger.kind || "Manual";
}

module.exports = function createBotInspector({ invoke, onEdit, onBotUpdated, onRefreshBot }) {
  let activeBotId = null;
  let instructionsDraft = "";
  let instructionsBase = "";
  let instructionsVersion = 0;
  let instructionsKey = null;

  let routines = [];
  let routinesKey = null;
  let routineMenuId = null;
  let routineActionKey = null;
  let addingRoutine = false;
  let routineName = "";
  let routineSchedule = "daily";
  let routineTime = "08:00";
  let routinePrompt = "";
  let routineVersion = 0;
  let routineAddKey = null;

  let memoryOpen = false;
  let notePath = null;
  let noteContent = null;
  let noteKey = null;
  let editingNote = false;
  let noteDraft = "";
  let noteDraftVersion = 0;
  let noteWriteKey = null;
  let addingNote = false;
  let newNotePath = "";
  let newNoteContent = "";
  let newNoteVersion = 0;
  let consolidateKey = null;
  let statusMessage = null;
  let error = null;

  function syncBot(bot) {
    if (!bot) {
      activeBotId = null;
      return;
    }
    if (bot.id !== activeBotId) {
      activeBotId = bot.id;
      instructionsBase = bot.instructions ?? "";
      instructionsDraft = instructionsBase;
      instructionsVersion++;
      instructionsKey = null;
      routineMenuId = null;
      addingRoutine = false;
      routineName = "";
      routineSchedule = "daily";
      routineTime = "08:00";
      routinePrompt = "";
      routineVersion++;
      memoryOpen = false;
      notePath = null;
      noteContent = null;
      noteKey = null;
      editingNote = false;
      addingNote = false;
      consolidateKey = null;
      statusMessage = null;
      error = null;
    } else if (!instructionsKey && (bot.instructions ?? "") !== instructionsBase) {
      const clean = instructionsDraft === instructionsBase;
      instructionsBase = bot.instructions ?? "";
      if (clean) {
        instructionsDraft = instructionsBase;
        instructionsVersion++;
      }
    }
  }

  function fetchRoutines(connected, automationsEnabled) {
    if (!connected || !automationsEnabled || routinesKey) return;
    routinesKey = invoke("automations.list", {});
  }

  function receive(frame) {
    if (!frame.id) return false;
    if (frame.id === instructionsKey) {
      instructionsKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to save instructions.");
      } else if (frame.result?.bot) {
        error = null;
        instructionsBase = frame.result.bot.instructions ?? "";
        instructionsDraft = instructionsBase;
        instructionsVersion++;
        onBotUpdated?.(frame.result.bot);
      }
      return true;
    }
    if (frame.id === routinesKey) {
      routinesKey = null;
      if (!frame.error && Array.isArray(frame.result?.automations)) {
        routines = frame.result.automations;
      }
      return true;
    }
    if (frame.id === routineAddKey) {
      const targetBot = activeBotId;
      routineAddKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to add routine.");
      } else {
        error = null;
        addingRoutine = false;
        routineName = "";
        routinePrompt = "";
        routineVersion++;
        if (targetBot) onRefreshBot?.(targetBot);
        routinesKey = invoke("automations.list", {});
      }
      return true;
    }
    if (frame.id === routineActionKey?.key) {
      const { kind, automationId, botId } = routineActionKey;
      routineActionKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to update routine.");
      } else {
        error = null;
        if (kind === "toggle" && frame.result?.automation) {
          const updated = frame.result.automation;
          routines = routines.map((item) => (item.id === updated.id ? updated : item));
        } else if (kind === "run") {
          statusMessage = "Routine run started.";
        } else if (kind === "remove") {
          routines = routines.filter((item) => item.id !== automationId);
          if (botId) onRefreshBot?.(botId);
        }
      }
      return true;
    }
    if (frame.id === noteKey) {
      noteKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to read memory note.");
      } else {
        error = null;
        notePath = frame.result?.path ?? notePath;
        noteContent = frame.result?.content ?? "";
        editingNote = false;
      }
      return true;
    }
    if (frame.id === noteWriteKey?.key) {
      const { botId, deleted, path } = noteWriteKey;
      noteWriteKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to save memory note.");
      } else {
        error = null;
        addingNote = false;
        editingNote = false;
        if (deleted) {
          if (notePath === path) {
            notePath = null;
            noteContent = null;
          }
        } else {
          notePath = frame.result?.path ?? path;
          noteContent = noteDraft;
        }
        if (botId) onRefreshBot?.(botId);
      }
      return true;
    }
    if (frame.id === consolidateKey) {
      const targetBot = activeBotId;
      consolidateKey = null;
      if (frame.error) {
        error = rpc.reason(frame.error, "Unable to consolidate memory.");
      } else if (frame.result?.consolidated) {
        const count = frame.result.messageCount ?? 0;
        statusMessage =
          count > 0
            ? "Consolidating " + count + (count === 1 ? " message." : " messages.")
            : "Memory consolidation started.";
        if (targetBot) onRefreshBot?.(targetBot);
      } else {
        statusMessage = frame.result?.reason || "Nothing new to consolidate.";
      }
      return true;
    }
    return false;
  }

  function disconnect() {
    instructionsKey = null;
    routinesKey = null;
    routineAddKey = null;
    routineActionKey = null;
    noteKey = null;
    noteWriteKey = null;
    consolidateKey = null;
    routineMenuId = null;
  }

  function submitRoutine(bot, connected) {
    if (!connected || routineAddKey) return;
    const trimmedName = routineName.trim();
    const trimmedPrompt = routinePrompt.trim();
    if (!trimmedName) {
      error = "Enter a name for the routine.";
      return;
    }
    if (!trimmedPrompt) {
      error = "Enter what the bot should do when this routine runs.";
      return;
    }
    let trigger;
    if (routineSchedule === "hourly") {
      trigger = { kind: "schedule", everyMinutes: 60 };
    } else {
      const time = routineTime.trim() || "08:00";
      if (!TIME_RE.test(time)) {
        error = "Enter time as 24-hour HH:MM (for example, 08:00).";
        return;
      }
      trigger =
        routineSchedule === "mondays"
          ? { kind: "schedule", timeOfDay: time, weekdays: [1] }
          : { kind: "schedule", timeOfDay: time };
    }
    error = null;
    routineAddKey = invoke("bots.addRoutine", {
      bot: bot.id,
      name: trimmedName,
      triggers: [trigger],
      prompt: trimmedPrompt,
      enabled: true,
    });
  }

  function render({ bot, detail, machine, working, connected, automationsEnabled }) {
    if (!bot) return null;
    syncBot(bot);
    const notes = detail?.notes ?? [];
    const computer =
      machine?.machine === bot.machine ? machine.name : machine ? "Linked machine" : null;
    const routineIds = new Set(bot.routines ?? []);
    const botRoutines = routines.filter((item) => routineIds.has(item.id));
    const instructionsDirty = instructionsDraft.trim() !== instructionsBase.trim();
    const card = {
      w: "full",
      fill: "surface-1",
      radius: radius.xl,
      shadow: "raised",
      clip: true,
      shrink: false,
    };

    return col(
      {
        key: "bot-inspector",
        w: 320,
        h: "full",
        ml: 8,
        shrink: false,
        px: 18,
        pt: 24,
        pb: 18,
        gap: 20,
        scrollY: true,
        radius: radius.panel,
        fill: "bg-base",
        shadow: "raised",
      },
      [
        col(
          {
            key: "bot-inspector-identity",
            role: "button",
            label: "Edit " + bot.name + " settings",
            focusable: connected,
            onPress: connected ? () => onEdit?.(bot, "general") : undefined,
            w: "full",
            py: 6,
            align: "center",
            gap: 10,
            radius: radius.lg,
            hover: connected ? "surface-hover" : undefined,
            shrink: false,
          },
          [
            avatar(bot.name, bot.avatar?.color ?? "blue", 60, { working }),
            label(bot.name, "title", { color: "text-strong", wrap: true }),
          ],
        ),

        error
          ? feedback("bot-inspector-error", error, {
              dismiss: () => {
                error = null;
              },
            })
          : null,

        statusMessage
          ? row(
              {
                key: "bot-inspector-status",
                w: "full",
                px: 10,
                py: 8,
                gap: 8,
                align: "center",
                radius: radius.lg,
                fill: "surface-1",
                shrink: false,
              },
              [
                label(statusMessage, "meta", { grow: 1, color: "text-weak", wrap: true }),
                iconButton({
                  key: "bot-inspector-status-dismiss",
                  title: "Dismiss",
                  symbol: "close",
                  size: 18,
                  iconSize: 11,
                  onPress: () => {
                    statusMessage = null;
                  },
                }),
              ],
            )
          : null,

        col({ w: "full", gap: 8, shrink: false }, [
          row({ w: "full", align: "center", gap: 6, shrink: false }, [
            label("Instructions", "section", { grow: 1 }),
            instructionsDirty
              ? button({
                  key: "bot-instructions-save",
                  title: instructionsKey ? "Saving…" : "Save",
                  compact: true,
                  primary: true,
                  disabled: !connected || !!instructionsKey,
                  onPress: () => {
                    error = null;
                    instructionsKey = invoke("bots.update", {
                      bot: bot.id,
                      instructions: instructionsDraft.trim(),
                    });
                  },
                })
              : null,
          ]),
          row(
            {
              w: "full",
              minH: 96,
              px: 12,
              py: 10,
              radius: radius.xl,
              fill: "bg-base",
              shadow: "input",
              shrink: false,
            },
            [
              col({ grow: 1, minW: 0 }, [
                textField({
                  id: "bot-inspector-instructions",
                  name: "Instructions",
                  placeholder: "Add standing instructions for this bot.",
                  value: instructionsDraft,
                  valueVersion: instructionsVersion,
                  maxLines: 6,
                  keepText: true,
                  transient: true,
                  onChange: ({ text }) => {
                    instructionsDraft = text;
                    error = null;
                  },
                }),
              ]),
            ],
          ),
        ]),

        automationsEnabled !== false
          ? col({ w: "full", gap: 8, shrink: false }, [
              row({ w: "full", align: "center", gap: 6, shrink: false }, [
                label("Routines", "section", { grow: 1 }),
                iconButton({
                  key: "bot-routine-add",
                  title: addingRoutine ? "Close routine form" : "Add routine",
                  symbol: addingRoutine ? "close" : "plus",
                  size: 20,
                  iconSize: 13,
                  onPress: !connected
                    ? undefined
                    : () => {
                        addingRoutine = !addingRoutine;
                        error = null;
                      },
                }),
              ]),
              addingRoutine
                ? col(
                    {
                      key: "bot-routine-form",
                      w: "full",
                      pad: 12,
                      gap: 8,
                      radius: radius.xl,
                      fill: "surface-1",
                      shadow: "raised",
                      shrink: false,
                    },
                    [
                      row(
                        {
                          w: "full",
                          h: 30,
                          px: 10,
                          align: "center",
                          radius: radius.lg,
                          fill: "bg-base",
                          shadow: "input",
                        },
                        [
                          col({ grow: 1, minW: 0, clip: true }, [
                            textField({
                              id: "bot-routine-name",
                              name: "Routine name",
                              placeholder: "Routine name",
                              value: routineName,
                              valueVersion: routineVersion,
                              maxLines: 1,
                              autoFocus: true,
                              keepText: true,
                              transient: true,
                              onChange: ({ text }) => {
                                routineName = text;
                                error = null;
                              },
                            }),
                          ]),
                        ],
                      ),
                      row({ w: "full", gap: 4, align: "center" }, [
                        ...[
                          ["daily", "Daily"],
                          ["mondays", "Mondays"],
                          ["hourly", "Hourly"],
                        ].map(([id, title]) =>
                          button({
                            key: "bot-routine-sched-" + id,
                            title,
                            compact: true,
                            quiet: routineSchedule !== id,
                            selected: routineSchedule === id,
                            onPress: () => {
                              routineSchedule = id;
                              error = null;
                            },
                          }),
                        ),
                        routineSchedule === "hourly"
                          ? null
                          : row(
                              {
                                grow: 1,
                                minW: 0,
                                h: 28,
                                px: 8,
                                align: "center",
                                radius: radius.lg,
                                fill: "bg-base",
                                shadow: "input",
                              },
                              [
                                col({ grow: 1, minW: 0, clip: true }, [
                                  textField({
                                    id: "bot-routine-time",
                                    name: "Time",
                                    placeholder: "08:00",
                                    value: routineTime,
                                    valueVersion: routineVersion,
                                    mono: true,
                                    maxLines: 1,
                                    keepText: true,
                                    transient: true,
                                    onChange: ({ text }) => {
                                      routineTime = text;
                                      error = null;
                                    },
                                  }),
                                ]),
                              ],
                            ),
                      ]),
                      row(
                        {
                          w: "full",
                          minH: 56,
                          px: 10,
                          py: 6,
                          radius: radius.lg,
                          fill: "bg-base",
                          shadow: "input",
                        },
                        [
                          col({ grow: 1, minW: 0 }, [
                            textField({
                              id: "bot-routine-prompt",
                              name: "Routine prompt",
                              placeholder: "What should the bot do?",
                              value: routinePrompt,
                              valueVersion: routineVersion,
                              maxLines: 3,
                              keepText: true,
                              transient: true,
                              onChange: ({ text }) => {
                                routinePrompt = text;
                                error = null;
                              },
                            }),
                          ]),
                        ],
                      ),
                      dialogActions([
                        button({
                          key: "bot-routine-cancel",
                          title: "Cancel",
                          compact: true,
                          onPress: () => {
                            addingRoutine = false;
                            error = null;
                          },
                        }),
                        button({
                          key: "bot-routine-submit",
                          title: routineAddKey ? "Adding…" : "Add",
                          compact: true,
                          primary: true,
                          disabled:
                            !connected ||
                            !!routineAddKey ||
                            !routineName.trim() ||
                            !routinePrompt.trim(),
                          onPress: () => submitRoutine(bot, connected),
                        }),
                      ]),
                    ],
                  )
                : null,
              botRoutines.length
                ? col(
                    card,
                    botRoutines.map((routine, idx) => {
                      const menuOpen = routineMenuId === routine.id;
                      const busy = !!routineActionKey;
                      return col({ key: "bot-routine-" + routine.id, w: "full", shrink: false }, [
                        idx > 0
                          ? box({ w: "full", h: 1, fill: "border-weak", shrink: false })
                          : null,
                        row(
                          {
                            w: "full",
                            pl: 12,
                            pr: 6,
                            py: 9,
                            gap: 8,
                            align: "center",
                            shrink: false,
                          },
                          [
                            icon(routineIcon(routine), "icon-base", 14),
                            col({ grow: 1, minW: 0, gap: 1 }, [
                              label(routine.name, "control", {
                                color: "text-strong",
                                truncate: true,
                              }),
                              label(summarizeTrigger(routine), "meta", {
                                color: "text-weaker",
                                truncate: true,
                              }),
                            ]),
                            settingsSwitch({
                              key: "bot-routine-toggle-" + routine.id,
                              title: (routine.enabled ? "Disable " : "Enable ") + routine.name,
                              checked: !!routine.enabled,
                              disabled: !connected || busy,
                              onPress: () => {
                                error = null;
                                routineActionKey = {
                                  key: invoke("automations.setEnabled", {
                                    automationId: routine.id,
                                    enabled: !routine.enabled,
                                  }),
                                  kind: "toggle",
                                  automationId: routine.id,
                                  botId: bot.id,
                                };
                              },
                            }),
                            iconButton({
                              key: "bot-routine-menu-" + routine.id,
                              title: routine.name + " options",
                              symbol: "more",
                              size: 24,
                              iconSize: 13,
                              pressed: menuOpen,
                              onPress: () => {
                                routineMenuId = menuOpen ? null : routine.id;
                              },
                            }),
                            menuOpen
                              ? anchored(
                                  {
                                    anchor: "bot-routine-menu-" + routine.id,
                                    side: "bottom",
                                    align: "end",
                                    gap: 4,
                                    onDismiss: () => {
                                      routineMenuId = null;
                                    },
                                    focusReturn: "bot-routine-menu-" + routine.id,
                                  },
                                  [
                                    menu(
                                      {
                                        key: "bot-routine-menu-popup",
                                        width: 148,
                                        label: routine.name,
                                      },
                                      [
                                        menuItem({
                                          key: "bot-routine-run-" + routine.id,
                                          title: "Run",
                                          symbol: "play",
                                          disabled: !connected || busy,
                                          onPress: () => {
                                            routineMenuId = null;
                                            error = null;
                                            statusMessage = null;
                                            routineActionKey = {
                                              key: invoke("automations.run", {
                                                automationId: routine.id,
                                              }),
                                              kind: "run",
                                              automationId: routine.id,
                                              botId: bot.id,
                                            };
                                          },
                                        }),
                                        menuItem({
                                          key: "bot-routine-delete-" + routine.id,
                                          title: "Delete",
                                          symbol: "delete",
                                          danger: true,
                                          disabled: !connected || busy,
                                          onPress: () => {
                                            routineMenuId = null;
                                            error = null;
                                            routineActionKey = {
                                              key: invoke("bots.removeRoutine", {
                                                bot: bot.id,
                                                automationId: routine.id,
                                              }),
                                              kind: "remove",
                                              automationId: routine.id,
                                              botId: bot.id,
                                            };
                                          },
                                        }),
                                      ],
                                    ),
                                  ],
                                )
                              : null,
                          ],
                        ),
                      ]);
                    }),
                  )
                : routineIds.size > 0
                  ? row({ ...card, px: 12, py: 10 }, [
                      label(
                        routineIds.size === 1 ? "1 routine" : routineIds.size + " routines",
                        "meta",
                      ),
                    ])
                  : !addingRoutine
                    ? row({ ...card, px: 12, py: 10 }, [
                        label("No routines yet.", "meta", { color: "text-weaker" }),
                      ])
                    : null,
            ])
          : null,

        computer
          ? col({ key: "bot-machine", w: "full", gap: 8, shrink: false }, [
              label("Computer", "section"),
              row(
                {
                  ...card,
                  role: "button",
                  label: "Computer settings",
                  focusable: connected,
                  onPress: connected ? () => onEdit?.(bot, "general") : undefined,
                  hover: connected ? "surface-hover" : undefined,
                  pad: 12,
                  gap: 10,
                  align: "center",
                },
                [
                  icon("machines"),
                  col({ grow: 1, minW: 0, gap: 2 }, [
                    row({ align: "center", gap: 6 }, [
                      label(computer, "control", { truncate: true, color: "text-strong" }),
                      box({
                        w: 6,
                        h: 6,
                        radius: 3,
                        fill: "status-success",
                        shrink: false,
                      }),
                    ]),
                    (() => {
                      const accessMeta = accessLevels[bot.accessMode];
                      return row({ align: "center", gap: 5 }, [
                        accessMeta
                          ? icon(
                              accessMeta.symbol,
                              accessMeta.warning ? "status-warning" : "icon-weak",
                              12,
                            )
                          : null,
                        label(accessMeta?.title ?? bot.accessMode, "meta", {
                          color: accessMeta?.warning ? "status-warning" : "text-weaker",
                        }),
                      ]);
                    })(),
                  ]),
                ],
              ),
            ])
          : null,

        col(card, [
          menuItem({
            key: "bot-memory",
            title: "Memory",
            symbol: "book",
            trailing: [
              label(notes.length === 1 ? "1 note" : notes.length + " notes", "meta"),
              icon(memoryOpen ? "down" : "right", "icon-weak", 12),
            ],
            onPress: () => {
              memoryOpen = !memoryOpen;
            },
          }),
          memoryOpen
            ? col({ px: 10, pb: 10, gap: 8, w: "full" }, [
                row({ w: "full", gap: 6, align: "center" }, [
                  button({
                    key: "bot-memory-consolidate",
                    title: consolidateKey ? "Running…" : "Consolidate",
                    compact: true,
                    disabled: !connected || !!consolidateKey,
                    onPress: () => {
                      error = null;
                      statusMessage = null;
                      consolidateKey = invoke("bots.consolidate", { bot: bot.id, force: true });
                    },
                  }),
                  button({
                    key: "bot-memory-new-note",
                    title: addingNote ? "Cancel" : "New note",
                    compact: true,
                    quiet: addingNote,
                    disabled: !connected || !!noteWriteKey,
                    onPress: () => {
                      addingNote = !addingNote;
                      newNotePath = "";
                      newNoteContent = "";
                      newNoteVersion++;
                    },
                  }),
                ]),
                addingNote
                  ? col(
                      {
                        key: "bot-memory-add-form",
                        w: "full",
                        pad: 10,
                        gap: 6,
                        radius: radius.lg,
                        fill: "bg-base",
                      },
                      [
                        row(
                          {
                            w: "full",
                            h: 28,
                            px: 8,
                            align: "center",
                            radius: radius.md,
                            fill: "surface-1",
                          },
                          [
                            col({ grow: 1, minW: 0, clip: true }, [
                              textField({
                                id: "bot-note-new-path",
                                name: "Note file name",
                                placeholder: "notes.md",
                                value: newNotePath,
                                valueVersion: newNoteVersion,
                                mono: true,
                                maxLines: 1,
                                keepText: true,
                                transient: true,
                                onChange: ({ text }) => {
                                  newNotePath = text;
                                },
                              }),
                            ]),
                          ],
                        ),
                        row(
                          {
                            w: "full",
                            minH: 52,
                            px: 8,
                            py: 6,
                            radius: radius.md,
                            fill: "surface-1",
                          },
                          [
                            col({ grow: 1, minW: 0 }, [
                              textField({
                                id: "bot-note-new-content",
                                name: "Note content",
                                placeholder: "Write note…",
                                value: newNoteContent,
                                valueVersion: newNoteVersion,
                                maxLines: 4,
                                keepText: true,
                                transient: true,
                                onChange: ({ text }) => {
                                  newNoteContent = text;
                                },
                              }),
                            ]),
                          ],
                        ),
                        dialogActions([
                          button({
                            key: "bot-note-new-save",
                            title: noteWriteKey ? "Saving…" : "Save note",
                            compact: true,
                            primary: true,
                            disabled: !connected || !!noteWriteKey || !newNotePath.trim(),
                            onPress: () => {
                              const path = newNotePath.trim();
                              noteDraft = newNoteContent;
                              noteWriteKey = {
                                key: invoke("bots.memoryWrite", {
                                  bot: bot.id,
                                  path,
                                  content: newNoteContent,
                                }),
                                botId: bot.id,
                                path,
                                deleted: false,
                              };
                            },
                          }),
                        ]),
                      ],
                    )
                  : null,
                detail?.index
                  ? label(detail.index, "meta", { wrap: true, color: "text-weak" })
                  : detail && !detail.notes.length
                    ? label("No memory notes yet.", "meta")
                    : null,
                ...notes.map((entryPath, idx) =>
                  menuItem({
                    key: "bot-note-" + idx,
                    symbol: "book",
                    title: entryPath,
                    marked: notePath === entryPath,
                    onPress: () => {
                      notePath = entryPath;
                      noteContent = null;
                      editingNote = false;
                      noteKey = invoke("bots.memoryRead", { bot: bot.id, path: entryPath });
                    },
                  }),
                ),
                notePath && noteContent !== null
                  ? col(
                      {
                        key: "bot-note-viewer",
                        w: "full",
                        pad: 10,
                        gap: 6,
                        radius: radius.lg,
                        fill: "bg-base",
                      },
                      [
                        row({ w: "full", align: "center", gap: 6 }, [
                          label(notePath, "reference", { grow: 1, truncate: true }),
                          editingNote
                            ? null
                            : iconButton({
                                key: "bot-note-edit",
                                title: "Edit note",
                                symbol: "compose",
                                size: 20,
                                iconSize: 12,
                                onPress: () => {
                                  editingNote = true;
                                  noteDraft = noteContent;
                                  noteDraftVersion++;
                                },
                              }),
                          iconButton({
                            key: "bot-note-delete",
                            title: "Delete note",
                            symbol: "delete",
                            size: 20,
                            iconSize: 12,
                            color: "status-danger",
                            onPress: !connected
                              ? undefined
                              : () => {
                                  const target = notePath;
                                  noteWriteKey = {
                                    key: invoke("bots.memoryWrite", {
                                      bot: bot.id,
                                      path: target,
                                      delete: true,
                                    }),
                                    botId: bot.id,
                                    path: target,
                                    deleted: true,
                                  };
                                },
                          }),
                        ]),
                        editingNote
                          ? col({ w: "full", gap: 6 }, [
                              row(
                                {
                                  w: "full",
                                  minH: 68,
                                  px: 8,
                                  py: 6,
                                  radius: radius.md,
                                  fill: "surface-1",
                                },
                                [
                                  col({ grow: 1, minW: 0 }, [
                                    textField({
                                      id: "bot-note-edit-content",
                                      name: "Edit note",
                                      value: noteDraft,
                                      valueVersion: noteDraftVersion,
                                      maxLines: 6,
                                      keepText: true,
                                      transient: true,
                                      onChange: ({ text }) => {
                                        noteDraft = text;
                                      },
                                    }),
                                  ]),
                                ],
                              ),
                              dialogActions([
                                button({
                                  key: "bot-note-edit-cancel",
                                  title: "Cancel",
                                  compact: true,
                                  onPress: () => {
                                    editingNote = false;
                                  },
                                }),
                                button({
                                  key: "bot-note-edit-save",
                                  title: noteWriteKey ? "Saving…" : "Save",
                                  compact: true,
                                  primary: true,
                                  disabled: !connected || !!noteWriteKey,
                                  onPress: () => {
                                    const target = notePath;
                                    noteWriteKey = {
                                      key: invoke("bots.memoryWrite", {
                                        bot: bot.id,
                                        path: target,
                                        content: noteDraft,
                                      }),
                                      botId: bot.id,
                                      path: target,
                                      deleted: false,
                                    };
                                  },
                                }),
                              ]),
                            ])
                          : label(noteContent || "Empty note.", "meta", {
                              wrap: true,
                              color: "text-weak",
                            }),
                      ],
                    )
                  : null,
              ])
            : null,
        ]),
      ],
    );
  }

  return { fetchRoutines, receive, disconnect, render };
};
