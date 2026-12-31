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
const { createRunHistory, historyChanged, isRunning } = require("./automation-runs");
const {
  button,
  col,
  confirmDialog,
  dialog,
  feedback,
  icon,
  iconTextButton,
  input,
  label,
  row,
  segments,
  settingsSwitch,
  textarea,
} = require("./view");

const lost = "Connection lost. Check the routine before trying again.";

/** Edits the routines of the bots of `home`, and goes along with a bot that moves to another. */
module.exports = function createRoutineModal({
  home,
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
  const invoke = (...call) => home.invoke(...call);
  const kinds = createTriggerKinds(invoke);
  const triggers = createTriggerEditor({
    prefix: "routine",
    invoke,
    kinds,
    name: (field, value) => projectNames(home.ctx)(field, value),
    automationId: () => automation?.id,
    connect(page) {
      bot = null;
      onConnect(page, home);
    },
    changed: clearError,
  });
  const history = createRunHistory({
    prefix: "routine",
    invoke,
    working: (threadId) => !!home.ctx.threads.get(threadId)?.working,
    openThread(threadId) {
      bot = null;
      onOpenThread(threadId, home);
    },
  });

  function show(target, existing) {
    bot = target;
    automation = existing;
    tab = "settings";
    version++;
    name = existing?.name ?? "";
    enabled = existing?.enabled !== false;
    prompt = existing?.action?.input?.text ?? existing?.prompt ?? "";
    grace = existing?.missedGraceMinutes ?? 360;
    limit = existing?.eventRunsPerHour;
    graceOpen = limitOpen = confirming = false;
    saveKey = runKey = deleteKey = null;
    error = null;
    kinds.load();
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
    if (enabled === before.enabled) enabled = next.enabled;
    if (historyChanged(before, next)) history.follow(next.id);
  }

  /** Keeps what is being written for the bot `from`, which is now `next` and lives at `at`. */
  function moved(from, next, at) {
    if (bot?.id !== from) return false;
    bot = next;
    home = at;
    saveKey = runKey = deleteKey = null;
    kinds.load();
    if (automation) {
      sync(home.routines.find(automation.id) ?? automation);
      history.follow(automation.id);
    }
    return true;
  }

  function hide() {
    if (saveKey || deleteKey) return;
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
      : invoke("bots.addRoutine", { bot: bot.botId, prompt: prompt.trim(), ...settings });
  }

  function receive(frame) {
    if (kinds.receive(frame) || triggers.receive(frame) || history.receive(frame)) return true;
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

  function headerActions(busy) {
    if (!automation) return null;
    return [
      segments(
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
      ),
      iconTextButton({
        key: "routine-run-now",
        title: "Run now",
        symbol: "play",
        compact: true,
        tooltip: false,
        disabled: busy || !!runKey || isRunning(automation),
        onPress: () => {
          clearError();
          tab = "runs";
          runKey = invoke("automations.run", { automationId: automation.id });
        },
      }),
    ];
  }

  function settingsBody(busy) {
    return [
      row({ key: "routine-basics", w: "full", gap: 8, align: "center", shrink: false }, [
        input({
          id: "routine-name-" + version,
          name: "Routine name",
          initial: name,
          transient: true,
          autoFocus: !automation,
          placeholder: "Routine name",
          w: 0,
          grow: 1,
          onChange: ({ text }) => {
            name = text;
            clearError();
          },
          onEscape: hide,
        }),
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
        label("Enabled", "control"),
      ]),
      group(
        "When",
        triggers.rows({
          disabled: busy,
          now: Date.now(),
          nextRuns: automation?.enabled ? automation.nextRuns : undefined,
          kindsShown: true,
        }),
        { key: "routine-when" },
      ),
      consolidates()
        ? group(
            "Then",
            [
              row({ w: "full", h: 40, px: 12, gap: 10, align: "center" }, [
                icon("book", "icon-base", 14),
                label("Review recent messages and update " + bot.name + "’s memory", "control", {
                  color: "text-strong",
                  truncate: true,
                }),
              ]),
            ],
            { key: "routine-memory" },
          )
        : col({ key: "routine-message", w: "full", gap: 8, shrink: false }, [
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
      group(
        "Each run",
        [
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
        ],
        { key: "routine-each-run" },
      ),
    ];
  }

  function render(connected, chrome) {
    if (!bot) return null;
    const pending = !!saveKey || !!deleteKey;
    const busy = !connected || pending;
    return dialog(
      {
        key: "modal-bot-routine",
        title: automation ? automation.name : "Add routine",
        width: Math.min(740, chrome.width - 40),
        height: Math.min(640, chrome.height - 40),
        focusReturn: "bot-routine-add",
        onDismiss: hide,
        pending,
        closeKey: "routine-close",
        headerDivider: true,
        trailingHeader: headerActions(busy),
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
                clearError();
                confirming = true;
              },
            })
          : null,
        cancelKey: "routine-cancel",
        submit:
          tab === "settings"
            ? {
                key: "routine-submit",
                title: automation ? "Save" : "Add routine",
                disabled: busy || !name.trim() || (!consolidates() && !prompt.trim()),
                onPress: submit,
              }
            : undefined,
        footer:
          tab === "runs"
            ? button({
                key: "routine-done",
                title: "Done",
                compact: true,
                disabled: pending,
                onPress: hide,
              })
            : undefined,
        overlay: [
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
                message: error ?? "This also deletes its run history.",
                cancelKey: "routine-delete-cancel",
                confirmKey: "routine-delete-confirm",
                disabled: pending,
                confirmDisabled: !connected,
                focusReturn: "routine-delete",
                onCancel: () => {
                  confirming = false;
                  clearError();
                },
                onConfirm: () => {
                  clearError();
                  deleteKey = invoke("bots.removeRoutine", {
                    bot: bot.botId,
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
            px: 20,
            pt: 16,
            pb: 18,
            gap: 20,
          },
          [
            feedback("routine-error", confirming ? null : (error ?? history.error()), {
              dismiss: () => {
                clearError();
                history.dismiss();
              },
            }),
            ...(tab === "runs"
              ? [
                  history.render({
                    title: "Recent runs",
                    now: Date.now(),
                    connected,
                    canRun: true,
                    hint: false,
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
  }

  return { showCreate, showEdit, sync, moved, hide, receive, disconnect, render };
};
