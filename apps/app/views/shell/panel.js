const ui = require("./view");
const { box, col, row, label, icon, iconButton, radius } = ui;
const panels = new Map();
let preferredWidth = 520;
let dragStart;

const surfaces = [
  ["Browser", "globe", "B"],
  ["Terminal", "terminal", "T"],
  ["Files", "folder", "F"],
  ["Diff", "diff", "D"],
  ["Pull request", "pull-request", "P"],
  ["Linked items", "link", "L"],
  ["Device", "phone", "M"],
  ["Side chat", "comment", "S"],
];

function state(id) {
  if (!panels.has(id)) panels.set(id, { visible: false, full: false, tabs: [], active: null });
  return panels.get(id);
}

function activate(panel, tab) {
  if (!panel.tabs.includes(tab)) panel.tabs.push(tab);
  panel.active = tab;
  panel.visible = true;
}

function toggle(panel) {
  if (panel.visible) {
    panel.visible = false;
    panel.full = false;
  } else activate(panel, panel.active ?? "picker");
}

function close(panel, tab) {
  panel.tabs.splice(panel.tabs.indexOf(tab), 1);
  if (panel.active === tab) panel.active = panel.tabs[0];
  if (!panel.active) toggle(panel);
}

function picker(panel, threadId, height) {
  function openDiff() {
    panel.tabs = panel.tabs.filter((tab) => tab !== "picker");
    activate(panel, "diff");
  }
  const list = col(
    { w: "full", maxW: 320, gap: 2 },
    surfaces.map(([title, symbol, key]) => {
      const enabled = symbol === "diff";
      const color = enabled ? "text-strong" : "text-weaker";
      const item = row(
        {
          key: "surface-" + symbol,
          h: 36,
          w: "full",
          px: 10,
          gap: 12,
          align: "center",
          radius: radius.lg,
          ...(enabled
            ? {
                role: "button",
                label: title,
                focusable: true,
                hover: "surface-hover",
                onPress: openDiff,
              }
            : {}),
        },
        [
          icon(symbol, enabled ? "icon-base" : "icon-weaker", 16),
          label(title, "body", { color, grow: 1 }),
          enabled
            ? ui.slot({ name: "git.summary", id: "summary-" + threadId, input: { threadId } })
            : null,
          row(
            { w: 20, h: 20, radius: radius.md, center: true, fill: "surface-1", shadow: "ring" },
            [label(key, "meta", { color })],
          ),
        ],
      );
      return enabled
        ? ui.shortcuts({ keys: ["d"], focus: "surface-diff", onPress: openDiff }, [item])
        : item;
    }),
  );
  return col(
    {
      key: "surface-picker",
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      align: "center",
      px: 16,
      pt: Math.min(96, Math.max(16, (height - 424) / 2)),
      pb: 16,
      gap: 16,
    },
    [label("Open a surface", "card"), list],
  );
}

function tabButton(panel, tab) {
  const active = panel.active === tab;
  const title = tab === "picker" ? "New tab" : "Diff";
  return row(
    {
      key: "tab-" + tab,
      h: ui.tabSize,
      align: "center",
      radius: radius.md,
      pr: 4,
      fill: active ? "surface-2" : undefined,
      shadow: active ? "raised" : undefined,
      hover: "surface-hover",
    },
    [
      row(
        {
          key: "panel-tab-" + tab,
          role: "button",
          label: title,
          selected: active,
          focusable: true,
          h: ui.tabSize,
          pl: 10,
          pr: 4,
          gap: 6,
          align: "center",
          onPress: () => activate(panel, tab),
        },
        [
          icon(tab === "picker" ? "grid" : "diff", active ? "icon-strong" : "icon-base", 14),
          label(title, "control", { color: active ? "text-strong" : "text-weak" }),
        ],
      ),
      iconButton({
        key: "panel-close-" + tab,
        title: "Close " + title,
        symbol: "close",
        size: 20,
        onPress: () => close(panel, tab),
      }),
    ],
  );
}

