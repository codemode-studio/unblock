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
      hoverGroup: true,
    },
    [
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(title, "setting", {
          weight: 400,
          color: "text-strong",
          truncate: true,
          minW: 0,
        }),
        issue ? label(issue, "hint", { color: "status-warning", wrap: true }) : null,
      ]),
      row({ align: "center", gap: settingsControlGap, shrink: false }, controls),
    ],
  );
}

function rule({ key, when }) {
  return when ? { key, when } : { key };
}

function sameRule(left, right) {
  return left.key === right.key && left.when === right.when;
}

function usesSnapshot(state) {
  return !!(state.target?.remote || state.otherSpace || state.machineDefaults);
}

module.exports = function createShortcutsSettingsViews(host) {
  let recording = null;
  let saving = null;
  let error = null;
  const remote = { scope: null, cached: null, key: null, defaults: false };
  const snapshotCache = new Map();

  function data(state) {
    if (!usesSnapshot(state)) return keymap.snapshot();
    return snapshotCache.get(state.scope) ?? empty;
  }

  function read() {
    const id = host.invoke("shortcuts.list", remote.defaults ? { layer: "user" } : {});
    remote.key = id ? { id, scope: remote.scope, cached: remote.cached } : null;
  }

  function clear() {
    saving = recording = error = null;
    remote.scope = remote.cached = remote.key = null;
    snapshotCache.clear();
  }

  function save(state, command, input) {
    recording = null;
    if (saving || state.disabled || (usesSnapshot(state) && !snapshotCache.has(state.scope))) {
      return;
    }
    error = null;
    const id = host.invoke(command, { ...input, layer: state.spaceLayer });
    if (id)
      saving = {
        id,
        scope: remote.scope,
        cached: remote.cached,
        defaults: remote.defaults,
      };
  }

  function recorder(state, command, { id, entry, when }) {
    const stop = () => {
      if (recording?.id === id) recording = null;
    };
    const replace = entry && rule(entry);
    return recordShortcut(
      {
        focus: id + "-recorder",
        onCancel: stop,
        onClear: replace ? () => save(state, "shortcuts.remove", { command, ...replace }) : stop,
        onRecord: ({ key }) =>
          save(state, "shortcuts.set", {
            command,
            key,
            ...(when ? { when } : {}),
            ...(replace ? { replace } : {}),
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
    const start = (entry) =>
      state.disabled
        ? undefined
        : () => (recording = { id, entry, when: (entry ?? keys[0])?.when });
    const mine = recording?.id === id ? recording : null;
    const replacing = mine?.entry && keys.find((entry) => sameRule(entry, mine.entry));
    const active = mine?.entry && !replacing ? null : mine;
    const recorderNode = () => recorder(state, command.id, active);
    const conflicts = [...new Set(entries.flatMap((entry) => entry.conflicts))];
    return setting(
      id,
      command.title,
      conflicts.length
        ? "Also bound to " + conflicts.map((other) => titles.get(other)).join(", ")
        : null,
      [
        keys.length && !active && !state.disabled
          ? row({ key: id + "-more", revealOnHover: true, hoverTransition: 0.1 }, [
              iconButton({
                key: id + "-add",
                title: "Add shortcut",
                symbol: "plus",
                size: control.h,
                onPress: start(),
              }),
            ])
          : null,
        entries.some((entry) => entry.source === "custom") && !active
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
        keys.length
          ? row({ key: id + "-assigned", gap: settingsControlGap, align: "center" }, [
              ...keys.map((entry, index) => {
                if (entry === replacing) return recorderNode();
                const caps = keymap.keycaps(entry.shortcut);
                return tooltip({ text: "Change shortcut" }, [
                  row(
                    {
                      key: id + "-keys" + (index ? "-" + (index + 1) : ""),
                      role: "button",
                      label: command.title + ": " + caps.join(" "),
                      focusable: !state.disabled,
                      onPress: start(entry),
                      h: 32,
                      gap: 4,
                      align: "center",
                    },
                    caps.map((text) => keycap(text)),
                  ),
                ]);
              }),
              active && !replacing ? recorderNode() : null,
            ])
          : active
            ? recorderNode()
            : button({
                key: id + "-keys",
                title: "Set shortcut",
                showTitle: true,
                onPress: start(),
              }),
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
        remote.cached = state.scope;
        remote.defaults = state.spaceLayer === "user";
        read();
      },
      pending: (state) => usesSnapshot(state) && !snapshotCache.has(state.scope) && !!remote.key,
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
            if (remote.scope === req.scope) read();
            else snapshotCache.delete(req.cached);
            return true;
          } else if (result?.bindings) {
            if (req.scope) snapshotCache.set(req.cached, result);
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
        if (req.scope) snapshotCache.set(req.cached, result);
        return true;
      },
      render(state) {
        const missingSnapshot = usesSnapshot(state) && !snapshotCache.has(state.scope);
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
