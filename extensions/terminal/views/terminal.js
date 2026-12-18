const { modal } = require("@rune/ui");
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

function parseLine(line, detectLinks) {
  const value = plainText(line);
  const link = detectLinks ? value.match(/https?:\/\/\S+/) : null;
  const url = link?.[0] ?? null;
  const path = !url && detectLinks ? (value.match(/^\s*M\s+(.+)$/)?.[1] ?? null) : null;
  const target = url ? { kind: "browser", url } : path ? { kind: "code", path } : null;
  const richSpans = url
    ? [
        value.slice(0, link.index),
        { text: url, color: "text-interactive", underline: true },
        value.slice(link.index + url.length),
      ]
    : spans(line);
  return {
    url,
    path,
    target,
    plain: value,
    spans: richSpans,
    strong: line.startsWith("$ "),
  };
}

function screenCache(state, history, live) {
  const detectLinks = !live;
  const prev = state.screenCache;
  if (prev && prev.history === history && prev.detectLinks === detectLinks) return prev;
  const lines = history ? (live ? history : history.trimEnd()).split(/\r?\n/) : [];
  const prevByRaw = prev?.detectLinks === detectLinks ? prev.byRaw : null;
  const byRaw = new Map();
  const parsed = [];
  const plain = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let entry = byRaw.get(line) ?? prevByRaw?.get(line);
    if (!entry) entry = parseLine(line, detectLinks);
    byRaw.set(line, entry);
    parsed.push(entry);
    plain.push(entry.plain);
  }
  const next = {
    history,
    detectLinks,
    lines,
    parsed,
    plain,
    byRaw,
  };
  state.screenCache = next;
  return next;
}

function buffer(input, terminals) {
  const { id } = input.tab;
  if (!terminals.has(id)) {
    const pty = input.terminal();
    const history = pty.session.history
      .split("\n")
      .filter((line) => line.startsWith("$ "))
      .map((line) => line.slice(2));
    terminals.set(id, { pty, history, draft: "", cursor: history.length, revision: 0, focus: 0 });
  }
  return terminals.get(id);
}

function cursorPrefix(session, lines) {
  const { cursor, rows } = session;
  if (!cursor || !lines.length || cursor.y !== Math.min(rows, lines.length) - 1) return null;
  const last = lines.at(-1);
  const width = Array.from(last).length;
  if (cursor.x < width) return null;
  return { text: last, gap: (cursor.x - width) * 8 };
}