function layout(threadId, chrome, showSidebar) {
  const panel = threadId && state(threadId);
  const visible = !!panel?.visible;
  const full = visible && panel.full;
  const sidebar = showSidebar && (!visible || (!full && chrome.width >= 1080));
  const max = chrome.width - (sidebar ? 280 : 8) - 16 - 400;
  const width = Math.min(max, preferredWidth);
  const resizing = dragStart !== undefined;
  const motion = { moveFrame: true, slide: true, resizing };
  const divider =
    visible && !full
      ? ui.dragHandle(
          {
            horizontal: true,
            pitch: 1,
            onMove({ phase, steps, keyboard }) {
              dragStart ??= width;
              preferredWidth = Math.min(
                max,
                Math.max(340, dragStart - steps * (keyboard ? 16 : 1)),
              );
              if (phase !== "move") dragStart = undefined;
            },
          },
          [
            box({
              key: "panel-resize",
              label: "Resize panel",
              focusable: true,
              w: 8,
              h: "full",
              shrink: false,
              hover: "surface-hover",
            }),
          ],
        )
      : null;
  const content = visible
    ? ui.motion(
        {
          ...motion,
          key: "panel",
          exit: "slide-right:8 spring:0.3",
          w: full ? chrome.width - 16 : width,
          h: "full",
          shrink: false,
          radius: radius.panel,
          fill: "bg-base",
          shadow: "raised",
          clip: true,
          instantEntrances: true,
        },
        [
          row(
            {
              key: "panel-header",
              w: "full",
              h: 48,
              shrink: false,
              align: "center",
              pl: full ? chrome.titlebarInset + 8 : 8,
              pr: 40,
              gap: 4,
            },
            [
              row({ ...ui.track, key: "panel-tabs", align: "center", gap: 2, h: ui.control.h }, [
                ...panel.tabs.map((tab) => tabButton(panel, tab)),
                iconButton({
                  key: "panel-new",
                  title: "Open a surface",
                  symbol: "plus",
                  onPress: () => activate(panel, "picker"),
                }),
              ]),
              box({ grow: 1 }),
              iconButton({
                key: "panel-expand",
                title: full ? "Restore panel" : "Expand panel",
                symbol: full ? "restore" : "expand",
                size: 32,
                onPress: () => {
                  panel.full = !panel.full;
                },
              }),
            ],
          ),
          box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
          panel.active === "picker"
            ? picker(panel, threadId, chrome.height)
            : ui.slot({ name: "panel.right", id: "diff-" + threadId, input: { threadId } }),
        ],
      )
    : null;
  const toggleButton = panel
    ? row(
        {
          key: "panel-toggle",
          raise: true,
          pin: { right: 16, top: 14 },
          pad: 4,
          radius: radius.lg,
          fill: "bg-base",
        },
        [
          ui.shortcuts(
            {
              keys: ["mod+j", "mod+d"],
              onPress: ({ index }) => (index === 0 ? toggle(panel) : activate(panel, "diff")),
            },
            [
              iconButton({
                key: "right-panel",
                title: visible ? "Hide right panel" : "Show right panel",
                symbol: "panel",
                pressed: visible,
                onPress: () => toggle(panel),
              }),
            ],
          ),
        ],
      )
    : null;
  return {
    visible,
    full,
    sidebar,
    compact: visible && chrome.width - (sidebar ? 280 : 8) - 16 - width < 520,
    motion,
    divider,
    toggleButton,
    frame: ui.motion(
      {
        ...motion,
        key: "panel-clip",
        w: visible ? (full ? chrome.width - 16 : width) : 0,
        h: "full",
        clip: true,
        shrink: false,
      },
      [content],
    ),
  };
}

module.exports = {
  layout,
  open(id, tab) {
    activate(state(id), tab);
  },
  hide(id) {
    if (state(id).visible) toggle(state(id));
  },
  remove(id) {
    panels.delete(id);
  },
};
