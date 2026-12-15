const ui = require("./view");
const { col, row, box, label, icon, iconButton, button } = ui;
const sessions = new Map();
const colors = {
  31: "status-danger",
  32: "status-success",
  33: "status-warning",
  34: "text-interactive",
  36: "text-interactive",
  90: "text-weaker",
};
const ansi = new RegExp(String.fromCharCode(27) + "\\[(\\d+)m", "g");

function plainText(line) {
  return line.replace(ansi, "");
}

function spans(line) {
  if (line.startsWith("$ ")) return [{ text: "$ ", color: "status-success" }, line.slice(2)];
  const parts = line.split(ansi);
  const runs = [];
  for (let i = 0; i < parts.length; i += 2) {
    const color = colors[parts[i - 1]];
    if (parts[i]) runs.push(color ? { text: parts[i], color } : parts[i]);
  }
  return runs.length ? runs : [" "];
}

function buffer(input, terminals) {
  const { id } = input.tab;
  if (!terminals.has(id)) {
    const pty = input.terminal();
    const history = pty.session.history
      .split("\n")
      .filter((line) => line.startsWith("$ "))
      .map((line) => line.slice(2));
    terminals.set(id, { pty, history, draft: "", cursor: history.length, revision: 0 });
  }
  return terminals.get(id);
}

function prompt(state, id, expanded) {
  function edit(value) {
    state.draft = value;
    state.revision++;
  }
  function run(value) {
    if (value.trim() && state.history[state.history.length - 1] !== value)
      state.history.push(value);
    state.pty.submit(value);
    state.cursor = state.history.length;
    state.pending = null;
    state.find = null;
    state.draft = "";
  }
  if (state.pending)
    return col({ w: "full", gap: 8, shrink: false, pt: 10 }, [
      label("Run multiple commands?", "card"),
      label(state.pending, "reference", { wrap: true, color: "text-strong" }),
      row({ gap: 8 }, [
        button({
          key: "terminal-cancel",
          title: "Cancel",
          onPress: () => {
            state.pending = null;
          },
        }),
        button({
          key: "terminal-run",
          title: "Run commands",
          primary: true,
          onPress: () => run(state.pending),
        }),
      ]),
    ]);
  if (state.pty.session.status === "exited")
    return row({ w: "full", pt: 10, align: "center", gap: 10 }, [
      label("Session ended", "control"),
      button({
        key: "terminal-restart",
        title: "Restart",
        onPress: () => {
          state.pty.restart();
          state.cursor = state.history.length;
          edit("");
        },
      }),
    ]);
  return row({ key: "terminal-prompt", w: "full", align: "start", shrink: false, gap: 8 }, [
    label("$", "reference", { color: "status-success", size: 13, lineHeight: 21 }),
    col({ grow: 1, minW: 0 }, [
      ui.textField({
        id: "prompt-" + id + "-" + state.revision + (expanded ? "-expanded" : ""),
        mono: true,
        name: "Terminal command",
        initial: state.draft,
        transient: true,
        autoFocus: !state.find && !state.renaming,
        maxLines: 6,
        onChange: ({ text }) => {
          state.draft = text;
        },
        onHistory: ({ step }) => {
          if (state.cursor === state.history.length) state.unsent = state.draft;
          state.cursor = Math.min(state.history.length, Math.max(0, state.cursor + step));
          edit(state.history[state.cursor] ?? state.unsent ?? "");
        },
        onEscape: () => {
          state.cursor = state.history.length;
          edit("");
        },
        onSubmitBlank: () => run(""),
        onSubmit: ({ text }) => {
          if (text.trim().includes("\n")) {
            state.pending = text;
            state.draft = "";
          } else run(text.trimEnd());
        },
      }),
    ]),
  ]);
}

function sessionMenu(state, terminals, input) {
  const current = state.pty.session;
  const dismiss = () => {
    state.menu = false;
  };
  const action = (fn) => () => {
    dismiss();
    fn();
  };
  return ui.anchored(
    { anchor: "terminal-menu", side: "bottom", align: "end", gap: 4, onDismiss: dismiss },
    [
      ui.menu({ key: "terminal-options", width: 232, label: "Terminal sessions" }, [
        ...Array.from(terminals.values()).map(({ pty }) => {
          const { label: name, terminalId, status } = pty.session;
          return ui.menuItem({
            key: "attach-" + terminalId,
            symbol: "terminal",
            title: name,
            marked: current.terminalId === terminalId,
            detail: status === "exited" ? "Ended" : undefined,
            onPress: action(() => input.open({ kind: "terminal", id: terminalId, title: name })),
          });
        }),
        ui.menuDivider(),
        ui.menuItem({
          key: "terminal-rename",
          title: "Rename session",
          symbol: "rename",
          onPress: action(() => {
            state.renaming = true;
          }),
        }),
        ui.menuItem({
          key: "terminal-clear",
          title: "Clear screen",
          symbol: "regenerate",
          onPress: action(() => {
            state.find = null;
            state.pty.clear();
          }),
        }),
        current.status !== "exited"
          ? ui.menuItem({
              key: "terminal-end",
              title: "End session",
              symbol: "delete",
              danger: true,
              onPress: action(() => {
                state.pty.end();
                state.pending = null;
              }),
            })
          : null,
      ]),
    ],
  );
}

