const ui = require("./view");
const { theme, icons: glyphs } = require("./tokens");
const dock = require("./dock");
const { island, spinner } = require("./island");
const { row, col, box, label, icon, radius } = ui;

function copy(key, title, text) {
  return ui.copyText({ text }, [ui.iconButton({ key, title, symbol: "copy", onPress() {} })]);
}

function intro(title, description) {
  return col({ w: "full", gap: 6 }, [
    label(title, "title"),
    label(description, "body", { color: "text-weak", wrap: true }),
  ]);
}

function strip(children, gap = 12) {
  return row({ w: "full", align: "center", gap }, children);
}

function panel(children) {
  return ui.card({ padded: true }, children);
}

function section(name, children) {
  return col({ w: "full", gap: 10, shrink: false }, [
    ui.sectionHeading({ title: name, variant: "settings" }),
    ...children,
  ]);
}

function variant(name, detail, children) {
  return row({ w: "full", gap: 18, align: "center", minH: 42, shrink: false }, [
    col({ grow: 1, minW: 0, gap: 3 }, [
      label(name, "body", { weight: 500, wrap: true }),
      detail ? label(detail, "meta", { wrap: true, color: "text-weak" }) : null,
    ]),
    ...children,
  ]);
}

function code(text) {
  return row(
    { w: "full", px: 12, py: 8, gap: 12, align: "center", fill: "bg-weak", radius: radius.lg },
    [
      label(text, "reference", { color: "text-weak", grow: 1, wrap: true }),
      copy("copy-example", "Copy example", text),
    ],
  );
}

function choices(key, values, selected, change) {
  return ui.segments(
    values.map((title) => ({ key: key + "-" + title.toLowerCase(), title })),
    key + "-" + selected.toLowerCase(),
    (id) => change(values.find((v) => id === key + "-" + v.toLowerCase())),
  );
}

const actions = [
  ["Primary", "Create or complete the main action.", { title: "Save changes", primary: true }],
  ["Neutral", "Secondary actions with a visible surface.", { title: "Cancel" }],
  [
    "Quiet",
    "Low emphasis, with a highlight on hover.",
    { title: "Reset to defaults", quiet: true },
  ],
  [
    "Destructive",
    "Red foreground on a transparent surface.",
    { title: "Delete script", danger: true },
  ],
  [
    "Icon only",
    "Keep an accessible label on the 32px target.",
    { title: "Delete preset", symbol: "delete", danger: true },
  ],
  ["Compact", "Use in dense toolbars and popovers.", { title: "Merge", compact: true }],
];
let active = "Primary";
let synced = Date.now() - 5 * 60_000;
let filtersOpen = false;
let presses = 0;
let compact = false;
let disabled = false;
let pinned = false;
function buttons() {
  const props = { ...actions.find(([name]) => name === active)[2], compact };
  const entries = Object.entries(props)
    .filter(([, v]) => v)
    .map(([k, v]) => k + ": " + JSON.stringify(v));
  if (!disabled) entries.push("onPress");
  const snippet = 'ui.button({ key: "action", ' + entries.join(", ") + " })";
  return [
    intro("Buttons", "Choose a variant below, then adjust its size and state."),
    panel([
      strip([
        choices(
          "density",
          ["Regular", "Compact"],
          compact ? "Compact" : "Regular",
          (v) => (compact = v === "Compact"),
        ),
        choices(
          "state",
          ["Enabled", "Disabled"],
          disabled ? "Disabled" : "Enabled",
          (v) => (disabled = v === "Disabled"),
        ),
        box({ grow: 1 }),
        presses ? label("Pressed " + presses + "×", "control", { key: "press-count" }) : null,
        ui.button({
          key: "playground-button",
          ...props,
          onPress: disabled ? undefined : () => presses++,
        }),
      ]),
      code(snippet),
    ]),
    section("Variants", [
      ...actions.map(([name, detail, options], i) =>
        variant(name, detail, [
          ui.button({
            key: "example-button-" + i,
            ...options,
            onPress: () => {
              presses = 0;
              compact = !!options.compact;
              disabled = false;
              active = name;
            },
          }),
        ]),
      ),
      variant("Disabled", "Omit onPress when the action is unavailable.", [
        ui.button({ key: "disabled-example", title: "Add preset" }),
      ]),
    ]),
    section("Page header", [
      variant("Sync status", "Refresh comes before the page’s other actions.", [
        ui.syncStatus({
          key: "example-sync",
          syncedAt: synced,
          onRefresh: () => {
            synced = Date.now();
          },
        }),
      ]),
      variant("Opens a menu", "The chevron says so, and the fill holds while it is open.", [
        ui.button({
          key: "example-menu-button",
          title: "Filters",
          symbol: "filter",
          showTitle: true,
          count: 2,
          trailingSymbol: "down",
          open: filtersOpen,
          onPress: () => {
            filtersOpen = !filtersOpen;
          },
        }),
      ]),
    ]),
    section("Toolbar", [
      variant("Icon button", "28px buttons, 4px apart. A pressed state stays visible.", [
        ui.toolbarActions([
          ui.iconButton({
            key: "pin-example",
            symbol: "pin",
            title: pinned ? "Unpin" : "Pin",
            pressed: pinned,
            onPress: () => {
              pinned = !pinned;
            },
          }),
          ui.iconButton({
            key: "more-example",
            symbol: "more",
            title: "More options",
            onPress: () => {
              more = !more;
            },
          }),
        ]),
        more
          ? popup(
              "more-example",
              [
                ui.menuItem({
                  key: "pin-menu",
                  symbol: "pin",
                  title: pinned ? "Unpin" : "Pin",
                  onPress() {
                    pinned = !pinned;
                    more = false;
                  },
                }),
              ],
              () => (more = false),
            )
          : null,
      ]),
    ]),
  ];
}

