const rpc = require("./rpc");
const {
  choiceRow,
  createTriggerEditor,
  createTriggerKinds,
  graceMenu,
  graceTitle,
  group,
  limitMenu,
  limitTitle,
  projectNames,
  waitingTitle,
} = require("./automation-triggers");
const {
  createRunHistory,
  createScheduling,
  historyChanged,
  isRunning,
} = require("./automation-runs");
const {
  button,
  col,
  confirmDialog,
  dialog,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  input,
  label,
  radius,
  row,
  segments,
  settingsSwitch,
  textarea,
} = require("./view");

const lost = "Connection lost. Check the routine before trying again.";

module.exports = function createRoutineModal({
  invoke,
  ctx,
  onSaved,
  onDeleted,
  onOpenThread,
  onConnect,
}) {
  let bot = null;
  let automation = null;
  let tab = "settings";
  let version = 0;

  let name = "";
  let naming = false;
  let enabled = true;
  let prompt = "";
  let grace = 360;
  let graceOpen = false;
  let limit;
  let limitOpen = false;

  let saveKey = null;
  let runKey = null;
  let deleteKey = null;
  let confirming = false;
  let error = null;

  const clearError = () => {
    error = null;
  };
  const kinds = createTriggerKinds(invoke);
  const scheduling = createScheduling({ prefix: "routine", invoke, ctx });
  const triggers = createTriggerEditor({
    prefix: "routine",
    invoke,
    kinds,
    name: projectNames(ctx),
    automationId: () => automation?.id,
    connect(page) {
      bot = null;
      onConnect(page);
    },
    changed: clearError,
  });
  const history = createRunHistory({
    prefix: "routine",
    invoke,
    working: (threadId) => !!ctx.threads.get(threadId)?.working,
    openThread(threadId) {
      bot = null;
      onOpenThread(threadId);
    },
  });

  function show(target, existing) {
    bot = target;
    automation = existing;
    tab = "settings";
    version++;
    name = existing?.name ?? "";
    naming = !existing;
    enabled = existing?.enabled !== false;
    prompt = existing?.action?.input?.text ?? existing?.prompt ?? "";
    grace = existing?.missedGraceMinutes ?? 360;
    limit = existing?.eventRunsPerHour;
    graceOpen = limitOpen = confirming = false;
    saveKey = runKey = deleteKey = null;
    error = null;
    kinds.load();
    scheduling.follow(existing);
  }

  function showCreate(target) {
    show(target, null);
    triggers.startWith("schedule");
  }

  function showEdit(target, existing, initialTab = "settings") {
    show(target, existing);
    tab = initialTab;
    triggers.set(existing.triggers, existing.triggers.length === 1 ? 0 : null);
    history.follow(existing.id);
  }

  /** Takes what the routine is by now; the settings the user is editing stay theirs. */
  function sync(next) {
    if (!bot || automation?.id !== next.id) return;
    const before = automation;
    automation = next;
    scheduling.follow(next);
    if (enabled === before.enabled) enabled = next.enabled;
    if (historyChanged(before, next)) history.follow(next.id);
  }

  function hide() {
    if (saveKey || deleteKey) return;
    scheduling.follow(null);
    bot = null;
    triggers.closeMenus();
  }

  const consolidates = () => automation?.action?.command === "bots.consolidate";

  function submit() {
    if (saveKey || deleteKey) return;
    const built = triggers.result();
    error = !name.trim()
      ? "Enter a name."
      : (built.error ??
        (consolidates() || prompt.trim() ? null : "Enter what " + bot.name + " should do."));
    if (error) return;
    const settings = {
      name: name.trim(),
      enabled,
      triggers: built.triggers,
      missedGraceMinutes: grace,
      ...(limit === undefined ? {} : { eventRunsPerHour: limit }),
    };
    saveKey = automation
      ? invoke("automations.update", {
          automationId: automation.id,
          ...settings,
          ...(consolidates()
            ? {}
            : {
                action: {
                  ...automation.action,
                  input: { ...automation.action.input, text: prompt.trim() },
                },
              }),
        })
      : invoke("bots.addRoutine", { bot: bot.id, prompt: prompt.trim(), ...settings });
  }

  function receive(frame) {
    if (
      kinds.receive(frame) ||
      triggers.receive(frame) ||
      history.receive(frame) ||
      scheduling.receive(frame)
    )
      return true;
    if (runKey && frame.id === runKey) {
      runKey = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t run the routine.");
      else history.follow(automation?.id);
      return true;
    }
    if (saveKey && frame.id === saveKey) {
      saveKey = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t save the routine.");
      else {
        const { id } = bot;
        bot = null;
        onSaved(id);
      }
      return true;
    }
    if (deleteKey && frame.id === deleteKey) {
      deleteKey = null;
      confirming = false;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t delete the routine.");
      else {
        const { id } = bot;
        bot = null;
        onDeleted(id);
      }
      return true;
    }
    return false;
  }

  function title(busy) {
    if (naming) {
      return input({
        id: "routine-name-" + version,
        name: "Routine name",
        initial: name,
        transient: true,
        autoFocus: true,
        selectAll: !!automation,
        placeholder: "Routine name",
        w: automation ? 220 : 280,
        onChange: ({ text }) => {
          name = text;
          clearError();
        },
        onEscape: hide,
      });
    }
    return row(
      {
        key: "routine-rename",
        role: "button",
        label: "Rename " + name,
        ...(busy
          ? { disabled: true }
          : {
              focusable: true,
              hover: "surface-hover",
              onPress: () => {
                naming = true;
              },
            }),
        h: 32,
        px: 8,
        mx: -8,
        minW: 0,
        align: "center",
        radius: radius.lg,
      },
      [label(name, "card", { truncate: true, minW: 0, maxW: 280 })],
    );
  }

  function header(busy) {
    return row({ h: 60, pl: 24, pr: 18, gap: 12, align: "center", shrink: false }, [
      row({ grow: 1, minW: 0, gap: 12, align: "center" }, [
        title(busy),
        automation
          ? segments(
              [
                { key: "settings", title: "Settings" },
                { key: "runs", title: "Runs", alert: automation.lastRun?.status === "failed" },
              ],
              tab,
              (next) => {
                triggers.closeMenus();
                tab = next;
              },
              "routine-tab",
              true,
            )
          : null,
      ]),
      row({ gap: 8, align: "center", shrink: false }, [
        settingsSwitch({
          key: "routine-enabled",
          title: "Enabled",
          compact: true,
          checked: enabled,
          disabled: busy,
          onPress: () => {
            enabled = !enabled;
          },
        }),
        label("Enabled", "meta", { color: "text-weak" }),
        automation
          ? iconTextButton({
              key: "routine-run-now",
              title: "Run now",
              symbol: "play",
              compact: true,
              tooltip: scheduling.hint(),
              disabled: busy || !scheduling.local(automation) || !!runKey || isRunning(automation),
              onPress: () => {
                clearError();
                tab = "runs";
                runKey = invoke("automations.run", { automationId: automation.id });
              },
            })
          : null,
        iconButton({ key: "routine-close", title: "Close", symbol: "close", onPress: hide }),
      ]),
    ]);
  }

  function settingsBody(busy) {
    return [
      group(
        "When",
        triggers.rows({
          disabled: busy,
          now: Date.now(),
          nextRuns: automation?.enabled ? automation.nextRuns : undefined,
          kindsShown: true,
        }),
      ),
      consolidates()
        ? group("Then", [
            row({ w: "full", h: 40, px: 12, gap: 10, align: "center" }, [
              icon("book", "icon-base", 14),
              label("Review recent messages and update " + bot.name + "’s memory", "control", {
                color: "text-strong",
                truncate: true,
              }),
            ]),
          ])
        : col({ w: "full", gap: 8, shrink: false }, [
            label("Then message " + bot.name, "section", { truncate: true }),
            textarea({
              id: "routine-prompt-" + version,
              name: "Message",
              initial: prompt,
              transient: true,
              placeholder: "What " + bot.name + " should do",
              minH: 88,
              maxLines: 6,
              onChange: ({ text }) => {
                prompt = text;
                clearError();
              },
              onEscape: hide,
            }),
          ]),
      group("Each run", [
        choiceRow({
          key: "routine-grace",
          symbol: "revert",
          title: "Missed while off",
          value: graceTitle(grace),
          disabled: busy,
          onPress: () => {
            graceOpen = !graceOpen;
          },
        }),
        triggers.followEvents()
          ? choiceRow({
              key: "routine-limit",
              symbol: "usage",
              title: "Limit for events",
              value: limitTitle(limit),
              disabled: busy,
              onPress: () => {
                limitOpen = !limitOpen;
              },
            })
          : null,
      ]),
    ];
  }

  function render(connected) {
    if (!bot) return null;
    const busy = !connected || !!saveKey || !!deleteKey;
    return dialog(
      {
        key: "modal-bot-routine",
        label: automation ? "Routine settings" : "New routine",
        width: 740,
        height: 640,
        maxW: 740,
        maxH: 640,
        focusReturn: "bot-routine-add",
        onDismiss: hide,
        header: header(busy),
        flush: true,
        footerLeft: automation
          ? iconTextButton({
              key: "routine-delete",
              title: "Delete",
              symbol: "delete",
              danger: true,
              compact: true,
              disabled: busy,
              onPress: () => {
                confirming = true;
              },
            })
          : null,
        footer:
          tab === "runs"
            ? [button({ key: "routine-done", title: "Done", compact: true, onPress: hide })]
            : [
                button({
                  key: "routine-cancel",
                  title: "Cancel",
                  compact: true,
                  disabled: !!saveKey || !!deleteKey,
                  onPress: hide,
                }),
                button({
                  key: "routine-submit",
                  title: automation ? "Save routine" : "Add routine",
                  primary: true,
                  compact: true,
                  disabled: busy || !name.trim() || (!consolidates() && !prompt.trim()),
                  onPress: submit,
                }),
              ],
        overlay: [
          scheduling.menu(),
          ...triggers.overlay(),
          graceOpen
            ? graceMenu({
                key: "routine-grace-menu",
                anchor: "routine-grace",
                minutes: grace,
                onSelect: (minutes) => {
                  grace = minutes;
                  graceOpen = false;
                },
                onDismiss: () => {
                  graceOpen = false;
                },
              })
            : null,
          limitOpen
            ? limitMenu({
                key: "routine-limit-menu",
                anchor: "routine-limit",
                runs: limit,
                onSelect: (runs) => {
                  limit = runs;
                  limitOpen = false;
                },
                onDismiss: () => {
                  limitOpen = false;
                },
              })
            : null,
          confirming
            ? confirmDialog({
                key: "routine-delete-dialog",
                title: "Delete “" + automation.name + "”?",
                message: "Its run history goes too.",
                cancelKey: "routine-delete-cancel",
                confirmKey: "routine-delete-confirm",
                disabled: busy,
                focusReturn: "routine-delete",
                onCancel: () => {
                  confirming = false;
                },
                onConfirm: () => {
                  clearError();
                  deleteKey = invoke("bots.removeRoutine", {
                    bot: bot.id,
                    automationId: automation.id,
                  });
                },
              })
            : null,
        ],
      },
      [
        col(
          {
            key: "routine-" + tab + "-body",
            grow: 1,
            minH: 0,
            scrollY: true,
            px: 24,
            py: 20,
            gap: 20,
          },
          [
            feedback("routine-error", error ?? history.error(), {
              dismiss: () => {
                clearError();
                history.dismiss();
              },
            }),
            automation ? scheduling.render(busy) : null,
            ...(tab === "runs"
              ? [
                  history.render({
                    title: "Recent runs",
                    now: Date.now(),
                    connected,
                    canRun: scheduling.local(automation),
                    hint: scheduling.hint(),
                    kinds,
                    everyCause: true,
                    waiting: automation && waitingTitle(automation),
                  }),
                ]
              : settingsBody(busy)),
          ],
        ),
      ],
    );
  }

  function disconnect() {
    if (saveKey || deleteKey || runKey) error = lost;
    saveKey = runKey = deleteKey = null;
    kinds.disconnect();
    triggers.disconnect();
    history.disconnect();
    scheduling.follow(null);
  }

  return { showCreate, showEdit, sync, hide, receive, disconnect, render };
};
