const ui = require("./view");
const app = require("./app");
const examples = require("./examples");
const { row, col, box, label, icon, radius } = ui;

const shared = "apps/app/views/view.js";
const thread = "extensions/threads/views/";
const pages = [
  [
    "Controls",
    "Buttons",
    "plus",
    "primary neutral quiet ghost destructive delete compact icon disabled",
    examples.buttons,
  ],
  ["Controls", "Tabs", "panel", "segments effort selected radio", examples.tabs],
  [
    "Controls",
    "Text fields",
    "rename",
    "search input textarea multiline error submit",
    examples.fields,
  ],
  [
    "Controls",
    "Dialogs & popovers",
    "details",
    "modal dialog confirm popover sheet footer header",
    examples.dialogs,
  ],
  [
    "Controls",
    "Forms, cards & chips",
    "grid",
    "select dropdown switch card divider chip tag badge empty state setting row",
    examples.formsAndCards,
  ],
  [
    "Controls",
    "Menus",
    "more",
    "dropdown popover divider submenu select check warning disabled",
    examples.menus,
  ],
  ["Controls", "Shortcuts", "terminal", "keys keyboard keybindings chord", examples.shortcuts],
  ["Identity", "Project tiles", "folder", "image monogram emoji icon", examples.projects],
  ["Identity", "Spaces & bots", "agent", "avatar working attention stack", examples.identities],
  [
    "Identity",
    "Status & badges",
    "attention",
    "provider logo count notification states",
    examples.status,
  ],
  [
    "Patterns",
    "Rows & groups",
    "group",
    "disclosure selection list hover thread tile",
    examples.rows,
  ],
  [
    "Patterns",
    "Sidebar",
    "sidebar",
    "projects status grouping preview bots spaces stack",
    null,
    "apps/app/views/shell/sidebar.js",
    "Inbox",
  ],
  [
    "Patterns",
    "Composer",
    "compose",
    "model presets picker reorder effort mode access draft worktree",
    null,
    thread + "pickers.js",
    "new",
  ],
  [
    "Patterns",
    "Composer dock",
    "queue",
    "reply quote side chat dismiss",
    examples.composerDock,
    thread + "dock.js",
  ],
  [
    "Patterns",
    "Thread island",
    "working",
    "island pill working approval question queue usage limit error attachment recovery scroll to end",
    examples.threadIsland,
    thread + "island.js",
  ],
  [
    "Patterns",
    "Right panel",
    "panel",
    "surface picker diff review resize tabs files tree code markdown image terminal browser pull request checks linked issues",
    null,
    "apps/app/views/shell/panel.js",
    "thread-003",
  ],
  [
    "Patterns",
    "Threads",
    "details",
    "timeline message header tools preview snooze delete confirmation dialog handoff rename details submenu",
    null,
    thread + "thread.js",
    "thread-003",
  ],
  [
    "Patterns",
    "Requests",
    "ask",
    "approval question input choice decision",
    null,
    thread + "request.js",
    "thread-001",
  ],
  ["Foundations", "Typography", "rename", "type scale text labels mono rich", examples.typography],
  [
    "Foundations",
    "Colors",
    "context",
    "palette tokens theme surfaces foreground",
    examples.colors,
    "extensions/themes/src/dark.ts",
  ],
  [
    "Foundations",
    "Radius & elevation",
    "group",
    "shadow border floating raised ring overlay track input primary",
    examples.surfaces,
  ],
  ["Foundations", "Icons", "hash", "symbols glyphs svg", examples.icons, "apps/app/src/icons.rs"],
].map(([group, title, symbol, keywords, draw, path = shared, start]) => ({
  group,
  title,
  symbol,
  draw,
  path,
  start,
  key: "docs-" + title.toLowerCase().replace(/[^a-z]+/g, "-"),
  search: [title, keywords, group].join(" ").toLowerCase(),
}));

let current = pages[0];
let query = "";
let data;

function open(page) {
  current = page;
  if (page.start) {
    app.select(page.start, page.start === "Inbox");
    if (page.title === "Right panel") app.openPanel(page.start, "picker");
  }
}