function prompt(state, id, live, prefix) {
  if (live && live.session.history === undefined) return null;
  if (live && !live.writable) {
    if (live.session.status !== "running") return label("Session ended", "control");
    if (!live.access) return null;
    return row({ key: "terminal-observer", pt: 10, enter: "none", exit: "none" }, [
      live.access === "occupied"
        ? button({ key: "terminal-control", title: "Take control", onPress: live.take })
        : button({ key: "terminal-use", title: "Use terminal", onPress: live.use }),
    ]);
  }
  function edit(value) {
    state.draft = value;
    state.revision++;
  }
  function run(value) {
    if (!live && value.trim() && state.history[state.history.length - 1] !== value)
      state.history.push(value);
    state.pty.submit(value);
    if (!live) state.cursor = state.history.length;
    state.pending = null;
    state.find = null;
    state.draft = "";
  }
  if (state.pending)
    return col({ w: "full", gap: 8, shrink: false, pt: 10, enter: "none", exit: "none" }, [
      label("Run multiple commands?", "card"),
      label(state.pending, "reference", { wrap: true, color: "text-strong" }),
      ui.dialogActions([
        button({
          key: "terminal-cancel",
          compact: true,
          title: "Cancel",
          onPress: () => {
            edit(state.pending);
            state.pending = null;
          },
        }),
        button({
          key: "terminal-run",
          compact: true,
          title: "Run commands",
          primary: true,
          onPress: () => run(state.pending),
        }),
      ]),
    ]);
  if (state.pty.session.status === "exited")
    return row({ w: "full", pt: 10, align: "center", gap: 10, enter: "none", exit: "none" }, [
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
  return row(
    {
      key: "terminal-prompt",
      w: "full",
      align: "start",
      shrink: false,
      enter: "none",
      exit: "none",
      gap: live ? (prefix?.gap ?? 0) : 8,
    },
    [
      live
        ? prefix?.text
          ? label(prefix.text, "reference", {
              key: "terminal-prefix",
              color: "text-weak",
              size: 13,
              lineHeight: 21,
              shrink: false,
            })
          : null
        : label("$", "reference", { color: "status-success", size: 13, lineHeight: 21 }),
      col({ key: "terminal-input", grow: 1, minW: 0 }, [
        ui.textField({
          id: "prompt-" + id + "-" + state.revision,
          focusRequest: state.focus ?? 0,
          mono: true,
          name: "Terminal command",
          initial: state.draft,
          transient: true,
          autoFocus: !state.find && !state.renaming,
          maxLines: 6,
          onChange: ({ text }) => {
            state.draft = text;
          },
          onHistory: live
            ? undefined
            : ({ step }) => {
                if (state.cursor === state.history.length) state.unsent = state.draft;
                state.cursor = Math.min(state.history.length, Math.max(0, state.cursor + step));
                edit(state.history[state.cursor] ?? state.unsent ?? "");
              },
          onEscape: () => {
            if (!live) state.cursor = state.history.length;
            edit("");
          },
          onSubmitBlank: () => run(""),
          onSubmit: ({ text }) => {
            if (live ? /[\r\n]/.test(text) : text.trim().includes("\n")) {
              state.pending = text;
              state.draft = "";
            } else run(live ? text : text.trimEnd());
          },
        }),
      ]),
    ],
  );
}

function endSession(state) {
  state.confirmEnd = false;
  state.pending = null;
  state.pty.end();
}

function endDialog(state) {
  const cancel = () => {
    state.confirmEnd = false;
  };
  return modal({ focusReturn: "terminal-end", onDismiss: cancel }, [
    col(
      {
        key: "terminal-end-dialog",
        role: "dialog",
        label: "Close terminal?",
        w: 300,
        pad: 14,
        gap: 12,
        fill: "surface-floating",
        radius: ui.radius.panel,
        shadow: "overlay",
      },
      [
        col({ w: "full", gap: 6 }, [
          label("Close terminal?", "control", { color: "text-strong", weight: 500 }),
          label("This stops the shell and any commands running in it.", "meta", {
            wrap: true,
            color: "text-weak",
          }),
        ]),
        ui.dialogActions([
          button({ key: "terminal-end-cancel", title: "Cancel", compact: true, onPress: cancel }),
          button({
            key: "terminal-end-confirm",
            title: "Close terminal",
            compact: true,
            danger: true,
            onPress: () => endSession(state),
          }),
        ]),
      ],
    ),
  ]);
}

function sessionMenu(state, terminals, input) {
  const current = state.pty.session;
  const available = input.live
    ? input.sessions
    : Array.from(terminals.values(), ({ pty }) => pty.session);
  const names = available.map((session) => session.label || session.title || "Terminal");
  const taken = new Set(names);
  const seen = new Set();
  const dismiss = () => {
    state.menu = false;
  };
  const action = (fn) => () => {
    dismiss();
    fn();
  };
  return ui.anchored(
    { anchor: "terminal-menu", side: "bottom", align: "start", gap: 4, onDismiss: dismiss },
    [
      ui.menu({ key: "terminal-options", width: 232, label: "Terminal sessions" }, [
        ...available.map((session, index) => {
          const { terminalId, status } = session;
          const base = names[index];
          let name = base;
          let number = 1;
          while (seen.has(name) || (number > 1 && taken.has(name))) name = base + " " + ++number;
          seen.add(name);
          return ui.menuItem({
            key: "attach-" + terminalId,
            symbol: "terminal",
            title: name,
            marked: current.terminalId === terminalId,
            detail: status === "exited" ? "Ended" : status === "failed" ? "Failed" : undefined,
            onPress: action(() =>
              input.live
                ? input.select(session)
                : input.open({ kind: "terminal", id: terminalId, title: name }),
            ),
          });
        }),
        input.live ? null : ui.menuDivider(),
        input.live
          ? null
          : ui.menuItem({
              key: "terminal-rename",
              title: "Rename session",
              symbol: "rename",
              onPress: action(() => {
                state.renaming = true;
              }),
            }),
        input.live
          ? null
          : ui.menuItem({
              key: "terminal-clear",
              title: "Clear screen",
              symbol: "regenerate",
              onPress: action(() => {
                state.find = null;
                state.pty.clear();
              }),
            }),
      ]),
    ],
  );
}

function consoleLine(input, parsed, index, matched) {
  const { url, path, target, spans: richSpans, strong } = parsed;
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
      ui.rich(richSpans, {
        mono: true,
        size: 13,
        lineHeight: 21,
        wrap: true,
        minW: 0,
        grow: 1,
        selectable: !target,
        color: strong ? "text-strong" : "text-weak",
      }),
    ],
  );
  return matched ? ui.reveal({ target: key }, [entry]) : entry;
}

