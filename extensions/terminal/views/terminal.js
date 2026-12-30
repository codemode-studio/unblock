const act = require("@unblock/terminal");
const ui = require("./view");
const { col, row, box, label, iconButton, button } = ui;
const { mac } = require("./platform");

const TOOLBAR = 44;
const KEEPS = ["terminal.toggle"];
const shown = new Map();

/** What is open around a terminal: its find bar, menu and questions. */
function around(id) {
  if (!shown.has(id)) shown.set(id, { id, told: {}, revision: 0 });
  return shown.get(id);
}

function findState(state) {
  const { found, foundAt } = state.told;
  const { find } = state;
  find.result = { query: find.query.trim(), total: found ?? 0, index: foundAt ?? 0 };
  return find;
}

function startFind(state) {
  if (state.find) {
    state.find.revision++;
    return;
  }
  const find = {
    query: "",
    revision: 0,
    placeholder: "Find in terminal",
    search(text, index) {
      if (index !== undefined) {
        const { total, index: at } = find.result;
        return act(state.id, "findStep", index === (at + 1) % total);
      }
      find.query = text;
      act(state.id, "find", text);
    },
  };
  state.find = find;
}

function endFind(state) {
  state.find = null;
  act(state.id, "find", "");
  act(state.id, "focus");
}

function menu(state, { anchor, key }, dismiss, items) {
  const run = (fn) => () => {
    dismiss();
    fn();
  };
  return ui.anchored({ anchor, side: "bottom", align: "start", gap: 4, onDismiss: dismiss }, [
    ui.menu({ key, width: 232, label: "Terminal" }, items(run)),
  ]);
}

function contextMenu(state) {
  const dismiss = () => {
    state.menuAt = null;
  };
  const item = (name, title, disabled) => (run) =>
    ui.menuItem({
      key: "terminal-" + name,
      title,
      disabled,
      onPress: run(() => act(state.id, name)),
    });
  const items = [
    item("copy", "Copy", !state.told.selected),
    item("paste", "Paste", state.told.role !== "controller"),
    item("selectAll", "Select all"),
    item("clear", "Clear", state.told.role !== "controller"),
  ];
  return [
    box({
      key: "terminal-menu-at",
      pin: { left: state.menuAt.x, top: state.menuAt.y },
      w: 1,
      h: 1,
    }),
    menu(state, { anchor: "terminal-menu-at", key: "terminal-actions" }, dismiss, (run) =>
      items.map((each) => each(run)),
    ),
  ];
}

function pasteDialog(state) {
  const { paste, pasteLines } = state.told;
  const answer = (send) => () => {
    delete state.told.paste;
    act(state.id, "answerPaste", send);
  };
  const rest = pasteLines - paste.length;
  return ui.confirmDialog(
    {
      key: "terminal-paste-dialog",
      width: 480,
      title: pasteLines === 1 ? "Paste this command?" : `Paste ${pasteLines} lines?`,
      message: "The shell runs each line as it arrives.",
      confirmTitle: "Paste",
      danger: false,
      onCancel: answer(false),
      onConfirm: answer(true),
    },
    [
      col({ w: "full", pad: 10, radius: ui.radius.lg, fill: "bg-weak", clip: true }, [
        ...paste.map((line, index) =>
          label(line || " ", "code", { key: "terminal-paste-" + index, truncate: true }),
        ),
        rest > 0 ? label(`${rest} more`, "control", { color: "text-weak" }) : null,
      ]),
    ],
  );
}

function endDialog(state, { keep, end }) {
  const answer = (then) => () => {
    keep();
    then();
  };
  return ui.confirmDialog({
    key: "terminal-end-dialog",
    title: "Close terminal?",
    message: "This stops the shell and any commands running in it.",
    cancelKey: "terminal-end-cancel",
    confirmKey: "terminal-end-confirm",
    confirmTitle: "Close terminal",
    confirmSymbol: null,
    onCancel: answer(() => act(state.id, "focus")),
    onConfirm: answer(end),
  });
}

const over = (children) =>
  row(
    {
      key: "terminal-notice",
      pin: { left: 0, right: 0, bottom: 12 },
      justify: "center",
      enter: "none",
      exit: "none",
    },
    [
      row(
        {
          align: "center",
          gap: 10,
          pad: 6,
          pl: 12,
          radius: ui.radius.panel,
          fill: "surface-floating",
          shadow: "floating",
        },
        children,
      ),
    ],
  );

/** What stands in the way of typing, over the bottom of the screen. */
function notice(state, input) {
  const { status, role, exitCode } = state.told;
  if (status === "exited")
    return over([
      label(exitCode ? `Session ended with code ${exitCode}` : "Session ended", "control"),
      button({
        key: "terminal-restart",
        title: "New terminal",
        compact: true,
        onPress: input.restart,
      }),
    ]);
  if (status === "away") return over([label("Reconnecting", "control", { pr: 6 })]);
  if (status === "live" && (role === "occupied" || role === "free"))
    return over([
      label(role === "occupied" ? "In use elsewhere" : "Watching", "control"),
      button({
        key: "terminal-control",
        title: "Take control",
        compact: true,
        onPress: () => act(state.id, "control"),
      }),
    ]);
  return null;
}

function tools(state, input) {
  const finding = state.find;
  return [
    box({ key: "terminal-spacer", grow: 1 }),
    ui.shortcuts(
      {
        keys: mac ? ["mod+w"] : ["mod+shift+w"],
        within: "terminal-view",
        onPress: input.close,
      },
      [
        ui.shortcuts(
          {
            commands: ["chat.find"],
            context: { terminalFocus: "terminal-screen-" + state.id },
            onPress: () => startFind(state),
          },
          [
            iconButton({
              key: "terminal-find",
              title: "Find in terminal",
              symbol: "find",
              pressed: !!finding,
              onPress: () => (finding ? endFind(state) : startFind(state)),
            }),
          ],
        ),
      ],
    ),
  ];
}

/**
 * A terminal and the bar over it. `source` is what the surface shows: the calls of a live one, or
 * the text of a recorded one.
 */
function view(input) {
  const state = around(input.id);
  const { told } = state;
  const height = Math.max(1, input.height - TOOLBAR);
  const frame = { w: "full", minH: 0, grow: 1, fill: "bg-base", enter: "none", exit: "none" };
  return col({ key: "terminal-view", ...frame }, [
    ui.toolbar(tools(state, input)),
    input.ending && told.status !== "exited" ? endDialog(state, input) : null,
    told.paste ? pasteDialog(state) : null,
    col({ key: "terminal-body", w: "full", h: height, shrink: false }, [
      ui.terminalSurface({
        ...input.source,
        id: input.id,
        cwd: input.cwd ?? "",
        browser: input.browser !== false,
        keeps: KEEPS,
        autoFocus: input.typing !== false,
        label: input.name || "Terminal",
        width: input.width,
        height,
        onState: (next) => {
          state.told = next;
          input.onState?.(next);
        },
        onLink: input.follow,
        onFind: () => startFind(state),
        onMenu: ({ x, y }) => {
          state.menuAt = { x, y };
        },
      }),
      state.find
        ? col({ key: "terminal-find-bar", pin: { right: 12, top: 8 } }, [
            ui.findBar(state.id, findState(state), null, () => endFind(state)),
          ])
        : null,
      ...(state.menuAt ? contextMenu(state) : []),
      notice(state, input),
    ]),
  ]);
}

module.exports = { view, around, forget: (id) => shown.delete(id) };