let grouping = "Status";
let effort = "High";
let side = "Bottom";
function tabs() {
  const levels = ["Low", "Medium", "High", "Extra High", "Max"];
  return [
    intro(
      "Tabs",
      "The selected face is " + ui.tabSize + "px high inside a " + ui.control.h + "px track.",
    ),
    panel([
      variant("Group threads", null, [
        choices("group", ["Status", "Project"], grouping, (v) => (grouping = v)),
      ]),
      variant("Open terminal", null, [
        choices("side", ["Bottom", "Side"], side, (v) => (side = v)),
      ]),
      label("Effort", "body"),
      ui.segments(
        levels.map((title) => ({ key: title, title })),
        effort,
        (v) => (effort = v),
        "effort-example",
      ),
    ]),
    section("Selected values", [
      variant("Grouping", null, [label(grouping)]),
      variant("Terminal", null, [label(side)]),
      variant("Effort", null, [label(effort)]),
    ]),
    code(
      'ui.segments([{ key: "status", title: "Status" }, { key: "project", title: "Project" }], "' +
        grouping.toLowerCase() +
        '", onChange)',
    ),
  ];
}

let submitted = "";
let filter = "";
let invalidRef = "999";
let steps = 2;
let stepsVersion = 0;
const chosenDay = { year: 2026, month: 11, day: 17 };
let picked = chosenDay;
let calendar = { cursor: chosenDay, focused: false };
function fields({ projects }) {
  return [
    intro(
      "Text fields",
      "ui.input and ui.textarea set role='textbox' so clicking anywhere inside focuses the field.",
    ),
    section("Single-line input", [
      panel([
        ui.input({
          id: "filter-projects",
          symbol: "search",
          placeholder: "Filter projects",
          onChange: ({ text }) => (filter = text),
          initial: filter,
          transient: true,
        }),
        ...projects
          .filter((p) => p.title.toLowerCase().includes(filter.trim().toLowerCase()))
          .map((p) => strip([ui.tile(p), label(p.title)])),
        projects.some((p) => p.title.toLowerCase().includes(filter.trim().toLowerCase()))
          ? null
          : ui.emptyState({ symbol: "find", title: "No matching projects", grow: 0 }),
      ]),
    ]),
    section("Multiline textarea", [
      panel([
        ui.textarea({
          id: "example-message",
          name: "Message",
          minH: 110,
          maxLines: 6,
          placeholder: "Click anywhere in this area to type",
          onSubmit: ({ text }) => (submitted = text),
        }),
        strip([
          label(submitted, "control", { grow: 1, wrap: true }),
          ui.submitField({ field: "example-message" }, [
            ui.button({ key: "submit-example", title: "Send", primary: true, onPress() {} }),
          ]),
        ]),
      ]),
    ]),
    section("Validation error", [
      panel([
        ui.input({
          id: "example-error-input",
          name: "Issue reference",
          symbol: "link",
          mono: true,
          initial: invalidRef,
          transient: true,
          error: invalidRef.trim() ? "GitHub could not find the requested issue." : null,
          onChange: ({ text }) => (invalidRef = text),
        }),
      ]),
    ]),
    section("Number and date", [
      panel([
        strip([
          ui.stepper({
            key: "example-stepper",
            name: "Hours",
            w: 120,
            initial: String(steps),
            value: String(steps),
            valueVersion: stepsVersion,
            less: steps > 1,
            more: true,
            onChange: ({ text }) => (steps = Number(text) || steps),
            onStep(by) {
              steps = Math.max(1, steps + by);
              stepsVersion++;
            },
          }),
        ]),
        strip([
          ui.calendar({
            key: "example-calendar",
            selected: picked,
            today: { year: 2026, month: 11, day: 15 },
            min: { year: 2026, month: 11, day: 15 },
            ...calendar,
            onCursor: (cursor, focused) => (calendar = { cursor, focused }),
            onSelect: (day) => (picked = day),
          }),
        ]),
      ]),
    ]),
    code(
      'ui.textarea({ id: "instructions", minH: 110, maxLines: 6, placeholder: "Write instructions" })',
    ),
  ];
}

