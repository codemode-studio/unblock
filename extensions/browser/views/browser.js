const ui = require("./view");
const { label, col, row, box, icon, iconButton, radius, tooltip } = ui;
const tabs = new Map();

function addressBar(state, url, go, normalizeLocally) {
  const edit = () => {
    state.editing = true;
  };
  const cancel = () => {
    state.editing = false;
  };
  const size = {
    grow: 1,
    minW: 0,
    h: ui.toolbarLayout.size,
    px: 10,
    align: "center",
    gap: 8,
    fill: "bg-base",
    shadow: "input",
    radius: radius.lg,
    clip: true,
  };
  if (state.editing)
    return ui.input({
      key: "browser-edit",
      id: "browser-url",
      name: "Address",
      mono: true,
      placeholder: "Enter URL",
      autoFocus: true,
      selectAll: true,
      transient: true,
      initial: url ?? "",
      w: undefined,
      grow: 1,
      minW: 0,
      compact: true,
      trailing: iconButton({
        key: "browser-cancel",
        title: "Cancel",
        symbol: "close",
        size: 20,
        onPress: cancel,
      }),
      onSubmit: ({ text }) => {
        const value = text.trim();
        state.editing = false;
        go(normalizeLocally && !/^[a-z]+:\/\//i.test(value) ? "http://" + value : value);
      },
      onSubmitBlank: cancel,
      onEscape: cancel,
    });
  return tooltip({ text: url || "Edit address", side: "bottom" }, [
    row(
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
    ),
  ]);
}

function agentBadge() {
  return tooltip({ text: "Opened by the agent", side: "bottom" }, [
    row(
      {
        key: "browser-agent",
        label: "Opened by the agent",
        w: ui.toolbarLayout.size,
        h: ui.toolbarLayout.size,
        shrink: false,
        center: true,
      },
      [icon("agent", "text-interactive", 15)],
    ),
  ]);
}

function renderLive(input) {
  const { tab, threadId, width, height, browser } = input;
  const key = threadId + "-" + tab.id;
  if (!tabs.has(key)) tabs.set(key, { editing: false });
  const state = tabs.get(key);
  const current = browser.tab;
  const url = current?.url ?? null;
  const canGoBack = !!current?.canGoBack;
  const canGoForward = !!current?.canGoForward;
  const pageHeight = Math.max(120, Math.round((height || 480) - 44 - (browser.error ? 44 : 0)));
  const pageWidth = Math.max(240, Math.round(width || 520));

  return col({ key: "browser-view", w: "full", grow: 1, minH: 0 }, [
    ui.toolbar([
      ui.toolbarActions([
        iconButton({
          key: "browser-back",
          title: "Back",
          symbol: "left",
          color: canGoBack ? "icon-base" : "icon-weaker",
          onPress: canGoBack ? browser.back : undefined,
        }),
        iconButton({
          key: "browser-forward",
          title: "Forward",
          symbol: "forward",
          color: canGoForward ? "icon-base" : "icon-weaker",
          onPress: canGoForward ? browser.forward : undefined,
        }),
        ui.shortcuts(
          {
            commands: ["preview.focusUrl", "preview.refresh"],
            context: { previewFocus: "browser-view" },
            onPress: ({ command }) => {
              if (command === "preview.focusUrl") state.editing = true;
              else if (url) browser.reload();
            },
          },
          [
            iconButton({
              key: "browser-reload",
              title: "Reload",
              symbol: "reload",
              color: url ? "icon-base" : "icon-weaker",
              onPress: url ? browser.reload : undefined,
            }),
          ],
        ),
      ]),
      addressBar(state, url, browser.go, false),
      current?.openedBy === "agent" ? agentBadge() : null,
      iconButton({
        key: "browser-terminal",
        title: "New terminal",
        symbol: "terminal",
        onPress: () => input.open("terminal"),
      }),
    ]),
    browser.error
      ? box({ w: "full", px: 12, py: 8, shrink: false }, [
          ui.feedback("browser-error", browser.error, {
            dismiss: browser.clearError,
          }),
        ])
      : null,
    box(
      {
        key: "browser-page-" + (current?.tabId ?? key),
        w: "full",
        minH: 0,
        grow: 1,
        clip: true,
      },
      [
        url
          ? ui.webSurface({
              id: "browser-" + threadId + "-" + current.tabId,
              kind: "browser",
              src: url,
              title: current.title || "Browser",
              revision: current.revision,
              width: pageWidth,
              height: pageHeight,
              open: true,
              onState: (report) => browser.reportState(current, report),
            })
          : col({ w: "full", grow: 1, minH: 0, center: true, gap: 12 }, [
              icon("globe", "icon-weak", 24),
              label("Open a preview URL", "card"),
              ui.button({
                key: "browser-open",
                title: "Enter URL",
                compact: true,
                onPress: () => {
                  state.editing = true;
                },
              }),
            ]),
      ],
    ),
  ]);
}

module.exports = (input) => {
  if (input.browser) return renderLive(input);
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
      addressBar(state, url, go, true),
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
              compact: true,
              onPress: () => {
                state.editing = true;
              },
            }),
          ]),
      ],
    ),
  ]);
};