module.exports = (input) => {
  const { threadId, tab, project, branch, width, live } = input;
  if (!live && !sessions.has(threadId)) sessions.set(threadId, new Map());
  const terminals = sessions.get(threadId);
  const state = input.state ?? buffer(input, terminals);
  const { session } = state.pty;
  const find = state.find;
  const id = threadId + "-" + tab.id + (live ? "-" + session.terminalId : "");
  const expanded = Boolean(input.expanded);
  if (state.expanded !== undefined && state.expanded !== expanded) {
    if (!find && !state.renaming && !state.pending) state.focus = (state.focus ?? 0) + 1;
  }
  state.expanded = expanded;
  const cache = screenCache(state, session.history, live);
  const prefix =
    live?.writable && !state.pending && !find ? cursorPrefix(session, cache.lines) : null;
  const displayCount = prefix ? cache.lines.length - 1 : cache.lines.length;
  const matchIndex =
    find?.matches?.length && find.matches[find.index] <= displayCount
      ? find.matches[find.index] - 1
      : -1;
  const focusPrompt = () => {
    state.focus = (state.focus ?? 0) + 1;
  };
  const cancelRename = () => {
    state.renaming = false;
    focusPrompt();
  };
  function setFind(next) {
    state.find = next;
    if (!next) focusPrompt();
  }
  function close() {
    if (live) return live.requestEnd(input.confirmEnd);
    endSession(state);
    terminals.delete(tab.id);
    input.open({ close: tab.id });
  }
  const displayLines = [];
  for (let i = 0; i < displayCount; i++) {
    displayLines.push(consoleLine(input, cache.parsed[i], i, matchIndex === i));
  }
  const corners = [0, 0, ui.radius.panel, ui.radius.panel];
  return col({ key: "terminal-view", w: "full", minH: 0, grow: 1, fill: "bg-weak", corners }, [
    col({ w: "full", shrink: false, corners, fill: "bg-base" }, [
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
              row(
                {
                  key: "terminal-menu",
                  role: "button",
                  label: "Terminal sessions",
                  focusable: true,
                  px: 8,
                  gap: 6,
                  h: ui.toolbarLayout.size,
                  align: "center",
                  radius: ui.radius.lg,
                  hover: "surface-hover",
                  fill: state.menu ? "surface-press" : undefined,
                  onPress: () => {
                    state.menu = !state.menu;
                    if (state.menu) live?.refreshSessions();
                  },
                },
                [
                  icon("folder", "icon-base", 14),
                  label(project?.title ?? session.cwd, "control", {
                    color: "text-strong",
                    truncate: true,
                    maxW: 100,
                  }),
                  icon("down", "icon-base", 12),
                ],
              ),
              branch && width >= 400
                ? row({ key: "terminal-branch", gap: 6, align: "center", minW: 0, grow: 1 }, [
                    icon("branch", "icon-weak", 14),
                    label(branch, "reference", { truncate: true, minW: 0 }),
                  ])
                : box({ key: "terminal-spacer", grow: 1 }),
              ui.toolbarActions([
                ui.findButton("terminal-find", "Find in terminal", find, setFind, {
                  terminalFocus: "terminal-prompt",
                }),
                iconButton({
                  key: "terminal-new",
                  title: "New terminal",
                  symbol: "plus",
                  onPress: live ? input.create : () => input.open("terminal"),
                }),
                !live || live.writable || session.status === "exited"
                  ? ui.shortcuts({ keys: ["mod+w"], within: "terminal-view", onPress: close }, [
                      iconButton({
                        key: "terminal-end",
                        title: "Close terminal",
                        symbol: "delete",
                        onPress: close,
                      }),
                    ])
                  : null,
              ]),
              state.menu ? sessionMenu(state, terminals, input) : null,
            ],
        state.renaming ? "rename-toolbar" : "surface-toolbar",
      ),
    ]),
    state.confirmEnd && live?.writable && session.status === "running" ? endDialog(state) : null,
    find ? ui.findBar(id, find, cache.plain, () => setFind(null)) : null,
    col(
      {
        key: "terminal-screen-" + id,
        w: "full",
        grow: 1,
        minH: 0,
        px: 14,
        py: 10,
        scrollY: true,
        stickBottom: !find,
      },
      [
        ...displayLines,
        prompt(state, id, live, prefix),
        !state.pending &&
        (!live || (live.writable && session.history !== undefined)) &&
        session.status === "running"
          ? box({
              key: "terminal-focus",
              w: "full",
              grow: 1,
              onPress: () => {
                focusPrompt();
                state.find = null;
              },
            })
          : null,
      ],
    ),
  ]);
};