let dialogKind = null;
let dialogDraft = "";
let dialogPopoverOpen = false;
let selectOpen = false;
let selectValue = "auto-accept-edits";
let formEnabled = true;

function dialogs() {
  const close = () => {
    dialogKind = null;
  };
  return [
    intro(
      "Dialogs & popovers",
      "Every modal uses ui.dialog (or ui.confirmDialog) on surface-floating with consistent headers, dividers, and dialogActions footers.",
    ),
    panel([
      variant("Form dialog", "Structured header, hairline dividers, and right-aligned actions.", [
        ui.button({
          key: "open-form-dialog",
          title: "Open dialog",
          primary: true,
          onPress: () => {
            dialogKind = "form";
          },
        }),
      ]),
      ui.divider(),
      variant("Confirmation dialog", "Uses the exact same dialog header, divider, and footer.", [
        ui.button({
          key: "open-confirm-dialog",
          title: "Delete item",
          danger: true,
          onPress: () => {
            dialogKind = "confirm";
          },
        }),
      ]),
      ui.divider(),
      variant("Anchored popover", "Floating panel anchored to a trigger control.", [
        ui.button({
          key: "open-popover-example",
          title: "Open popover",
          onPress: () => {
            dialogPopoverOpen = !dialogPopoverOpen;
          },
        }),
        dialogPopoverOpen
          ? ui.popover(
              {
                key: "example-popover",
                anchor: "open-popover-example",
                width: 260,
                label: "Details popover",
                onDismiss: () => {
                  dialogPopoverOpen = false;
                },
              },
              [
                label("Floating popover", "card"),
                label(
                  "Anchored cleanly to its trigger with consistent floating elevation.",
                  "meta",
                  {
                    wrap: true,
                  },
                ),
              ],
            )
          : null,
      ]),
    ]),
    code(
      'ui.dialog({ key: "link-item", title: "Link item", onDismiss, submit: { title: "Link item", onPress: link } }, [body])',
    ),
    dialogKind === "form"
      ? ui.dialog(
          {
            key: "example-form-dialog",
            title: "Link item",
            width: 440,
            focusReturn: "open-form-dialog",
            onDismiss: close,
            cancelKey: "example-dialog-cancel",
            submit: {
              key: "example-dialog-submit",
              title: "Link item",
              disabled: !dialogDraft.trim(),
              onPress: close,
            },
          },
          [
            ui.input({
              id: "example-dialog-input",
              symbol: "link",
              mono: true,
              autoFocus: true,
              transient: true,
              initial: dialogDraft,
              placeholder: "URL, #42, or MON-42",
              onChange: ({ text }) => {
                dialogDraft = text;
              },
              onEscape: close,
            }),
          ],
        )
      : null,
    dialogKind === "confirm"
      ? ui.confirmDialog({
          key: "example-confirm-dialog",
          title: "Delete thread?",
          message: "This removes the conversation and its local worktree.",
          focusReturn: "open-confirm-dialog",
          onCancel: close,
          onConfirm: close,
        })
      : null,
  ];
}

