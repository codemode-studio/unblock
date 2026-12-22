const rpc = require("./rpc");
const {
  box,
  button,
  col,
  feedback,
  iconButton,
  keymap,
  label,
  radius,
  keycap,
  recordShortcut,
  row,
  settingsControlGap,
  sectionHeading,
  tooltip,
  control,
} = require("./view");

const empty = { bindings: [], commands: [], groups: [], issues: [] };

function heading(key, title) {
  return sectionHeading({ key, title, variant: "settings" });
}

function setting(key, title, issue, controls) {
  return row(
    {
      key,
      w: "full",
      ...(issue ? { minH: 54, py: 7 } : { h: 43 }),
      align: "center",
      gap: 10,
      shrink: false,
    },
    [
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(title, "body", {
          size: 14,
          lineHeight: 20,
          weight: 400,
          color: "text-strong",
          truncate: true,
          minW: 0,
        }),
        issue
          ? label(issue, "meta", { size: 12, lineHeight: 17, color: "status-warning", wrap: true })
          : null,
      ]),
      row({ align: "center", gap: settingsControlGap, shrink: false }, controls),
    ],
  );
}

function usesSnapshot(state) {
  return !!(state.target?.remote || state.otherSpace || state.machineDefaults);
}

module.exports = function createShortcutsSettingsViews(host) {
  let recording = null;
  let saving = null;
  let error = null;
  const remote = { scope: null, key: null, data: null, defaults: false };
  const snapshotCache = new Map();

  function data(state) {
    if (!usesSnapshot(state)) return keymap.snapshot();
    return snapshotCache.get(state.scopeKey) ?? empty;
  }

  function read(scope = remote.scope) {
    const id = host.invoke("shortcuts.list", remote.defaults ? { layer: "user" } : {});
    remote.key = id ? { id, scope } : null;
  }

  function clear() {
    saving = recording = error = null;
    remote.scope = remote.key = remote.data = null;
    snapshotCache.clear();
  }

  function save(state, command, input) {
    recording = null;
    if (saving || state.disabled || (usesSnapshot(state) && !snapshotCache.has(state.scopeKey))) {
      return;
    }
    error = null;
    const id = host.invoke(command, { ...input, layer: state.spaceLayer });
    if (id) saving = { id, scope: remote.scope, defaults: remote.defaults };
  }

  function recorder(state, command, keys, id) {
    const stop = () => {
      if (recording === id) recording = null;
    };
    return recordShortcut(
      {
        focus: id + "-recorder",
        onCancel: stop,
        onClear: keys.length ? () => save(state, "shortcuts.remove", { command }) : stop,
        onRecord: ({ key }) =>
          save(state, "shortcuts.set", {
            command,
            key,
            ...(keys[0]?.when ? { when: keys[0].when } : {}),
            only: true,
          }),
      },
      [
        tooltip({ text: "Cancel recording (Esc)" }, [
          row(
            {
              key: id + "-recorder",
              role: "button",
              label: "Recording a key",
              focusable: true,
              onPress: stop,
              h: 32,
              pl: 12,
              pr: 5,
              gap: 9,
              align: "center",
              radius: radius.lg,
              fill: "surface-hover",
              shadow: "button",
            },
            [
              box({ w: 8, h: 8, radius: 4, fill: "status-danger", opacity: 0.72 }),
              label("Record key", "control", { weight: 500, color: "text-strong" }),
              keycap("Esc", 22),
            ],
          ),
        ]),
      ],
    );
  }

  function commandRow(state, command, entries, titles) {
    const id = "shortcut-" + command.id;
    const keys = entries.filter((entry) => !entry.unassigned);
    const chords = keys.map((entry) => keymap.keycaps(entry.shortcut));
    const start = state.disabled ? undefined : () => (recording = id);
    const conflicts = [...new Set(entries.flatMap((entry) => entry.conflicts))];
    return setting(
      id,
      command.title,
      conflicts.length
        ? "Also bound to " + conflicts.map((other) => titles.get(other)).join(", ")
        : null,
      [
        entries.some((entry) => entry.source === "custom") && recording !== id
          ? iconButton({
              key: id + "-reset",
              title: "Reset to default",
              symbol: "revert",
              size: control.h,
              onPress: state.disabled
                ? undefined
                : () => save(state, "shortcuts.reset", { command: command.id }),
            })
          : null,
        recording === id
          ? recorder(state, command.id, keys, id)
          : chords.length
            ? tooltip({ text: "Change shortcut" }, [
                row(
                  {
                    key: id + "-keys",
                    role: "button",
                    label: command.title + ": " + chords.map((caps) => caps.join(" ")).join(", "),
                    focusable: !!start,
                    onPress: start,
                    h: 32,
                    gap: 12,
                    align: "center",
                  },
                  chords.map((caps) =>
                    row(
                      { gap: 4, align: "center" },
                      caps.map((text) => keycap(text)),
                    ),
                  ),
                ),
              ])
            : button({ key: id + "-keys", title: "Set shortcut", showTitle: true, onPress: start }),
      ],
    );
  }

  return {
    "shortcuts.page": {
      onShow(state) {
        if (!usesSnapshot(state)) {
          remote.scope = null;
          return;
        }
        if (!state.connected || remote.scope === state.scopeKey) return;
        remote.scope = state.scopeKey;
        remote.defaults = state.spaceLayer === "user";
        if (snapshotCache.has(state.scopeKey)) {
          remote.data = snapshotCache.get(state.scopeKey);
        }
        read(state.scopeKey);
      },
      onScopeChange() {
        recording = null;
        error = null;
      },
      onTargetChange: clear,
      onHide() {
        recording = null;
        error = null;
        remote.scope = null;
      },
      disconnect() {
        recording = null;
        remote.scope = remote.key = null;
        if (saving) error = "Connection lost. Check the shortcut before trying again.";
        saving = null;
      },
      receive(frame, unwrap) {
        if (frame.id !== saving?.id && frame.id !== remote.key?.id) return false;
        const result = unwrap(frame);
        if (frame.id === saving?.id) {
          const req = saving;
          saving = null;
          if (frame.error || !result)
            error = rpc.reason(frame.error, "Couldn’t save the shortcut.");
          else if (req.scope && req.defaults) {
            if (remote.scope === req.scope) read(req.scope);
            else snapshotCache.delete(req.scope);
            return true;
          } else if (result?.bindings) {
            if (remote.scope === req.scope) remote.data = result;
            if (req.scope) snapshotCache.set(req.scope, result);
          }
          return true;
        }
        const req = remote.key;
        remote.key = null;
        if (!result?.bindings) {
          if (req.scope === remote.scope) {
            error = rpc.reason(frame.error, "Couldn’t read shortcuts.");
          }
          return true;
        }
        if (req.scope === remote.scope) remote.data = result;
        if (req.scope) snapshotCache.set(req.scope, result);
        return true;
      },
      render(state) {
        const missingSnapshot = usesSnapshot(state) && !snapshotCache.has(state.scopeKey);
        const effectiveState = missingSnapshot ? { ...state, disabled: true } : state;
        const { bindings, commands, groups, issues } = data(state);
        const titles = new Map(commands.map((command) => [command.id, command.title]));
        const conflicts = bindings.filter((entry) => entry.conflicts.length).length;
        const conflictText = conflicts === 0 ? "No conflicts" : conflicts + " shortcuts conflict";
        const overrides =
          state.spaceLayer === "space" && state.byId.get("shortcuts.rules")?.layer === "space";
        const custom = [
          ...new Set(
            bindings.filter((entry) => entry.source === "custom").map((entry) => entry.command),
          ),
        ];
        return [
          error
            ? box({ w: "full", pb: 8, shrink: false }, [
                feedback("shortcuts-error", error, {
                  dismiss: () => {
                    error = null;
                  },
                }),
              ])
            : null,
          ...groups.map((group) => {
            const members = commands.filter((command) => command.group === group.id);
            const rows = members.flatMap((command) => {
              const entries = bindings.filter((entry) => entry.command === command.id);
              return entries.length ? [commandRow(effectiveState, command, entries, titles)] : [];
            });
            return rows.length
              ? col({ key: "shortcuts-group-" + group.id, w: "full", shrink: false }, [
                  heading("shortcuts-heading-" + group.id, group.title),
                  ...rows,
                ])
              : null;
          }),
          col({ key: "shortcuts-group-bindings", w: "full", shrink: false }, [
            heading("shortcuts-heading-bindings", "Bindings"),
            setting("shortcuts-reset-all", "Keyboard shortcuts", null, [
              button({
                key: "shortcuts-reset",
                title: overrides ? "Inherit from All spaces" : "Reset all shortcuts",
                symbol: "revert",
                showTitle: true,
                disabled:
                  effectiveState.disabled ||
                  !!saving ||
                  !(overrides || custom.length || issues.length),
                onPress: () => save(effectiveState, "shortcuts.reset", {}),
              }),
            ]),
            setting("shortcuts-conflicts", "Shortcut conflicts", issues.join(" ") || null, [
              row({ h: 32, align: "center" }, [
                label(conflictText, "control", {
                  color: conflicts ? "status-warning" : "text-weak",
                }),
              ]),
            ]),
          ]),
        ];
      },
    },
  };
};