function consoleLine(input, line, index, matched) {
  const value = plainText(line);
  const link = value.match(/https?:\/\/\S+/);
  const url = link?.[0];
  const path = value.match(/^\s*M\s+(.+)$/)?.[1];
  const target = url ? { kind: "browser", url } : path ? { kind: "code", path } : null;
  const key = (url ? "terminal-link-" : path ? "terminal-file-" : "terminal-line-") + index;
  const entry = row(
    {
      key,
      w: "full",
      shrink: false,
      fill: matched ? "surface-selected" : undefined,
      ...(target
        ? {
            role: "button",
            focusable: true,
            label: "Open " + (url ?? path),
            hover: "surface-hover",
            onPress: () => input.open(target),
          }
        : {}),
    },
    [
      ui.rich(
        url
          ? [
              value.slice(0, link.index),
              { text: url, color: "text-interactive", underline: true },
              value.slice(link.index + url.length),
            ]
          : spans(line),
        {
          mono: true,
          size: 13,
          lineHeight: 21,
          wrap: true,
          minW: 0,
          grow: 1,
          selectable: !target,
          color: line.startsWith("$ ") ? "text-strong" : "text-weak",
        },
      ),
    ],
  );
  return matched ? ui.reveal({ target: key }, [entry]) : entry;
}

module.exports = (input) => {
  const { threadId, tab, project, branch, width } = input;
  if (!sessions.has(threadId)) sessions.set(threadId, new Map());
  const terminals = sessions.get(threadId);
  const state = buffer(input, terminals);
  const { session } = state.pty;
  const find = state.find;
  const id = threadId + "-" + tab.id;
  const lines = session.history ? session.history.trimEnd().split(/\r?\n/) : [];
  const cancelRename = () => {
    state.renaming = false;
    state.revision++;
  };
  function setFind(next) {
    state.find = next;
    if (!next) state.revision++;
  }
  return col({ key: "terminal-view", w: "full", minH: 0, grow: 1 }, [
    ui.toolbar(
      state.renaming
        ? [
            col({ grow: 1, minW: 0, px: 8 }, [
              ui.textField({
                id: "terminal-name",
                name: "Session name",
                initial: session.label,
                selectAll: true,
                transient: true,
                autoFocus: true,
                onEscape: cancelRename,
                onSubmitBlank: cancelRename,
                onSubmit: ({ text }) => {
                  session.label = text.trim().slice(0, 128);
                  input.title(session.label);
                  cancelRename();
                },
              }),
            ]),
            ui.toolbarActions([
              iconButton({
                key: "terminal-rename-cancel",
                title: "Cancel",
                symbol: "close",
                onPress: cancelRename,
              }),
              ui.submitField({ field: "terminal-name" }, [
                button({
                  key: "terminal-rename-save",
                  title: "Rename",
                  primary: true,
                  compact: true,
                }),
              ]),
            ]),
          ]
        : [
            row({ pl: 8, gap: 6, align: "center" }, [
              icon("folder", "icon-base", 14),
              label(project?.title ?? session.cwd, "control", {
                color: "text-strong",
                truncate: true,
                maxW: 100,
              }),
            ]),
            branch && width >= 400
              ? row({ key: "terminal-branch", gap: 6, align: "center", minW: 0, grow: 1 }, [
                  icon("branch", "icon-weak", 14),
                  label(branch, "reference", { truncate: true, minW: 0 }),
                ])
              : box({ key: "terminal-spacer", grow: 1 }),
            ui.toolbarActions([
              ui.findButton("terminal-find", "Find in terminal", find, setFind),
              iconButton({
                key: "terminal-new",
                title: "New terminal",
                symbol: "plus",
                onPress: () => input.open("terminal"),
              }),
              iconButton({
                key: "terminal-menu",
                title: "Terminal sessions",
                symbol: "more",
                pressed: state.menu,
                onPress: () => {
                  state.menu = !state.menu;
                },
              }),
            ]),
            state.menu ? sessionMenu(state, terminals, input) : null,
          ],
      state.renaming ? "rename-toolbar" : "surface-toolbar",
    ),
    find ? ui.findBar(id, find, lines.map(plainText), () => setFind(null)) : null,
    col(
      {
        key: "terminal-screen-" + id,
        w: "full",
        grow: 1,
        minH: 0,
        px: 14,
        py: 10,
        fill: "bg-weak",
        scrollY: true,
        stickBottom: !find,
      },
      [
        ...lines.map((line, i) => consoleLine(input, line, i, find?.matches[find.index] === i + 1)),
        prompt(state, id, input.expanded),
        !state.pending && session.status === "running"
          ? box({
              key: "terminal-focus",
              w: "full",
              grow: 1,
              onPress: () => {
                state.revision++;
                state.find = null;
              },
            })
          : null,
      ],
    ),
  ]);
};