function formsAndCards() {
  const accessOptions = [
    { value: "approval-required", title: "Ask for approval", symbol: "ask" },
    { value: "auto-accept-edits", title: "Accept edits", symbol: "accept-edits" },
    { value: "auto", title: "Approve for me", symbol: "access" },
    { value: "full-access", title: "Full access", symbol: "full-access", warning: true },
  ];
  return [
    intro(
      "Forms, cards & chips",
      "Shared layout primitives for settings rows, selects, cards, dividers, chips, and empty states.",
    ),
    section("Form & setting rows", [
      panel([
        ui.settingRow(
          {
            title: "Permissions",
            detail: "Default access level for new runs.",
          },
          [
            ui.select({
              key: "example-select",
              title: "Permissions",
              open: selectOpen,
              value: selectValue,
              options: accessOptions,
              onOpen: () => {
                selectOpen = true;
              },
              onDismiss: () => {
                selectOpen = false;
              },
              onSelect: (next) => {
                selectValue = next;
              },
            }),
          ],
        ),
        ui.divider(),
        ui.settingRow(
          {
            title: "Daily memory",
            detail: "Consolidate conversations into durable notes.",
          },
          [
            ui.settingsSwitch({
              key: "example-form-switch",
              title: "Daily memory",
              checked: formEnabled,
              onPress: () => {
                formEnabled = !formEnabled;
              },
            }),
          ],
        ),
      ]),
    ]),
    section("Chips", [
      panel([
        strip(
          [
            ["neutral", "Default"],
            ["subtle", "Subtle"],
            ["accent", "In a thread"],
            ["success", "Passed"],
            ["warning", "Needs you"],
            ["danger", "Failed"],
            ["info", "Info"],
          ].map(([tone, text]) => ui.chip({ text, tone })),
          8,
        ),
      ]),
    ]),
    section("Empty state", [
      panel([
        ui.emptyState({
          symbol: "link",
          title: "No linked items",
          detail: "Link an issue or pull request to track it alongside this thread.",
          action: ui.button({
            key: "example-empty-action",
            title: "Link item",
            compact: true,
            onPress() {},
          }),
          grow: 0,
        }),
      ]),
    ]),
    code(
      'ui.select({ key: "access", title: "Permissions", open, value, options, onOpen, onDismiss, onSelect })',
    ),
  ];
}

let shortcut = 0;
function shortcuts() {
  const commands = [
    ["chat.new", "New thread", "compose"],
    ["chat.find", "Find", "find"],
    ["sidebar.toggle", "Toggle sidebar", "sidebar"],
  ];
  return [
    intro("Shortcuts", "Press a shortcut or select the command to change the active row."),
    ui.shortcuts(
      {
        commands: commands.map(([id]) => id),
        onPress: ({ index }) => (shortcut = index),
      },
      [
        col(
          { w: "full", gap: 4 },
          commands.map(([id, name, symbol], i) =>
            ui.item("shortcut-" + i, name, shortcut === i, () => (shortcut = i), [
              icon(symbol),
              label(name, "body", { grow: 1 }),
              label(ui.keymap.label(id), "reference"),
            ]),
          ),
        ),
      ],
    ),
    code(
      'ui.shortcuts({ commands: ["chat.new", "chat.find", "sidebar.toggle"], onPress: ({ index }) => select(index) }, [list])',
    ),
  ];
}

let more = false;
let menuOpen = false;
let choice = "Zed";
let lastAction = "Pin thread";
function popup(anchor, items, close) {
  return ui.anchored(
    { anchor, side: "bottom", align: "end", gap: 4, onDismiss: close, focusReturn: anchor },
    [ui.menu({ key: anchor + "-menu", width: 208, label: "Options" }, items)],
  );
}