function navigation(chrome) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  const matches = pages.filter((page) => terms.every((term) => page.search.includes(term)));
  const items = [];
  let group;
  for (const page of matches) {
    if (group !== page.group) {
      group = page.group;
      items.push(
        row({ w: "full", pl: 10, pt: items.length ? 16 : 4, pb: 6, shrink: false }, [
          label(group, "section", { key: "category-" + group }),
        ]),
      );
    }
    const selected = current === page;
    items.push(
      ui.item(page.key, page.title, selected, () => open(page), [
        icon(page.symbol, selected ? "text-strong" : "icon-base", 15, "grid", undefined, selected),
        label(page.title, "body", {
          color: selected ? "text-strong" : "text-weak",
          weight: selected ? 500 : 400,
        }),
      ]),
    );
  }
  return col({ w: 222, h: "full", shrink: false, px: 12, gap: 8 }, [
    ui.windowDrag([
      row({ w: "full", h: 48, align: "center", shrink: false, gap: 8 }, [
        box({ w: chrome.titlebarInset || 2 }),
        label("Components", "card"),
      ]),
    ]),
    row(
      {
        w: "full",
        shrink: false,
        h: 32,
        px: 10,
        gap: 8,
        radius: radius.lg,
        align: "center",
        fill: "bg-base",
        shadow: "input",
      },
      [
        icon("search", "icon-weak", 14),
        col({ grow: 1, minW: 0 }, [
          ui.textField({
            id: "component-search",
            placeholder: "Find a component",
            downTo: matches[0]?.key,
            onChange: ({ text }) => {
              query = text;
            },
            onSubmit: () => {
              if (matches.length) open(matches[0]);
              query = "";
            },
          }),
        ]),
      ],
    ),
    col(
      { w: "full", grow: 1, minH: 0, scrollY: true, gap: 2, pb: 16 },
      items.length ? items : [label("No components found", "control", { pl: 10, pt: 8 })],
    ),
  ]);
}

function pattern(view, chrome) {
  const variants = {
    Threads: [
      ["thread-003", "Review"],
      ["thread-006", "Tools"],
      ["thread-007", "Working"],
    ],
    Requests: [
      ["thread-001", "Approval"],
      ["thread-002", "Question"],
    ],
    Composer: [
      ["new", "New thread"],
      ["thread-004", "Reply"],
    ],
  }[current.title];
  const controls = variants
    ? ui.segments(
        variants.map(([key, title]) => ({ key: "sample-" + key, title })),
        "sample-" + app.selection,
        (key) => app.select(key.slice(7)),
      )
    : null;
  const hint = {
    Sidebar: "Hover a thread to preview it. Use the group menu to manage its threads.",
    Composer: "Open the model picker to edit presets, effort and mode.",
    "Right panel": "Open a surface, scroll the tab strip or drag the divider to resize.",
    Threads: "Open thread options or expand a group of completed tools.",
    Requests: "Answer the request. Relaunch the catalog to reset the fixtures.",
  }[current.title];
  return col({ w: "full", grow: 1, minH: 0 }, [
    row({ w: "full", px: 20, h: 60, align: "center", gap: 14, shrink: false }, [
      controls,
      label(hint, "control", { key: "pattern-hint", grow: 1, wrap: true }),
    ]),
    col({ w: "full", grow: 1, minH: 0, clip: true }, [
      app.render(view, {
        ...chrome,
        width: chrome.width - 230,
        titlebarInset: 0,
        height: chrome.height - 125,
      }),
    ]),
  ]);
}

module.exports = {
  ...app,
  initialize(snapshot, providers, bots, spaces, now, previews) {
    app.initialize(snapshot, providers, bots, spaces, now, previews);
    data = { ...snapshot, providers, bots: bots.bots, spaces: spaces.spaces };
  },
  render(view, chrome) {
    return row({ w: "full", h: "full", py: 8, pr: 8, fill: "bg-weak" }, [
      navigation(chrome),
      col(
        {
          grow: 1,
          minW: 0,
          h: "full",
          fill: "bg-base",
          shadow: "raised",
          radius: radius.panel,
        },
        [
          row({ w: "full", h: 48, pl: 20, pr: 12, gap: 8, shrink: false, align: "center" }, [
            ui.windowDrag([
              row({ grow: 1, minW: 0, gap: 10, align: "center", h: 48 }, [
                label(current.group, "control"),
                label("/", "control", { color: "text-weaker" }),
                label(current.title, "card", { shrink: false }),
                box({ grow: 1 }),
                label(current.path, "reference", { truncate: true }),
              ]),
            ]),
            examples.copy("copy-path", "Copy source path", current.path),
          ]),
          box({ w: "full", h: 1, shrink: false, fill: "border-weak" }),
          current.draw
            ? col(
                {
                  key: "body-" + current.key,
                  w: "full",
                  grow: 1,
                  minH: 0,
                  scrollY: true,
                  align: "center",
                  pad: 28,
                },
                [col({ w: "full", maxW: 840, shrink: false, gap: 24, pb: 24 }, current.draw(data))],
              )
            : pattern(view, chrome),
        ],
      ),
    ]);
  },
};
