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
  recordShortcut,
  row,
} = require("./view");

const empty = { bindings: [], commands: [], groups: [], issues: [] };

function keycap(text, height = 25) {
  return row(
    {
      h: height,
      px: height === 25 ? 7 : 6,
      radius: 5,
      fill: "surface-2",
      shadow: "button",
      center: true,
    },
    [
      label(text, "control", {
        size: 12,
        lineHeight: height === 25 ? 17 : 16,
        weight: 500,
        color: "text-strong",
      }),
    ],
  );
}

function heading(key, title) {
  return row({ key, h: 35, w: "full", align: "center", gap: 10, shrink: false }, [
    label(title, "control", { size: 13, lineHeight: 18, weight: 500, color: "text-weak" }),
  ]);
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
      row({ align: "center", gap: 8, shrink: false }, controls),
    ],
  );
}

module.exports = function createShortcutsSettingsViews(host) {
  let recording = null;
  let saving = null;
  let error = null;
  const remote = { scope: null, key: null, data: null };

  function data(state) {
    return state.target?.remote ? (remote.data ?? empty) : keymap.snapshot();
  }

  function save(state, command, input) {
    recording = null;
    if (saving || state.disabled) return;
    error = null;
    saving = host.invoke(command, input);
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
              onPress: state.disabled
                ? undefined
                : () => save(state, "shortcuts.reset", { command: command.id }),
            })
          : null,
        recording === id
          ? recorder(state, command.id, keys, id)
          : chords.length
            ? row(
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
              )
            : button({ key: id + "-keys", title: "Set shortcut", showTitle: true, onPress: start }),
      ],
    );
  }

  return {
    "shortcuts.page": {
      onShow(state) {
        if (!state.target?.remote || !state.connected || remote.scope === state.scopeKey) return;
        remote.scope = state.scopeKey;
        remote.data = null;
        remote.key = host.invoke("shortcuts.list", {});
      },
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
        if (frame.id !== saving && frame.id !== remote.key) return false;
        const result = unwrap(frame);
        if (frame.id === saving) {
          saving = null;
          if (frame.error || !result)
            error = rpc.reason(frame.error, "Couldn’t save the shortcut.");
        } else remote.key = null;
        if (result?.bindings) remote.data = result;
        return true;
      },
      render(state) {
        const { bindings, commands, groups, issues } = data(state);
        const titles = new Map(commands.map((command) => [command.id, command.title]));
        const conflicts = bindings.filter((entry) => entry.conflicts.length).length;
        const conflictText = conflicts === 0 ? "No conflicts" : conflicts + " shortcuts conflict";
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
              return entries.length ? [commandRow(state, command, entries, titles)] : [];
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
                title: "Reset all shortcuts",
                symbol: "revert",
                showTitle: true,
                disabled: state.disabled || !!saving || !(custom.length || issues.length),
                onPress: () => save(state, "shortcuts.reset", {}),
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