function menus() {
  const items = [
    ["pin", "Pin thread"],
    ["snoozed", "Snooze", "Until tomorrow"],
    ["handoff", "Continue on another machine", "No machines available"],
    ["full-access", "Full access"],
    ["delete", "Delete"],
  ];
  return [
    intro("Menus", "Select an editor or try an action. Escape dismisses a floating menu."),
    panel([
      variant("Default editor", "The selected item has a checkmark.", [
        ui.button({ key: "editor", title: choice, onPress: () => (menuOpen = !menuOpen) }),
        menuOpen
          ? popup(
              "editor",
              ["Zed", "Default editor", "Terminal"].map((title, i) =>
                ui.menuItem({
                  key: "editor-" + i,
                  title,
                  marked: title === choice,
                  onPress() {
                    choice = title;
                    menuOpen = false;
                  },
                }),
              ),
              () => (menuOpen = false),
            )
          : null,
      ]),
    ]),
    section("Menu items", [
      row({ w: "full", gap: 24, align: "center", py: 12 }, [
        ui.menu(
          { key: "example-menu", width: 286, label: "Thread options" },
          items.flatMap(([symbol, title, detail], i) => [
            i === 4 ? ui.menuDivider() : null,
            ui.menuItem({
              key: "action-" + symbol,
              title,
              detail,
              symbol,
              disabled: i === 2,
              warning: i === 3,
              danger: i === 4,
              onPress: () => (lastAction = title),
            }),
          ]),
        ),
        col({ grow: 1, gap: 8 }, [
          label("Last action", "control"),
          label(lastAction, "card", { wrap: true }),
        ]),
      ]),
    ]),
    code(
      'ui.menuItem({ key: "delete", symbol: "delete", title: "Delete", danger: true, onPress })',
    ),
  ];
}

let tileSize = "22";
function projectTiles({ projects }) {
  const size = Number(tileSize);
  const variants = [
    ["Repository image", projects.find((p) => p.faviconPath)],
    ["Automatic", { title: "bot-box" }],
    ["Monogram", { title: "vorea", projectIcon: { kind: "monogram", text: "V", color: "purple" } }],
    ["Icon", { title: "fsearch", projectIcon: { kind: "lucide", name: "search", color: "cyan" } }],
    ["Emoji", projects.find((p) => p.projectIcon?.kind === "emoji")],
  ];
  return [
    intro(
      "Project tiles",
      "A chosen icon takes precedence over the repository image and the generated monogram.",
    ),
    panel([
      variant("Size", "Pixels", [
        choices("tile", ["16", "20", "22"], tileSize, (v) => (tileSize = v)),
      ]),
      strip(
        projects.map((p) => ui.tile(p, size)),
        18,
      ),
    ]),
    section(
      "Sources",
      variants.filter(([, p]) => p).map(([name, p]) => variant(name, p.title, [ui.tile(p, size)])),
    ),
    code("ui.tile(project, " + size + ")"),
  ];
}

let state = "Working";
function identities({ spaces, bots }) {
  return [
    intro("Spaces & bots", "Spaces use square tiles. Bot characters move with their activity."),
    panel([
      strip([
        ui.botPortrait(
          "Chief",
          { color: "green", face: { style: "dither", character: "sprout" } },
          22,
          { state: state === "Attention" ? "needsYou" : state.toLowerCase() },
        ),
        ui.botPortrait(
          "Chief",
          { color: "green", face: { style: "soft-matte", character: "sprout" } },
          22,
          { state: state === "Attention" ? "needsYou" : state.toLowerCase() },
        ),
        label("Chief of Staff", "body", { grow: 1 }),
        choices("bot", ["Idle", "Working", "Attention"], state, (v) => (state = v)),
      ]),
    ]),
    section(
      "Space switcher",
      spaces.map((s) =>
        variant(s.name, s.needsYou ? "Needs you" : "Current", [
          ui.spaceTile(s, 16),
          ui.spaceTile(s, 18, { needsYou: s.needsYou }),
          ui.spaceTile(s, 22),
        ]),
      ),
    ),
    section(
      "Bot list",
      bots.map((b) =>
        variant(b.name, b.state.kind, [
          ui.botPortrait(b.name, b.avatar, 22, {
            state: b.state.kind,
            working: b.state.kind === "working",
            needsYou: b.state.kind === "needsYou",
          }),
        ]),
      ),
    ),
  ];
}

