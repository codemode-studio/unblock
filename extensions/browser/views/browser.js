const ui = require("./view");
const { label, col, row, box, icon, iconButton, radius } = ui;
const tabs = new Map();

function addressBar(state, go) {
  const url = state.history[state.index];
  const edit = () => {
    state.editing = true;
  };
  const cancel = () => {
    state.editing = false;
  };
  const size = {
    grow: 1,
    minW: 0,
    h: 32,
    px: 10,
    align: "center",
    gap: 8,
    fill: "bg-base",
    shadow: "input",
    radius: radius.lg,
  };
  if (state.editing)
    return row({ ...size, key: "browser-edit" }, [
      col({ grow: 1, minW: 0 }, [
        ui.textField({
          id: "browser-url",
          name: "Address",
          mono: true,
          placeholder: "Enter URL",
          autoFocus: true,
          selectAll: true,
          transient: true,
          initial: url ?? "",
          onSubmit: ({ text }) => {
            const value = text.trim();
            go(/^[a-z]+:\/\//i.test(value) ? value : "http://" + value);
          },
          onSubmitBlank: cancel,
          onEscape: cancel,
        }),
      ]),
      iconButton({
        key: "browser-cancel",
        title: "Cancel",
        symbol: "close",
        size: 20,
        onPress: cancel,
      }),
    ]);
  return row(
    {
      ...size,
      key: "browser-address",
      focusable: true,
      role: "button",
      label: "Edit address",
      onPress: edit,
    },
    [
      icon(url?.startsWith("https://") ? "lock" : "globe", "icon-weak", 13),
      label(url ? url.replace(/^https?:\/\//, "").replace(/\/$/, "") : "Enter URL", "reference", {
        grow: 1,
        minW: 0,
        truncate: true,
        color: url ? "text-weak" : "text-weaker",
      }),
    ],
  );
}

module.exports = (input) => {
  const { tab, threadId, width, height } = input;
  const key = threadId + "-" + tab.id;
  if (!tabs.has(key)) tabs.set(key, { history: [tab.url], index: 0, revision: 0, page: {} });
  const state = tabs.get(key);
  const url = state.history[state.index];
  function load(index) {
    state.index = index;
    state.page = {};
    state.revision++;
    state.editing = false;
    const current = state.history[index];
    input.title(current?.split("/")[2] || "Browser");
  }
  function go(target) {
    if (target === url) return load(state.index);
    state.history.splice(state.index + 1, Infinity, target);
    load(state.index + 1);
  }
  const reload = () => load(state.index);
  const page = url && input.page({ url, state: state.page, go, width, height: height - 44 });
  return col({ key: "browser-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.toolbarActions([
        iconButton({
          key: "browser-back",
          title: "Back",
          symbol: "left",
          color: state.index ? "icon-base" : "icon-weaker",
          onPress: state.index ? () => load(state.index - 1) : undefined,
        }),
        iconButton({
          key: "browser-forward",
          title: "Forward",
          symbol: "forward",
          color: state.index + 1 < state.history.length ? "icon-base" : "icon-weaker",
          onPress: state.index + 1 < state.history.length ? () => load(state.index + 1) : undefined,
        }),
        ui.shortcuts(
          {
            commands: ["preview.focusUrl", "preview.refresh"],
            context: { previewFocus: "browser-view" },
            onPress: ({ command }) => {
              if (command === "preview.focusUrl") state.editing = true;
              else if (url) reload();
            },
          },
          [
            iconButton({
              key: "browser-reload",
              title: "Reload",
              symbol: "reload",
              onPress: url ? reload : undefined,
            }),
          ],
        ),
      ]),
      addressBar(state, go),
      iconButton({
        key: "browser-terminal",
        title: "New terminal",
        symbol: "terminal",
        onPress: () => input.open("terminal"),
      }),
    ]),
    box(
      {
        key: "browser-page-" + state.revision + "-" + key,
        w: "full",
        minH: 0,
        grow: 1,
        clip: true,
      },
      [
        page ||
          col({ w: "full", grow: 1, minH: 0, center: true, gap: 12 }, [
            icon("globe", "icon-weak", 24),
            label(url ? "Preview unavailable" : "Open a preview URL", "card"),
            url ? label(url, "reference", { wrap: true, px: 16, selectable: true }) : null,
            ui.button({
              key: "browser-open",
              title: url ? "Change URL" : "Enter URL",
              onPress: () => {
                state.editing = true;
              },
            }),
          ]),
      ],
    ),
  ]);
};