let count = 3;
function status({ providers }) {
  return [
    intro(
      "Status & badges",
      "A status icon describes the thread. The count badge belongs to Inbox.",
    ),
    panel([
      strip([
        icon("inbox"),
        label("Inbox", "body", { grow: 1 }),
        ui.badge(count),
        ui.button({ key: "count-add", title: "Add item", onPress: () => count++ }),
        ui.button({ key: "count-reset", title: "Reset", quiet: true, onPress: () => (count = 3) }),
      ]),
    ]),
    section(
      "States",
      [
        ["Needs you", "attention", "status-warning"],
        ["Working", "working", "text-interactive"],
        ["Watching", "eye", "icon-base"],
        ["Scheduled", "clock", "icon-base"],
        ["Snoozed", "snoozed", "icon-base"],
        ["Settled", "settled", "icon-base"],
        ["Passed", "passed", "status-success"],
        ["Failed", "failed", "status-danger"],
      ].map(([name, symbol, tone]) => variant(name, tone, [icon(symbol, tone, 15)])),
    ),
    section(
      "Providers",
      providers.map((p) => variant(p.name, p.driver, [ui.agentIcon(p.driver, 16, p.name)])),
    ),
  ];
}

let selected = "thread-001";
let expanded = true;
let layout = "Project";
function threadRows({ rows, projects, providers }) {
  const threads = rows.filter((t) =>
    ["thread-001", "thread-003", "thread-007", "thread-008"].includes(t.threadId),
  );
  const preview = threads.find((t) => t.threadId === selected);
  const input = (thread) => ({
    thread,
    project: projects.find((p) => p.id === thread.projectId),
    driver: providers.find((p) => p.id === thread.providerInstanceId)?.driver,
  });
  return [
    intro("Rows & groups", "Collapse the group or select a thread to update its preview."),
    variant("Leading icon", null, [
      choices("leading", ["Project", "Provider"], layout, (v) => (layout = v)),
    ]),
    panel([
      ui.fold({ w: "full", order: 0, onPress: () => (expanded = !expanded) }, [
        ui.disclosure("group-toggle", "Threads", threads.length, expanded, icon("group")),
      ]),
      ...(expanded
        ? threads.map((thread, i) =>
            ui.item(
              "select-" + thread.threadId,
              thread.title,
              selected === thread.threadId,
              () => (selected = thread.threadId),
              [
                ui.slot({
                  name: "sidebar.thread-row",
                  id: thread.threadId,
                  input: {
                    ...input(thread),
                    selected: selected === thread.threadId,
                    byProject: layout === "Provider",
                    age: ["", "12m", "3m", "1h"][i],
                  },
                }),
              ],
            ),
          )
        : []),
    ]),
    section("Thread preview", [
      ui.slot({ name: "sidebar.thread-preview", id: "example-preview", input: input(preview) }),
    ]),
  ];
}

function typography() {
  return [
    intro(
      "Typography",
      theme.fonts.sans + " for the interface, " + theme.fonts.mono + " for code and references.",
    ),
    ...Object.entries(ui.type).map(([role, style]) =>
      row({ w: "full", align: "center", gap: 16, minH: 56 }, [
        col({ w: 160, gap: 4 }, [
          label(role, "card"),
          label(style.size + " / " + style.lineHeight + "   ·   " + style.weight, "reference"),
        ]),
        label("Review the Effect 4 upgrade", role, { grow: 1, truncate: true }),
        copy(
          "type-" + role,
          "Copy " + role + " example",
          'ui.label("Review the Effect 4 upgrade", "' + role + '")',
        ),
      ]),
    ),
    section("Rich text", [
      ui.rich(
        [
          "Run ",
          { text: "cargo test", mono: true, size: 13 },
          " in ",
          { text: "unblock", weight: 600 },
          ".",
        ],
        { ...ui.type.body, wrap: true },
      ),
    ]),
    code('ui.label("New threads", "section")'),
  ];
}

function grid(items, columns, draw) {
  const lines = [];
  for (let i = 0; i < items.length; i += columns) {
    lines.push(
      strip(
        Array.from({ length: columns }, (_, j) =>
          col({ grow: 1, w: 0, minW: 0 }, [items[i + j] ? draw(items[i + j]) : null]),
        ),
      ),
    );
  }
  return col({ w: "full", gap: 10, shrink: false }, lines);
}

function colors() {
  const groups = {};
  for (const name of Object.keys(theme.colors)) {
    const group = name.split("-")[0];
    (groups[group] ??= []).push(name);
  }
  return [
    intro("Colors", "Click a swatch to copy its token name."),
    ...Object.entries(groups).map(([group, names]) =>
      section(group === "bg" ? "Background" : group[0].toUpperCase() + group.slice(1), [
        grid(names, 3, (name) =>
          ui.copyText({ text: name }, [
            row(
              {
                w: "full",
                h: 48,
                radius: radius.lg,
                align: "center",
                gap: 10,
                px: 6,
                key: "color-" + name,
                label: "Copy " + name,
                role: "button",
                focusable: true,
                hover: "surface-hover",
                onPress() {},
              },
              [
                box({ w: 32, h: 32, radius: radius.md, fill: name, shadow: "ring", shrink: false }),
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label(name, "control", { color: "text-strong", truncate: true }),
                  label(theme.colors[name], "reference"),
                ]),
              ],
            ),
          ]),
        ),
      ]),
    ),
  ];
}

function surfaces() {
  return [
    intro("Radius & elevation", "Use the theme radius for corners and the host shadow for depth."),
    section("Corners", [
      grid(Object.keys(theme.radius), 3, (name) =>
        col({ w: "full", gap: 10, py: 8 }, [
          box({ w: "full", h: 70, fill: "surface-2", radius: radius[name] }),
          strip([label(name, "body", { grow: 1 }), label(radius[name] + "px", "reference")]),
        ]),
      ),
    ]),
    section("Elevation", [
      grid(
        [
          ["button", "Buttons and selects", "surface-hover"],
          ["primary", "Primary actions", "surface-inverse"],
          ["input", "Text fields", "bg-base"],
          ["track", "Tab tracks", "bg-weak"],
          ["raised", "Panels and active tabs", "surface-2"],
          ["floating", "Menus and popovers", "surface-floating"],
          ["overlay", "Dialogs", "surface-floating"],
          ["ring", "Swatches", "surface-1"],
        ],
        3,
        ([shadow, usage, fill]) =>
          col({ w: "full", px: 8, py: 10, gap: 12 }, [
            row({ w: "full", h: 48, center: true, shadow, radius: radius.lg, fill }, [
              label(shadow, "card", {
                color: shadow === "primary" ? "text-on-inverse" : "text-strong",
              }),
            ]),
            label(usage, "control", { wrap: true }),
          ]),
      ),
    ]),
    code('ui.box({ fill: "surface-floating", radius: ui.radius.panel, shadow: "floating" })'),
  ];
}

function composerDock() {
  const composer = box({
    w: "full",
    h: 86,
    radius: radius.panel,
    shadow: "raised",
    fill: "surface-1",
  });
  const stack = (id, rows, maxW = 744) =>
    col({ w: "full", maxW, align: "center" }, [dock.dock(id, rows, maxW), composer]);
  return [
    intro(
      "Composer dock",
      "What belongs to the message being written, on the composer's top edge.",
    ),
    section("Reply", [
      stack("example-queue", [
        dock.item({
          key: "example-reply",
          symbol: "revert",
          message: "Replying to",
          detail: "Cache the session token in memory and refresh it on 401",
          dismiss() {},
        }),
      ]),
    ]),
    code("dock.dock(threadId, [dock.item({ key, symbol, message, detail, dismiss })], maxW)"),
  ];
}

const islandOpened = new Set();
const islandOver = (threadId, states, props = {}) =>
  col({ w: "full", maxW: 744, align: "center" }, [
    island({ threadId, states, opened: islandOpened, maxW: 744, room: 240, ...props }),
    box({ w: "full", h: 86, radius: radius.panel, shadow: "raised", fill: "surface-1" }),
  ]);

function threadIsland() {
  const limit = {
    key: "example-limit",
    tone: "warning",
    symbol: "gauge",
    message: "Usage limit reached",
    detail: "Resets 3:40 PM",
    actions: [
      dock.action({ key: "example-snooze", title: "Snooze until reset", onPress() {} }),
      dock.action({ key: "example-resume", title: "Resume at reset", raised: true, onPress() {} }),
    ],
  };
  return [
    intro(
      "Thread island",
      "One pill over the composer. The most urgent state takes it and opens into what it needs.",
    ),
    section("Work", [
      islandOver(
        "example-work",
        [
          {
            key: "example-working",
            lead: () => spinner("example"),
            message: "Working",
            detail: "1m 12s",
            children: [label("3 of 5 · Restore the filters", "control", { color: "text-weak" })],
          },
        ],
        {
          queue: {
            count: 2,
            list: () =>
              col(
                { w: "full", pad: 6, shrink: false },
                ["List the changed folders", "Update the README"].map((text) =>
                  row({ h: 34, px: 10, align: "center" }, [
                    label(text, "control", { color: "text-strong" }),
                  ]),
                ),
              ),
          },
        },
      ),
    ]),
    section("An approval", [
      islandOver("example-ask", [], {
        request: {
          key: "example-request",
          tone: "warning",
          symbol: "access",
          message: "Run this command?",
          children: [label("pnpm db:migrate --local", "reference", { color: "text-weak" })],
          footer: ui.dialogActions([
            ui.button({ key: "example-deny", title: "Deny", quiet: true, compact: true }),
            ui.button({
              key: "example-allow",
              title: "Allow once",
              primary: true,
              compact: true,
              onPress() {},
            }),
          ]),
        },
      }),
    ]),
    section("A limit", [islandOver("example-limited", [limit])]),
    section("An error over a limit", [
      islandOver("example-failed", [
        {
          key: "example-attach",
          tone: "danger",
          symbol: "attach",
          ...dock.sentence("Attach report.pdf again."),
          dismiss() {},
        },
        { ...limit, key: "example-waiting", actions: [] },
      ]),
    ]),
    code(
      "island({ threadId, states: [{ key, tone, symbol, message, detail, actions, dismiss, children }], request, queue: { count, list }, opened, list, maxW, room })",
    ),
  ];
}

let glyphSize = "16";
let glyphState = "Regular";
let glyphQuery = "";
function icons() {
  const matches = glyphs.filter((name) => name.toLowerCase().includes(glyphQuery.toLowerCase()));
  const solid = glyphState === "Solid";
  return [
    intro(
      "Icons",
      "Click an icon to copy its view code. Toggle Regular / Solid to preview the active transition.",
    ),
    strip([
      col({ grow: 1 }, [
        ui.input({
          id: "filter-icons",
          symbol: "search",
          placeholder: "Find an icon",
          initial: glyphQuery,
          transient: true,
          onChange: ({ text }) => (glyphQuery = text),
        }),
      ]),
      choices("state", ["Regular", "Solid"], glyphState, (value) => (glyphState = value)),
      choices("size", ["14", "16", "20", "24"], glyphSize, (value) => (glyphSize = value)),
    ]),
    matches.length
      ? grid(matches, 5, (name) =>
          ui.copyText({ text: 'ui.icon("' + name + '", "icon-base", ' + glyphSize + ")" }, [
            col(
              {
                key: "glyph-" + name,
                w: "full",
                h: 74,
                center: true,
                role: "button",
                focusable: true,
                label: "Copy " + name + " icon",
                onPress() {},
                gap: 8,
                fill: "surface-hover",
                hover: "surface-2",
                radius: radius.lg,
              },
              [
                icon(name, "icon-strong", Number(glyphSize), "grid", undefined, solid),
                label(name, "meta", { color: "text-weak", truncate: true }),
              ],
            ),
          ]),
        )
      : label("No icons found", "control"),
  ];
}

module.exports = {
  copy,
  shortcuts,
  buttons,
  tabs,
  fields,
  dialogs,
  formsAndCards,
  menus,
  projects: projectTiles,
  identities,
  status,
  rows: threadRows,
  composerDock,
  threadIsland,
  typography,
  colors,
  surfaces,
  icons,
};
