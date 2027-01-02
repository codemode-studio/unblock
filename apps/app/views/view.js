const ui = require("./ui");
const prepareRows = require("@unblock/prepareRows");
const radius = require("./radius");
const { fileKind } = require("./file-kinds");
const platform = require("./platform");
const { ago, dateNumber, dayNames, monthNames, movedDate, region, weekdayOf } = require("./time");

const type = {
  title: { size: 19, lineHeight: 25, weight: 600, color: "text-strong" },
  card: { size: 14, lineHeight: 18, weight: 500, color: "text-strong" },
  control: { size: 13, lineHeight: 16, weight: 400, color: "text-weak" },
  reference: { size: 12, lineHeight: 16, weight: 400, mono: true, color: "text-weaker" },
  body: { size: 14, lineHeight: 22, weight: 400, color: "text-weak" },
  section: { size: 12, lineHeight: 16, weight: 500, color: "text-weaker" },
  meta: { size: 12, lineHeight: 16, weight: 400, color: "text-weaker" },
  count: { size: 11, lineHeight: 14, weight: 400, color: "text-weaker" },
  shortcut: {
    size: 11,
    lineHeight: 14,
    weight: 400,
    mono: true,
    tracking: platform.mac ? 1.5 : 0,
    color: "text-weaker",
  },
  shortCode: { size: 40, lineHeight: 48, weight: 600, mono: true, color: "text-strong" },
  code: { size: 13, lineHeight: 21, weight: 400, mono: true, color: "text-strong" },
  setting: { size: 14, lineHeight: 20, weight: 400, color: "text-strong" },
  settingGroup: { size: 13, lineHeight: 18, weight: 500, color: "text-weak" },
  hint: { size: 12, lineHeight: 17, weight: 400, color: "text-weak" },
  prose: { size: 13, lineHeight: 19, weight: 400, color: "text-weak" },
};

const sidebarCard = {
  pad: 2,
  get radius() {
    return radius.xl;
  },
};
const inner = 8;
const control = {
  h: 32,
  get radius() {
    return radius.lg;
  },
  shadow: "button",
  px: 12,
  gap: 6,
  align: "center",
};
const track = {
  pad: 3,
  fill: "bg-weak",
  get radius() {
    return control.radius;
  },
  shadow: "track",
};
const tabSize = control.h - 2 * track.pad;
const inside = (outer, inset) => Math.max(0, outer - inset);
const tabRadius = () => inside(track.radius, track.pad);
const toolbarLayout = { size: 28, gap: 4, groupGap: 8 };
const settingsControlGap = toolbarLayout.groupGap;
const menuPad = 4;
const menuLayout = {
  pad: menuPad,
  rowPad: 6,
  lead: 16,
  gap: 10,
  search: 38,
  get rowRadius() {
    return inside(radius.panel, menuPad);
  },
};
const sidebarLayout = {
  edge: 10,
  inner,
  lead: 22,
  axis: toolbarLayout.size / 2,
  rowPad: 1,
  card: sidebarCard,
  groupCard: {
    get radius() {
      return inside(sidebarCard.radius, sidebarCard.pad);
    },
    pad: inner - sidebarCard.pad,
  },
  gap: { status: 2, projects: 4 },
};

function setRadius(scale) {
  Object.assign(radius, scale);
}

let sansOffset = 0,
  monoOffset = 0;
let fonts = {};
function setTypography({ sans, mono, sansSize, monoSize }) {
  fonts = { sans, mono };
  sansOffset = sansSize - 14;
  monoOffset = monoSize - 13;
}

function sized(props) {
  const offset = props.mono ? monoOffset : sansOffset;
  if (!offset || !(props.size >= 10)) return props;
  return { ...props, size: Math.max(10, props.size + offset) };
}

function label(content, style = "body", props = {}) {
  return ui.text(
    content,
    sized({ ...type[style], ...props, color: props.color ?? type[style].color }),
  );
}

let extensionIcons = new Map();
function setExtensionIcons(icons) {
  extensionIcons = new Map(
    icons.map(({ name, svg }) => [name, "data:image/svg+xml," + encodeURIComponent(svg)]),
  );
}
/** An HTML page, live in place and drawn with the theme. */
const htmlPage = (props) => ui.htmlPage({ ...fonts, ...props });

/** Says which images and materials a 3D model is shown `without`, or null when it has them all. */
function lacks(without) {
  if (!without?.length) return null;
  const [first, second] = without;
  const others = without.length > 2 ? without.length - 1 + " more" : second;
  return label("Shown without " + first + (others ? " and " + others : ""), "meta", {
    truncate: true,
    color: "text-weaker",
  });
}

/** The 3D model `file`, filling a panel or a dialog. */
const modelPage = ({ file, ...props }) =>
  ui.box({ w: "full", h: props.height }, [
    htmlPage({ ...props, model: file.path, revision: file.modifiedAt, wheelZooms: true }),
    file.without?.length
      ? ui.row({ pin: { left: 16, right: 16, bottom: 12 }, center: true }, [lacks(file.without)])
      : null,
  ]);

function icon(name, color = "icon-base", size = 16, fallback = "grid", hoverGroupColor, active) {
  const src = extensionIcons.get(name);
  const glyph = ui.icon({
    name,
    color,
    size,
    fallback,
    ...(hoverGroupColor ? { hoverGroupColor } : {}),
    ...(typeof active === "boolean" ? { active } : {}),
  });
  return src ? ui.image({ src, size, radius: 0 }, [glyph]) : glyph;
}

function elapsed(key, since, style = "meta", { shimmer = null, ...props } = {}) {
  const ms = Date.parse(since);
  if (!Number.isFinite(ms)) return shimmer;
  const time = label("0s", style, { key, shrink: false, tabular: true, ...props });
  return ui.elapsed({ since: ms }, shimmer ? [shimmer, time] : [time]);
}

function face(key, pin, corner, fill, raised = true, active = false, hoverTransition = 0.075) {
  return [
    fill
      ? ui.box({
          key: "selection-" + key,
          pin,
          radius: corner,
          fill,
          shadow: raised ? "raised" : undefined,
          enter: "none",
          exit: "none",
        })
      : ui.box({
          pin,
          enter: "none",
          exit: "none",
        }),
    ui.box({
      key: "highlight-" + key,
      pin,
      radius: corner,
      fill: "surface-hover",
      ...(active ? {} : { revealOnHover: true, hoverTransition }),
    }),
  ];
}

function item(key, title, selected, onPress, children, options = {}) {
  const {
    inset = 0,
    corner = radius.lg,
    pad = sidebarLayout.inner,
    selectedFill = "surface-1",
    held = false,
    active = false,
    gap = sidebarLayout.inner,
    hoverTransition = 0.075,
    preview,
    onHover,
    onContextMenu,
    height = 32,
    top = 1,
    bottom = 1,
    before = 0,
    after = 0,
    end = "inner",
  } = options;
  const node = ui.row(
    {
      key,
      selected,
      focusable: true,
      radius: corner,
      hoverGroup: true,
      hoverTransition,
      label: title,
      role: "button",
      onPress,
      w: "full",
      h: height + top + bottom + before + after,
      mt: -top,
      mb: -bottom,
      pt: top + before,
      pb: bottom + after,
      shrink: false,
      pl: pad,
      pr: end === "outer" ? 0 : pad,
      gap,
      align: "center",
    },
    [
      ...face(
        key,
        { left: inset, right: inset, top: top + before, bottom: bottom + after },
        corner,
        (selected || held) && selectedFill,
        inset === 0,
        active,
        hoverTransition,
      ),
      ...children,
    ],
  );
  let result = preview
    ? ui.hoverIntent({ id: key, pressOnDown: true, openDelay: 350, closeDelay: 80, onHover }, [
        node,
      ])
    : node;
  if (onContextMenu) result = ui.contextMenu({ onOpen: onContextMenu }, [result]);
  return result;
}

const keymap = {
  snapshot: { bindings: [], commands: [], groups: [], issues: [] },
  shortcuts: new Map(),
  requested: null,
};

const keyNames = {
  " ": "Space",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  enter: "↵",
  escape: "Esc",
  backspace: "⌫",
  delete: "Del",
  tab: "Tab",
  pageup: "Page Up",
  pagedown: "Page Down",
};

function keycap(text, height = 25) {
  return ui.row(
    {
      h: height,
      px: height === 25 ? 7 : 6,
      radius: radius.sm,
      fill: "surface-2",
      shadow: "button",
      center: true,
    },
    [label(text, height === 25 ? "hint" : "meta", { weight: 500, color: "text-strong" })],
  );
}

/** A keycap on a button with the inverse fill. */
function inverseKeycap(text) {
  return ui.row({ h: 16, px: 4, center: true }, [
    ui.box({
      pin: { top: 0, right: 0, bottom: 0, left: 0 },
      radius: radius.xs,
      fill: "text-on-inverse",
      opacity: 0.16,
    }),
    label(text, "count", { weight: 500, color: "text-on-inverse" }),
  ]);
}

function keycaps(shortcut) {
  const held = platform.mac
    ? [
        [shortcut.ctrlKey, "⌃"],
        [shortcut.altKey, "⌥"],
        [shortcut.shiftKey, "⇧"],
        [shortcut.metaKey || shortcut.modKey, "⌘"],
      ]
    : [
        [shortcut.ctrlKey || shortcut.modKey, "Ctrl"],
        [shortcut.metaKey, "Super"],
        [shortcut.altKey, "Alt"],
        [shortcut.shiftKey, "Shift"],
      ];
  const key = shortcut.key;
  return [
    ...held.filter(([on]) => on).map(([, name]) => name),
    keyNames[key] ?? (key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1)),
  ];
}

const shortcuts = {
  receive(snapshot) {
    keymap.snapshot = snapshot;
    keymap.shortcuts = new Map();
    for (const binding of snapshot.bindings) {
      if (!binding.unassigned) keymap.shortcuts.set(binding.command, binding.shortcut);
    }
  },
  snapshot: () => keymap.snapshot,
  keycaps,
  caps(command) {
    const shortcut = keymap.shortcuts.get(command);
    return shortcut ? keycaps(shortcut) : [];
  },
  text: (shortcut) => keycaps(shortcut).join(platform.mac ? "" : " "),
  label(command) {
    const shortcut = keymap.shortcuts.get(command);
    return shortcut ? shortcuts.text(shortcut) : "";
  },
  run(command) {
    keymap.requested = command;
  },
  take() {
    const command = keymap.requested;
    keymap.requested = null;
    return command;
  },
};

function titlebar(children) {
  return ui.row(
    { key: "titlebar", w: "full", h: 48, shrink: false, align: "center", gap: toolbarLayout.gap },
    children,
  );
}

/** The line between a popup's search field and what it finds, which starts where the rows' text does. */
function searchDivider(px = menuLayout.rowPad) {
  return ui.row({ w: "full", px, shrink: false }, [divider()]);
}

/** `search` is a text field's props, for a menu that finds its items by name. */
function menu({ key, width, height, maxH, label: name, header, search, footer }, children) {
  const edge = menuLayout.pad + menuLayout.rowPad;
  return ui.col(
    {
      key,
      role: "menu",
      label: name,
      w: width,
      h: height,
      maxH,
      minH: 0,
      shrink: true,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      ...(header ? [header] : []),
      ...(search
        ? [
            ui.row({ w: "full", h: menuLayout.search, px: edge, align: "center", shrink: false }, [
              searchField(search, null, true),
            ]),
            searchDivider(edge),
          ]
        : []),
      ui.col(
        {
          w: "full",
          minH: 0,
          shrink: true,
          scrollY: true,
          pad: menuLayout.pad,
          radius: radius.panel,
        },
        children,
      ),
      ...(footer
        ? [
            ui.box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
            ui.col({ w: "full", shrink: false, pad: menuLayout.pad }, [footer]),
          ]
        : []),
    ],
  );
}

/** The menu of a right-click that the system draws itself where it can. */
function popupMenu(entries) {
  return menu(
    { key: "popup-menu", width: 232, label: "Actions" },
    entries.map(({ id, title, enabled }) =>
      id === undefined
        ? menuDivider()
        : ui.popupChoice({ id }, [
            menuItem({ key: "popup-" + id, title, disabled: !enabled, onPress: () => {} }),
          ]),
    ),
  );
}

function menuItem({
  key,
  symbol,
  title,
  titleNode,
  detail,
  titleStyle = "control",
  readOnly,
  wrapDetail,
  leading,
  trailing,
  danger,
  warning,
  disabled,
  marked,
  autoFocus,
  active,
  height = 32,
  lead: leadWidth = menuLayout.lead,
  onPress,
}) {
  const inert = disabled || readOnly || !onPress;
  const muted = inert && !readOnly;
  const tone = inert ? null : danger ? "status-danger" : warning ? "status-warning" : null;
  const ink = tone ?? (muted ? "text-weaker" : "text-strong");
  const glyph =
    leading ??
    (symbol
      ? ui.row({ pl: Math.floor((leadWidth - 15) / 2) }, [
          icon(symbol, tone ?? (marked ? "text-strong" : muted ? "text-weaker" : "text-weak"), 16),
        ])
      : null);
  const slot = glyph && ui.row({ minW: leadWidth, shrink: false }, [glyph]);
  const titleLine = type[titleStyle].lineHeight;
  const menuEntry = ui.row(
    {
      key,
      role: "menuitem",
      label: title,
      selected: marked,
      ...action(inert ? undefined : onPress),
      w: "full",
      ...(detail ? { py: 7 } : { h: height }),
      shrink: false,
      px: menuLayout.rowPad,
      gap: menuLayout.gap,
      align: "center",
      radius: menuLayout.rowRadius,
      hoverGroup: !inert,
      hoverTransition: 0.075,
    },
    [
      ...(inert && !active
        ? []
        : face(
            "menu-" + key,
            { left: 0, right: 0, top: 1, bottom: 1 },
            menuLayout.rowRadius,
            active ? "surface-hover" : false,
            false,
          )),
      detail ? null : slot,
      detail
        ? ui.row({ grow: 1, minW: 0, gap: menuLayout.gap, align: "start" }, [
            slot && ui.row({ h: titleLine, align: "center", shrink: false }, [slot]),
            ui.col({ grow: 1, minW: 0, gap: 2 }, [
              label(title, titleStyle, { truncate: true, color: ink, weight: marked ? 500 : 400 }),
              label(detail, "meta", wrapDetail ? { wrap: true } : { truncate: true }),
            ]),
          ])
        : titleNode
          ? ui.row({ grow: 1, minW: 0, align: "center" }, [titleNode])
          : label(title, titleStyle, {
              grow: 1,
              truncate: true,
              color: ink,
              weight: marked ? 500 : 400,
            }),
      ...(trailing ?? []),
      marked ? icon("check", "text-interactive", 14) : null,
    ],
  );
  return autoFocus ? ui.menuRow({ id: key, autoFocus }, [menuEntry]) : menuEntry;
}

function menuItems(open, setOpen) {
  return ({ submenu, ...props }) => {
    const target = props.disabled ? null : (submenu ?? null);
    const active = target && open === target;
    const row = menuItem({
      ...props,
      active,
      ...(submenu
        ? {
            trailing: [
              ...(props.trailing ?? []),
              ui.row({ w: 10, h: 10, center: true }, [icon("right", "text-weaker", 10)]),
            ],
            onPress: () => setOpen(target),
          }
        : {}),
    });
    if (!open && !target) return row;
    return ui.menuRow(
      {
        id: props.key,
        submenu: target ? props.key + "-menu" : undefined,
        onRest: open === target ? undefined : () => setOpen(target),
      },
      [row],
    );
  };
}

function meterBar({ percent, fill, ...props }) {
  return ui.row({ w: "full", h: 4, radius: 2, fill: "surface-3", clip: true, ...props }, [
    percent > 0 ? ui.box({ grow: percent, h: 4, radius: 2, fill }) : null,
    percent < 100 ? ui.box({ grow: 100 - percent, h: 4 }) : null,
  ]);
}

function menuHeading(title, key = "section-" + title) {
  return ui.row(
    {
      key,
      w: "full",
      h: 28,
      pt: 6,
      px: menuLayout.rowPad,
      align: "center",
      shrink: false,
      enter: "none",
      exit: "none",
    },
    [label(title, "section")],
  );
}

function menuDivider() {
  return ui.box({ w: "full", py: 4, shrink: false }, [
    ui.box({ w: "full", h: 1, fill: "border-weak" }),
  ]);
}

function action(onPress) {
  return onPress ? { onPress, focusable: true, hoverTransition: 0.1 } : { disabled: true };
}

function settingsSwitch({ key, title, checked, disabled, onPress, compact }) {
  const h = compact ? 16 : 19;
  const knob = compact ? 12 : 15;
  return ui.row(
    {
      key,
      role: "button",
      label: title,
      selected: checked,
      ...(disabled ? { disabled: true } : { onPress, focusable: true, hoverTransition: 0.1 }),
      w: compact ? 26 : 34,
      h,
      pad: 2,
      align: "center",
      justify: checked ? "end" : "start",
      radius: h / 2,
      fill: checked ? "accent" : "surface-3",
      opacity: disabled ? 0.5 : 1,
      shrink: false,
    },
    [
      ui.box({
        w: knob,
        h: knob,
        radius: knob / 2,
        fill: checked ? "switch-knob" : "surface-4",
        shrink: false,
      }),
    ],
  );
}

function iconTextButton(options) {
  return button({ ...options, showTitle: true });
}

function buttonFace({ title, compact = true, disabled = false }) {
  const size = compact ? 28 : control.h;
  const ink = disabled ? "text-weaker" : "text-strong";
  return ui.row(
    {
      ...control,
      center: true,
      shrink: false,
      h: size,
      px: compact ? 10 : control.px,
      shadow: control.shadow,
      fill: "surface-hover",
    },
    [label(title, "control", { weight: 500, color: ink })],
  );
}

function withTooltip(node, text, { side, keys, delay, open, anchor } = {}) {
  if (!text) return node;
  return ui.tooltip(
    {
      text,
      ...(side ? { side } : {}),
      ...(keys?.length ? { keys } : {}),
      ...(delay !== undefined ? { delay } : {}),
      ...(open ? { open: true } : {}),
      ...(anchor ? { anchor } : {}),
    },
    [node],
  );
}

function button({
  showTitle = false,
  key,
  title,
  symbol,
  trailingSymbol,
  primary = false,
  quiet = false,
  compact = false,
  selected = false,
  open = false,
  spinning,
  count,
  danger = false,
  disabled = false,
  minW,
  tooltip: tip,
  tooltipSide,
  tooltipKeys,
  keys,
  onPress,
}) {
  const ghost = quiet || danger;
  const emphasized = primary && !disabled && !ghost;
  const ink = disabled
    ? "text-weaker"
    : danger
      ? "status-danger"
      : emphasized
        ? "text-on-inverse"
        : quiet
          ? "text-weak"
          : "text-strong";
  const size = compact ? 28 : control.h;
  const glyph = symbol ? icon(symbol, ink) : null;
  const node = ui.row(
    {
      key,
      role: "button",
      label: title,
      selected: selected || open,
      ...action(disabled ? undefined : onPress),
      center: true,
      ...control,
      ...(minW ? { minW } : {}),
      ...(symbol && !showTitle && !count ? { w: size, px: 0 } : { px: compact ? 10 : control.px }),
      shadow: ghost ? undefined : emphasized ? "primary" : control.shadow,
      h: size,
      fill: emphasized
        ? "surface-inverse"
        : open
          ? "surface-press"
          : ghost
            ? undefined
            : "surface-hover",
      hover: disabled
        ? undefined
        : ghost
          ? "surface-hover"
          : primary
            ? "surface-inverse-hover"
            : "surface-2",
      press: emphasized ? "surface-inverse-hover" : "surface-press",
    },
    [
      spinning === undefined ? glyph : ui.spin({ id: key, active: spinning }, [glyph]),
      !symbol || showTitle
        ? label(title, "control", { weight: quiet ? 400 : 500, color: ink })
        : null,
      count ? label(String(count), "count", { key: key + "-count", tabular: true }) : null,
      trailingSymbol ? icon(trailingSymbol, ink, 12) : null,
      keys ? label(keys, "hint", { color: emphasized ? ink : "text-weaker" }) : null,
    ],
  );
  const tipText = tip === false ? null : (tip ?? title);
  return withTooltip(node, tipText, { side: tooltipSide, keys: tooltipKeys });
}

function privateText({
  key,
  title,
  text,
  revealed,
  onPress,
  style = "control",
  grow = false,
  wrap = false,
}) {
  const actionLabel = (revealed ? "Hide " : "Reveal ") + title;
  const node = ui.row(
    {
      key,
      role: "button",
      label: actionLabel,
      ...action(onPress),
      align: "center",
      minW: 0,
      minH: 18,
      grow: grow ? 1 : undefined,
      radius: radius.sm,
      enter: "none",
      exit: "none",
      hover: "surface-hover",
      press: "surface-press",
    },
    [
      revealed
        ? label(text, style, { minW: 0, wrap, truncate: !wrap, enter: "none", exit: "none" })
        : ui.redacted({}),
    ],
  );
  return withTooltip(node, actionLabel);
}

function stopMark(fill) {
  return ui.box({ w: 8, h: 8, radius: radius.xs, fill, shrink: false });
}

function iconButton({
  key,
  title,
  symbol,
  drawn,
  onPress,
  pressed,
  active,
  color = pressed ? "icon-strong" : "icon-base",
  size = toolbarLayout.size,
  iconSize = size < 28 ? 14 : 16,
  spinning,
  corner = radius.lg,
  fill,
  hover = "surface-hover",
  border,
  borderWidth,
  focusable = true,
  tooltip: tip,
  tooltipSide,
  tooltipKeys,
}) {
  const iconActive =
    typeof active === "boolean" ? active : typeof pressed === "boolean" ? pressed : undefined;
  const glyph = drawn ?? icon(symbol, color, iconSize, "grid", undefined, iconActive);
  const node = ui.row(
    {
      key,
      role: "button",
      label: title,
      ...(onPress ? { onPress, focusable, hoverTransition: 0.1 } : { disabled: true }),
      w: size,
      h: size,
      center: true,
      shrink: false,
      radius: corner,
      fill: pressed ? "surface-press" : fill,
      hover,
      press: "surface-press",
      border,
      borderWidth,
    },
    [spinning === undefined ? glyph : ui.spin({ id: key, active: spinning }, [glyph])],
  );
  const tipText = tip === false ? null : (tip ?? title);
  return withTooltip(node, tipText, { side: tooltipSide, keys: tooltipKeys });
}

function pageHeader(
  { key = "page-header", h = 48, inset = 20, pr = 12, gap = 8, justify, ...rest },
  children,
) {
  const extra = Math.max(0, inset - 20);
  return ui.row(
    {
      ...rest,
      key,
      w: "full",
      h,
      pl: 20,
      pr,
      align: "center",
      shrink: false,
    },
    [
      ui.slideWidth({ id: "header-inset", width: extra }, [ui.box({ h: 1, shrink: false })]),
      ui.row(
        {
          grow: 1,
          minW: 0,
          h: "full",
          align: "center",
          ...(justify ? { justify } : {}),
          gap,
        },
        children,
      ),
    ],
  );
}

function feedback(key, message, { dismiss, action: controlButton, inline, title } = {}) {
  if (!message) return null;
  return ui.row(
    {
      key,
      role: "alert",
      label: title ? title + ". " + message : message,
      ...(inline ? { minW: 0, grow: 1 } : { w: "full", shrink: false }),
      align: "center",
      gap: 4,
      enter: "none",
      exit: "none",
    },
    [
      ui.col({ grow: 1, minW: 0 }, [
        title ? label(title, "control", { truncate: true }) : null,
        label(message, "meta", inline ? { truncate: true } : { wrap: true }),
      ]),
      controlButton,
      dismiss
        ? iconButton({
            key: key + "-dismiss",
            title: "Dismiss error",
            symbol: "close",
            size: 20,
            color: "icon-weak",
            onPress: dismiss,
          })
        : null,
    ],
  );
}

const toastIcons = { error: "failed", success: "passed", info: "info" };

/** The button of a toast, such as Undo. With a `draft` it brings back what discarding that took. */
function toastAction({ key, title, keys = [], draft, disabled = false, onPress }) {
  const pressed = ui.row(
    {
      key,
      role: "button",
      label: title,
      ...action(disabled ? undefined : onPress),
      center: true,
      shrink: false,
      h: 24,
      pl: 8,
      pr: keys.length ? 4 : 8,
      gap: 6,
      radius: radius.sm,
      fill: "surface-inverse",
      hover: "surface-inverse-hover",
      press: "surface-inverse-hover",
      opacity: disabled ? 0.5 : 1,
    },
    [
      label(title, "section", { color: "text-on-inverse" }),
      keys.length ? ui.row({ gap: 3, shrink: false }, keys.map(inverseKeycap)) : null,
    ],
  );
  return draft ? ui.discardDraft({ id: draft, undo: true }, [pressed]) : pressed;
}

/** A toast's surface and what it says. */
function toastParts({ key, tone, title, message, action: act }) {
  const heading = title || message;
  const detail = title ? message : null;
  return [
    ui.col({
      key,
      role: tone === "error" ? "alert" : "status",
      label: detail ? heading + ". " + detail : heading,
      radius: radius.lg,
      shadow: "floating",
      fill: "surface-floating",
    }),
    ui.row({ w: "full", shrink: false, pad: 16, gap: 6, align: "center" }, [
      ui.row({ grow: 1, minW: 0, gap: 6, align: "start" }, [
        tone
          ? ui.row({ shrink: false, h: 20, align: "center", ml: -3, mr: 4 }, [
              icon(toastIcons[tone], "icon-strong", 16, "grid", undefined, true),
            ])
          : null,
        ui.col({ grow: 1, minW: 0, gap: 2 }, [
          label(heading, "control", {
            color: "text-strong",
            weight: 500,
            lineHeight: 20,
            wrap: true,
          }),
          detail ? label(detail, "control", { lineHeight: 18, wrap: true }) : null,
        ]),
      ]),
      act && "title" in act ? toastAction(act) : act,
    ]),
  ];
}

/** A toast that offers to take back what was just done, by its button or the undo key. */
function undoToast({ key, title, undo, dismiss }) {
  const keys = keycaps({ modKey: true, key: "z" });
  return { key, title, undo, action: { ...undo, title: "Undo", keys }, seconds: 8, dismiss };
}

const TOAST_WIDTH = 356;

/**
 * Toasts in a stack, the newest in front. `page` is the part of their container they line up with,
 * and at its foot they rise above what `above` names. A toast closes by a swipe, or by itself after
 * its `seconds`. One that closed stays closed until its key goes, so draw the stack when it is empty.
 */
function toaster(toasts, { position = "bottom-right", page, above = [] }) {
  const width = Math.min(TOAST_WIDTH, page.width - 48);
  const x = position.endsWith("left")
    ? page.x + 24
    : position.endsWith("right")
      ? page.x + page.width - 24 - width
      : page.x + (page.width - width) / 2;
  return ui.toaster(
    {
      position,
      x,
      inset: position.startsWith("top") ? 61 : 24,
      width,
      above,
      toasts: toasts.map(({ key, seconds, undo }) => ({
        key,
        seconds,
        undo: !!undo && !undo.disabled,
        draft: undo?.draft,
      })),
      onUndo: ({ key }) => toasts.find((each) => each.key === key)?.undo.onPress(),
      onClose: ({ key }) => toasts.find((each) => each.key === key)?.dismiss?.(),
    },
    toasts.flatMap(toastParts),
  );
}

/** The mark of a choice: a box where several can be taken, else a ring. */
function optionIndicator(multi, selected, some = false) {
  if (multi) {
    const filled = selected || some;
    return ui.row({ w: 14, h: 22, align: "center", shrink: false }, [
      ui.row(
        {
          w: 14,
          h: 14,
          radius: radius.sm,
          center: true,
          fill: filled ? "accent" : undefined,
          border: filled ? "accent" : "icon-weak",
          borderWidth: 1.3,
        },
        [filled ? icon(selected ? "check" : "minus", "text-on-accent", 10) : null],
      ),
    ]);
  }
  return ui.row({ w: 14, h: 22, align: "center", shrink: false }, [
    ui.row({
      w: 14,
      h: 14,
      radius: 7,
      border: selected ? "text-interactive" : "icon-weak",
      borderWidth: selected ? 4 : 1.3,
    }),
  ]);
}

function divider({ key, vertical = false } = {}) {
  return ui.box({
    ...(key ? { key } : {}),
    ...(vertical ? { w: 1, h: "full" } : { w: "full", h: 1 }),
    fill: "border-weak",
    shrink: false,
  });
}

function card(
  { key, padded = false, clip = false, grow, minW, w = "full", onPress, label: ariaLabel } = {},
  children,
) {
  return ui.col(
    {
      ...(key ? { key } : {}),
      ...(onPress
        ? {
            role: "button",
            label: ariaLabel,
            focusable: true,
            hover: "surface-2",
            onPress,
          }
        : {}),
      w,
      ...(grow != null ? { grow } : {}),
      ...(minW != null ? { minW } : {}),
      ...(padded ? { pad: 16, gap: 12 } : {}),
      ...(clip ? { clip: true } : {}),
      fill: "surface-1",
      radius: radius.panel,
      shadow: "raised",
      shrink: false,
    },
    children,
  );
}

const chipTones = {
  neutral: { fill: "surface-press", color: "text-weak" },
  subtle: { fill: "surface-hover", color: "text-weak" },
  accent: { fill: "surface-2", color: "text-interactive" },
  success: { fill: "surface-hover", color: "status-success" },
  warning: { fill: "surface-hover", color: "status-warning" },
  danger: { fill: "surface-hover", color: "status-danger" },
  info: { fill: "surface-hover", color: "status-info" },
};

function chip({ key, text, symbol, leading, tone = "neutral", mono = false, truncate = false }) {
  const palette = chipTones[tone] ?? chipTones.neutral;
  const ink = palette.color;
  return ui.row(
    {
      ...(key ? { key } : {}),
      h: 20,
      px: 6,
      gap: 4,
      align: "center",
      shrink: truncate,
      ...(truncate ? { minW: 0 } : {}),
      radius: radius.sm,
      fill: palette.fill,
    },
    [
      leading ?? (symbol ? icon(symbol, ink, 12) : null),
      text != null
        ? label(String(text), mono ? "reference" : "meta", {
            color: ink,
            ...(truncate ? { minW: 0, truncate } : { shrink: false }),
          })
        : null,
    ],
  );
}

function emptyStateMedia(symbol) {
  const plate = { radius: radius.lg, fill: "surface-2", shadow: "raised" };
  const behind = (side) => ({
    ...plate,
    w: 30,
    h: 30,
    pin: { [side]: 0, bottom: 2 },
    rotate: side === "left" ? -10 : 10,
  });
  return ui.box({ w: 50, h: 38, shrink: false }, [
    ui.box(behind("left")),
    ui.box(behind("right")),
    ui.row({ ...plate, w: 36, h: 36, center: true, pin: { left: 7, top: 0 } }, [
      icon(symbol, "icon-strong", 18),
    ]),
  ]);
}

function emptyState({ key, symbol, title, detail, action: controlNode, grow = 1 }) {
  return ui.col(
    {
      ...(key ? { key } : {}),
      w: "full",
      ...(grow ? { grow, minH: 0 } : {}),
      pad: 24,
      center: true,
      gap: 16,
      shrink: !!grow,
    },
    [
      emptyStateMedia(symbol),
      ui.col({ align: "center", gap: 4, maxW: 384 }, [
        label(title, "card", { color: "text-strong", wrap: true, textAlign: "center" }),
        detail
          ? label(detail, "control", { color: "text-weak", wrap: true, textAlign: "center" })
          : null,
      ]),
      ...(Array.isArray(controlNode) ? controlNode : controlNode ? [controlNode] : []),
    ],
  );
}

const openMediaTitles = { video: "Open video", audio: "Open audio", pdf: "Open PDF" };

/** Whether the file at `path` is a video, a recording or a PDF, which the app shows itself. */
const mediaKind = (path) => {
  const kind = fileKind(path);
  return mediaSymbols[kind] ? kind : null;
};

/** Opens a video, a recording or a PDF in the app the system has for it. */
const openMediaButton = ({ key, path, kind }) =>
  ui.openMedia({ path }, [iconButton({ key, title: openMediaTitles[kind], symbol: "open-file" })]);

const mediaSymbols = { video: "play", audio: "audio", pdf: "file" };

const playerTime = (key) => label("0:00", "meta", { key, shrink: false, tabular: true });
const playerButton = (key, title, symbol) => button({ key, title, symbol, tooltip: false });

const playerToggles = () => [
  playerButton("player-toggle", "Play", "play"),
  playerButton("player-toggle", "Pause", "pause"),
];

/** A recording as its waveform, played in place, or `fallback` when it can't be played here. */
const audioStrip = ({ id, path, revision = 0 }, fallback) =>
  ui.audioPlayer({ id, path, revision }, [
    ...playerToggles(),
    playerTime("player-elapsed"),
    playerTime("player-length"),
    fallback,
  ]);

/** The first page of a PDF, `width` wide, or `fallback` when it can't be read. */
const pdfCover = ({ id, path, revision = 0, width }, fallback) =>
  ui.pdfPages({ id, path, revision, width, cover: true }, [ui.box({}), fallback]);

/** A video, a recording or a PDF shown in place. `path` is absolute and on this machine. */
function mediaViewer({ id, path, kind, name, revision = 0, width, height }) {
  const inset = 12;
  const fallback = (detail) =>
    emptyState({
      symbol: mediaSymbols[kind],
      title: name,
      detail,
      action: ui.openMedia({ path }, [button({ key: "media-open", title: openMediaTitles[kind] })]),
    });
  const file = { id, path, revision };
  if (kind === "pdf")
    return ui.col({ key: "pdf-view", w: "full", grow: 1, minH: 0, scrollY: true, py: inset }, [
      ui.pdfPages({ ...file, width: width - 2 * inset }, [
        ui.box({ border: "border-base", borderWidth: 0.5 }),
        fallback(),
      ]),
    ]);
  const toggles = playerToggles();
  const times = [playerTime("player-elapsed"), playerTime("player-length")];
  if (kind === "audio")
    return ui.col({ w: "full", grow: 1, minH: 0, center: true, px: 24 }, [
      ui.box({ w: "full", maxW: 560 }, [audioStrip(file, fallback())]),
    ]);
  return ui.col({ w: "full", grow: 1, minH: 0, center: true }, [
    ui.videoPlayer(
      { ...file, width: width - 2 * inset, height: height - 2 * inset, radius: radius.lg },
      [
        ...toggles,
        playerButton("player-mute", "Mute", "volume"),
        playerButton("player-mute", "Unmute", "mute"),
        ...times,
        fallback(),
      ],
    ),
  ]);
}

/** A video's first picture, `height` tall, that `onPress` plays. `path` is absolute and here. */
function videoStill(
  { key, id, path, name, width, minWidth, height, end, badgeSize = 36, onPress },
  or,
) {
  return ui.videoStill({ id: "still-" + id, path, width, minWidth, height, end }, [
    ui.row(
      {
        key,
        role: "button",
        label: "Play " + name,
        focusable: true,
        onPress,
        center: true,
        shrink: false,
        radius: radius.lg,
        fill: "surface-1",
        border: "border-base",
        borderWidth: 0.5,
        clip: true,
      },
      [
        ui.row(
          {
            w: badgeSize,
            h: badgeSize,
            center: true,
            radius: badgeSize / 2,
            fill: "surface-floating",
          },
          [icon("play", "icon-strong", badgeSize / 2 - 2)],
        ),
      ],
    ),
    or,
  ]);
}

const blockButton = (key, title, symbol) =>
  iconButton({ key, title, symbol, size: 28, color: "icon-strong", tooltip: false });

/**
 * Images and videos as one block, whose videos play in place. Each item has a `key`, its `index`
 * for `onOpen`, a `kind`, a `name`, and unless its file is on its way the `path` to it.
 */
function mediaBlock({ id, items, width, height = 480, end, captions = true, onOpen }) {
  const plate = { fill: "surface-floating", shrink: false };
  return ui.mediaBlock({ id, items, width, height, radius: radius.panel, end, captions, onOpen }, [
    ui.box({ fill: "surface-1" }),
    ui.row({ ...plate, w: 48, h: 48, center: true, radius: 24 }, [icon("play", "icon-strong", 20)]),
    ui.row({ ...plate, h: 20, px: 6, align: "center", radius: radius.sm, shrink: true, minW: 0 }),
    label("0:00", "meta", { color: "text-strong", truncate: true, minW: 0, tabular: true }),
    ui.row({ ...plate, h: 36, px: 4, gap: 6, align: "center", radius: radius.lg }),
    blockButton("player-toggle", "Play", "play"),
    blockButton("player-toggle", "Pause", "pause"),
    blockButton("player-mute", "Mute", "volume"),
    blockButton("player-mute", "Unmute", "mute"),
    blockButton("player-larger", "Open larger", "expand"),
    playerTime("player-elapsed"),
    playerTime("player-length"),
    label("0:00", "meta", { truncate: true, minW: 0 }),
    ui.row({ center: true, fill: "scrim" }),
    ui.row({ ...plate, h: 36, px: 14, center: true, radius: 18 }),
    label("0:00", "control", { color: "text-strong", weight: 500, tabular: true }),
    icon("image", "icon-weaker", 20),
  ]);
}

function sectionHeading({ key, title, detail, action: trailing, variant = "default" }) {
  const settings = variant === "settings";
  return ui.row(
    {
      ...(key ? { key } : {}),
      w: "full",
      h: settings ? 32 : 28,
      align: "center",
      gap: 8,
      shrink: false,
    },
    [
      label(title, settings ? "settingGroup" : "section", { grow: 1, minW: 0, truncate: true }),
      detail ? label(detail, "meta", { shrink: false }) : null,
      ...(Array.isArray(trailing) ? trailing : trailing ? [trailing] : []),
    ],
  );
}

function fieldError(key, message, { textKey } = {}) {
  if (!message) return null;
  return ui.row(
    {
      key,
      role: "alert",
      label: message,
      w: "full",
      align: "center",
      gap: 6,
      pt: 2,
      shrink: false,
    },
    [
      icon("failed", "status-danger", 14),
      label(message, "meta", {
        ...(textKey ? { key: textKey } : {}),
        color: "status-danger",
        grow: 1,
        minW: 0,
        wrap: true,
      }),
    ],
  );
}

function input({
  key,
  symbol,
  leading,
  trailing,
  error,
  errorKey,
  invalid = false,
  highlighted = false,
  compact = false,
  fieldWidth,
  fieldHeight,
  w = "full",
  grow,
  minW,
  shrink = false,
  ...fieldProps
}) {
  const hasError = !!error || invalid;
  const trailingNodes = Array.isArray(trailing)
    ? trailing.filter(Boolean)
    : trailing
      ? [trailing]
      : [];
  const leadNode =
    leading ?? (symbol ? icon(symbol, hasError ? "status-danger" : "icon-weak", 14) : null);
  const boxKey = key ?? (fieldProps.id ? fieldProps.id + "-box" : undefined);
  const boxNode = ui.row(
    {
      key: boxKey,
      role: "textbox",
      w,
      ...(grow != null ? { grow } : {}),
      ...(minW != null ? { minW } : {}),
      shrink,
      h: fieldHeight ?? (compact ? toolbarLayout.size : control.h),
      justify: fieldWidth ? "center" : undefined,
      pl: 10,
      pr: trailingNodes.length ? 6 : 10,
      gap: 8,
      align: "center",
      fill: "bg-base",
      shadow: "input",
      radius: radius.lg,
      clip: true,
      ...(hasError
        ? { border: "status-danger", borderWidth: 1 }
        : highlighted
          ? { border: "border-focus", borderWidth: 1 }
          : {}),
    },
    [
      leadNode,
      ui.col(fieldWidth ? { w: fieldWidth, minW: 0 } : { grow: 1, minW: 0 }, [
        ui.textField({ maxLines: 1, ...fieldProps }),
      ]),
      ...trailingNodes,
    ],
  );
  if (error !== undefined) {
    return ui.col(
      { w, ...(grow != null ? { grow } : {}), ...(minW != null ? { minW } : {}), gap: 6 },
      [
        boxNode,
        typeof error === "string" && error
          ? fieldError(errorKey ?? (key ?? fieldProps.id) + "-error", error)
          : null,
      ],
    );
  }
  return boxNode;
}

/**
 * A number to type or step. `onStep` gets 1 or -1, from the buttons or the Up and Down keys. Enter
 * keeps the number, and calls `onSubmit` if there is one.
 */
function stepper({ key, name, less, more, onStep, disabled = false, ...field }) {
  const step = (by, title, symbol, allowed) =>
    iconButton({
      key: key + "-" + symbol,
      title,
      symbol,
      size: 22,
      color: allowed ? "icon-base" : "icon-weaker",
      hover: allowed ? "surface-hover" : undefined,
      onPress: allowed ? () => onStep(by) : undefined,
    });
  return input({
    id: key,
    name,
    transient: true,
    keepText: true,
    onHistory: ({ step: down }) => onStep(-down),
    onSubmit() {},
    ...field,
    trailing: [
      ui.row({ align: "center", gap: 2, shrink: false }, [
        step(-1, "Decrease", "minus", less && !disabled),
        step(1, "Increase", "plus", more && !disabled),
      ]),
    ],
  });
}

function textarea({
  key,
  minH = 96,
  h,
  maxLines = 12,
  error,
  errorKey,
  invalid = false,
  highlighted = false,
  plain = false,
  w = "full",
  grow,
  minW,
  shrink = false,
  ...fieldProps
}) {
  const hasError = !!error || invalid;
  const boxKey = key ?? (fieldProps.id ? fieldProps.id + "-box" : undefined);
  const boxNode = ui.col(
    {
      key: boxKey,
      role: "textbox",
      w,
      ...(h != null ? { h } : { minH }),
      ...(grow != null ? { grow } : {}),
      ...(minW != null ? { minW } : {}),
      shrink,
      ...(plain
        ? {}
        : {
            px: 12,
            py: 10,
            fill: "bg-base",
            shadow: "input",
            radius: radius.lg,
            ...(hasError
              ? { border: "status-danger", borderWidth: 1 }
              : highlighted
                ? { border: "border-focus", borderWidth: 1 }
                : {}),
          }),
    },
    [ui.textField({ maxLines, breakOnReturn: !("onSubmit" in fieldProps), ...fieldProps })],
  );
  if (error !== undefined) {
    return ui.col(
      { w, ...(grow != null ? { grow } : {}), ...(minW != null ? { minW } : {}), gap: 6 },
      [
        boxNode,
        typeof error === "string" && error
          ? fieldError(errorKey ?? (key ?? fieldProps.id) + "-error", error)
          : null,
      ],
    );
  }
  return boxNode;
}

function popoverFacts(rows) {
  const visible = rows.filter(Boolean);
  if (!visible.length) return null;
  return ui.col(
    { w: "full", shrink: false, gap: 7 },
    visible.flatMap((row) => [divider(), row]),
  );
}

function popover(
  {
    key,
    anchorKey,
    anchor,
    side = "bottom",
    align = "end",
    width,
    maxH,
    scrollY = false,
    flush = false,
    role = "dialog",
    label: name,
    focusReturn,
    onDismiss,
  },
  children,
) {
  const frame = {
    ...(key ? { key } : {}),
    ...(role ? { role } : {}),
    ...(name ? { label: name } : {}),
    ...(width != null ? { w: width } : {}),
    ...(maxH != null ? { maxH } : {}),
    fill: "surface-floating",
    radius: radius.panel,
    shadow: "floating",
  };
  const spacing = flush ? {} : { pad: 12, gap: 8 };
  const surface = scrollY
    ? ui.col(frame, [
        ui.col(
          {
            w: "full",
            ...(maxH != null ? { maxH } : {}),
            scrollY: true,
            ...(flush ? { pad: menuLayout.pad, gap: 2 } : spacing),
            radius: radius.panel,
          },
          children,
        ),
      ])
    : ui.col({ ...frame, ...spacing }, children);
  if (!anchor) return surface;
  return ui.anchored(
    {
      ...(anchorKey ? { key: anchorKey } : {}),
      anchor,
      side,
      align,
      gap: 6,
      focusReturn,
      onDismiss,
    },
    [surface],
  );
}

function select({
  key,
  menuKey,
  shrink = false,
  title,
  symbol,
  symbolColor,
  valueText,
  valueNode,
  valueColor,
  open = false,
  compact = false,
  fill = false,
  disabled = false,
  width = 220,
  height,
  side = "bottom",
  align = "end",
  gap = 4,
  options = [],
  value,
  onOpen,
  onDismiss,
  onSelect,
  header,
  emptyText = "No options",
}) {
  const activeOption = options.find((opt) => opt.value === value || opt.id === value);
  const trigger = selectTrigger({
    key,
    title,
    symbol,
    symbolColor,
    valueText: valueText ?? activeOption?.title ?? activeOption?.label ?? "",
    valueNode,
    valueColor,
    open,
    compact,
    fill,
    shrink,
    disabled,
    onPress: disabled ? undefined : () => (open ? onDismiss?.() : onOpen?.()),
  });
  if (!open) return trigger;
  const dismiss = () => onDismiss?.();
  const rows = options.length
    ? options.map((opt, index) => {
        if (opt.heading) return menuHeading(opt.heading);
        const optValue = "value" in opt ? opt.value : opt.id;
        return menuItem({
          key: opt.key ?? key + "-" + String(optValue ?? index),
          symbol: opt.symbol,
          leading: opt.leading,
          title: opt.title ?? opt.label ?? String(optValue),
          detail: opt.detail,
          trailing: opt.trailing,
          warning: opt.warning,
          danger: opt.danger,
          disabled: opt.disabled,
          marked: opt.marked ?? optValue === value,
          onPress: opt.disabled
            ? undefined
            : () => {
                dismiss();
                onSelect?.(optValue, opt);
              },
        });
      })
    : [label(emptyText, "meta", { px: 8, py: 6 })];
  return ui.row({ shrink, ...(shrink ? { minW: 0 } : {}), ...(fill ? { w: "full" } : {}) }, [
    trigger,
    ui.anchored({ anchor: key, side, align, gap, focusReturn: key, onDismiss: dismiss }, [
      menu({ key: menuKey ?? key + "-menu", label: title, width, height, header }, rows),
    ]),
  ]);
}

const calendarCell = 32;

/**
 * A month of days to pick from. `cursor` is the day the keyboard is on, and its month is the one
 * shown; `focused` puts the focus there. Days before `min` stay off.
 */
function calendar({ key, selected, cursor, min, today, focused, onCursor, onSelect }) {
  const first = dateNumber(min);
  const move = (days, months) => {
    const next = movedDate(cursor, days, months);
    onCursor(dateNumber(next) < first ? min : next, true);
  };
  const { weekStart } = region();
  const start = { ...cursor, day: 1 };
  const offset = (weekdayOf(start) - weekStart + 7) % 7;
  const days = new Date(Date.UTC(cursor.year, cursor.month + 1, 0)).getUTCDate();
  const same = (a, b) => !!a && !!b && dateNumber(a) === dateNumber(b);
  const turn = (months, title, symbol, allowed) =>
    iconButton({
      key: key + "-" + symbol,
      title,
      symbol,
      color: allowed ? "icon-base" : "icon-weaker",
      hover: allowed ? "surface-hover" : undefined,
      onPress: allowed
        ? () => {
            const next = movedDate(cursor, 0, months);
            onCursor(dateNumber(next) < first ? min : next, false);
          }
        : undefined,
    });
  const dayKey = (date) => key + "-" + [date.year, date.month + 1, date.day].join("-");
  const day = (index) => {
    const number = index - offset + 1;
    if (number < 1 || number > days) return ui.box({ w: calendarCell, h: calendarCell });
    const date = { ...start, day: number };
    const off = dateNumber(date) < first;
    const chosen = same(date, selected);
    const id = dayKey(date);
    const reached = focused && same(date, cursor);
    return ui.row(
      {
        key: id,
        role: "button",
        label:
          dayNames[weekdayOf(date)] +
          ", " +
          monthNames[date.month] +
          " " +
          number +
          ", " +
          date.year,
        selected: chosen,
        ...(off
          ? { disabled: true }
          : {
              onPress: () => onSelect(date),
              focusable: same(date, cursor),
              hover: chosen ? "surface-inverse-hover" : "surface-hover",
              press: chosen ? "surface-inverse-hover" : "surface-press",
              hoverTransition: 0.075,
            }),
        w: calendarCell,
        h: calendarCell,
        center: true,
        radius: radius.lg,
        fill: chosen ? "surface-inverse" : reached ? "surface-hover" : undefined,
        enter: "none",
        exit: "none",
      },
      [
        label(String(number), "control", {
          tabular: true,
          weight: chosen || same(date, today) ? 500 : 400,
          color: chosen
            ? "text-on-inverse"
            : off
              ? "text-weaker"
              : same(date, today)
                ? "text-interactive"
                : "text-strong",
        }),
        reached
          ? ui.shortcuts({ keys: [], focus: id, onPress() {} }, [
              ui.box({
                key: id + "-reached",
                pin: { left: 0, top: 0 },
                enter: "none",
                exit: "none",
              }),
            ])
          : null,
      ],
    );
  };
  const intoWeek = (weekdayOf(cursor) - weekStart + 7) % 7;
  const steps = [[-1], [1], [-7], [7], [0, -1], [0, 1], [-intoWeek], [6 - intoWeek]];
  return ui.col({ key, gap: 8, shrink: false }, [
    ui.row({ h: 28, align: "center", shrink: false, pl: 8 }, [
      label(monthNames[cursor.month] + " " + cursor.year, "control", {
        weight: 500,
        color: "text-strong",
        grow: 1,
      }),
      toolbarActions([
        turn(-1, "Previous month", "left", dateNumber(start) > first),
        turn(1, "Next month", "right", true),
      ]),
    ]),
    ui.shortcuts(
      {
        keys: ["left", "right", "up", "down", "pageup", "pagedown", "home", "end"],
        focus: dayKey(cursor),
        onPress: ({ index }) => move(...steps[index]),
      },
      [
        ui.col({ shrink: false }, [
          ui.row(
            { shrink: false, h: 24, align: "center" },
            Array.from({ length: 7 }, (_, index) =>
              ui.row({ w: calendarCell, center: true }, [
                label(dayNames[(weekStart + index) % 7].slice(0, 2), "meta"),
              ]),
            ),
          ),
          ...Array.from({ length: 6 }, (_row, week) =>
            ui.row(
              { shrink: false },
              Array.from({ length: 7 }, (_cell, index) => day(week * 7 + index)),
            ),
          ),
        ]),
      ],
    ),
  ]);
}

function settingsControls(children) {
  const controls = children.filter(Boolean);
  return controls.length > 1
    ? ui.row({ align: "center", gap: settingsControlGap, shrink: false }, controls)
    : (controls[0] ?? null);
}

function formRow({ key, title, detail, hint, vertical = false }, children) {
  const list = Array.isArray(children) ? children : children ? [children] : [];
  if (vertical) {
    return ui.col(
      {
        ...(key ? { key } : {}),
        w: "full",
        gap: 6,
        shrink: false,
      },
      [
        title ? label(title, "control", { weight: 500, color: "text-strong" }) : null,
        detail ? label(detail, "meta", { color: "text-weak", wrap: true }) : null,
        ...list,
        hint ? label(hint, "meta", { color: "text-weaker", wrap: true }) : null,
      ],
    );
  }
  return ui.row(
    {
      ...(key ? { key } : {}),
      w: "full",
      minH: 40,
      align: "center",
      gap: 12,
      shrink: false,
    },
    [
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        title ? label(title, "setting", { truncate: true }) : null,
        detail ? label(detail, "hint", { wrap: true }) : null,
        hint ? label(hint, "hint", { color: "text-weaker", wrap: true }) : null,
      ]),
      settingsControls(list),
    ],
  );
}

function settingRow({ key, title, detail, hint, leading }, children) {
  const list = Array.isArray(children) ? children : [children];
  return ui.row(
    {
      ...(key ? { key } : {}),
      w: "full",
      minH: 48,
      ...(detail || hint ? { py: 8 } : {}),
      align: "center",
      gap: 12,
      shrink: false,
    },
    [
      leading ?? null,
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        title ? label(title, "setting", { truncate: true }) : null,
        detail ? label(detail, "hint", { wrap: true }) : null,
        hint ? label(hint, "hint", { color: "text-weaker", wrap: true }) : null,
      ]),
      settingsControls(list),
    ],
  );
}

/** Takes an optional comment on what a person pointed at: a passage, or part of a page. */
function commentBox({ key, field, label: name, width = 320, text, onText, cancel, save, send }) {
  const submit = ({ primary }) => (primary && send ? send() : save());
  return ui.col(
    {
      key: key + "-editor",
      role: "dialog",
      label: name,
      w: width,
      pad: 12,
      gap: 12,
      radius: radius.panel,
      fill: "surface-floating",
      shadow: "floating",
    },
    [
      ui.box({ w: "full", minH: 44 }, [
        ui.textField({
          id: field,
          placeholder: "Add an optional comment",
          maxLines: 5,
          autoFocus: true,
          transient: true,
          initial: text,
          quiet: true,
          keepText: true,
          onChange: ({ text: typed }) => onText(typed),
          onSubmit: submit,
          onSubmitBlank: submit,
          onEscape: cancel,
        }),
      ]),
      dialogActions([
        button({
          key: key + "-cancel",
          title: "Cancel",
          compact: true,
          quiet: true,
          onPress: cancel,
        }),
        button({
          key: key + "-save",
          title: "Save",
          compact: true,
          primary: true,
          keys: shortcuts.text({ key: "enter" }),
          onPress: save,
        }),
        send
          ? button({
              key: key + "-send",
              title: "Send",
              compact: true,
              keys: shortcuts.text({ key: "enter", modKey: true }),
              onPress: send,
            })
          : null,
      ]),
    ],
  );
}

/** A place in the rail of a dialog. */
function railItem({ key, title, symbol, leading, trailing, active, onPress }) {
  return ui.row(
    {
      key,
      role: "button",
      label: title,
      selected: active,
      onPress,
      focusable: true,
      hoverTransition: 0.075,
      w: "full",
      h: 32,
      px: 9,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.lg,
      fill: active ? "surface-2" : undefined,
      hover: active ? undefined : "surface-hover",
      press: "surface-press",
    },
    [
      leading ?? icon(symbol, active ? "text-strong" : "icon-base", 16, "grid", undefined, active),
      label(title, "settingGroup", {
        weight: active ? 500 : 400,
        color: active ? "text-strong" : "text-weak",
        grow: 1,
        minW: 0,
        truncate: true,
      }),
      trailing,
    ],
  );
}

function dialogActions(children, { key } = {}) {
  return ui.row(
    { ...(key ? { key } : {}), w: "full", align: "center", justify: "end", gap: toolbarLayout.gap },
    children,
  );
}

function dialog(
  {
    key,
    modalKey,
    title,
    titleStyle = "card",
    subtitle,
    subtitleKey,
    label: ariaLabel,
    width = 460,
    height,
    minH,
    maxW,
    maxH,
    focusReturn,
    onDismiss,
    onPrimarySubmit,
    pending = false,
    submit,
    cancelKey = key + "-cancel",
    cancelTitle = "Cancel",
    cancelDisabled = false,
    onCancel = onDismiss,
    closeKey,
    closeDisabled = false,
    hideClose = false,
    leadingHeader,
    trailingHeader,
    header,
    headerDivider = false,
    scrollY = false,
    flush = false,
    footer,
    footerLeft,
    rail,
    railDivider = true,
    overlay,
  },
  children = [],
) {
  const items = Array.isArray(children) ? children : children ? [children] : [];
  const primary = submit ? (submit.disabled ? undefined : submit.onPress) : onPrimarySubmit;
  const footerItems = submit
    ? [
        button({
          key: cancelKey,
          title: cancelTitle,
          compact: true,
          disabled: pending || cancelDisabled,
          onPress: onCancel,
        }),
        button({
          key: submit.key ?? key + "-submit",
          title: submit.title,
          compact: true,
          primary: true,
          disabled: pending || !primary,
          onPress: primary,
        }),
      ]
    : Array.isArray(footer)
      ? footer
      : footer
        ? [footer]
        : [];
  const hasFooter = footerItems.length > 0 || !!footerLeft;
  const overlays = Array.isArray(overlay) ? overlay : overlay ? [overlay] : [];

  const closeInset = (toolbarLayout.size - 16) / 2;
  const closeControl =
    !hideClose && onDismiss
      ? iconButton({
          key: closeKey ?? (key ? key + "-close" : "dialog-close"),
          title: "Close",
          symbol: "close",
          color: "icon-weak",
          onPress: pending || closeDisabled ? undefined : onDismiss,
        })
      : null;

  const hasCustomHeader = header !== undefined;
  const scrollTopInset = scrollY && !headerDivider && !hasCustomHeader && items.length > 0 ? 2 : 0;
  const headerNode = hasCustomHeader
    ? header
    : title || subtitle || leadingHeader || trailingHeader || closeControl
      ? ui.row(
          {
            w: "full",
            ...(headerDivider
              ? { h: 52, align: "center" }
              : {
                  pt: 18,
                  pb: items.length ? 12 - scrollTopInset : 18,
                  align: subtitle ? "start" : "center",
                }),
            pl: 20,
            pr: closeControl ? 20 - closeInset : 20,
            gap: 10,
            shrink: false,
          },
          [
            ...(Array.isArray(leadingHeader)
              ? leadingHeader
              : leadingHeader
                ? [leadingHeader]
                : []),
            title || subtitle
              ? ui.col({ grow: 1, minW: 0, gap: subtitle ? 4 : 0 }, [
                  title
                    ? label(title, titleStyle, { truncate: !subtitle, wrap: !!subtitle })
                    : null,
                  subtitle ? label(subtitle, "prose", { key: subtitleKey, wrap: true }) : null,
                ])
              : ui.box({ grow: 1 }),
            trailingHeader || closeControl
              ? toolbarActions([
                  ...(Array.isArray(trailingHeader) ? trailingHeader : [trailingHeader]),
                  closeControl,
                ])
              : null,
          ],
        )
      : null;

  const footerNode = hasFooter
    ? ui.row(
        {
          key: key ? key + "-footer" : undefined,
          w: "full",
          h: 52,
          px: 20,
          align: "center",
          justify: "end",
          gap: toolbarLayout.gap,
          shrink: false,
        },
        [
          footerLeft
            ? ui.row(
                { grow: 1, minW: 0, align: "center", gap: toolbarLayout.gap },
                Array.isArray(footerLeft) ? footerLeft : [footerLeft],
              )
            : null,
          ...footerItems,
        ],
      )
    : null;

  const shellProps = {
    key,
    role: "dialog",
    label: ariaLabel ?? title,
    ...(width != null ? { w: width } : {}),
    ...(height != null ? { h: height } : {}),
    ...(minH != null ? { minH } : {}),
    ...(maxW != null ? { maxW } : {}),
    ...(maxH != null ? { maxH } : {}),
    fill: "surface-floating",
    radius: radius.panel,
    shadow: "overlay",
  };

  const showHeaderDivider = (headerDivider || hasCustomHeader) && !!headerNode;
  const bodyNodes = flush
    ? items
    : items.length
      ? [
          ui.col(
            {
              key: "dialog-body",
              w: "full",
              ...(height ? { grow: 1 } : {}),
              minH: 0,
              shrink: true,
              ...(scrollY ? { scrollY: true } : {}),
              px: 20,
              pt: showHeaderDivider || !headerNode ? 16 : scrollTopInset,
              pb: 18,
              gap: 12,
            },
            items,
          ),
        ]
      : [];

  const mainPane = ui.col(
    {
      ...(rail ? { grow: 1, minW: 0 } : { w: "full" }),
      ...(height ? { h: "full" } : {}),
      ...(minH && !rail ? { minH } : {}),
      ...(maxH && !rail ? { maxH } : {}),
      ...(!rail ? { radius: radius.panel, clip: true } : {}),
    },
    [
      headerNode,
      showHeaderDivider ? divider() : null,
      ...bodyNodes,
      footerNode ? divider({ key: key ? key + "-footer-divider" : undefined }) : null,
      footerNode,
    ],
  );
  const body = rail
    ? ui.row(
        {
          w: "full",
          ...(height ? { h: "full" } : {}),
          ...(minH ? { minH } : {}),
          ...(maxH ? { maxH } : {}),
          radius: radius.panel,
          clip: true,
        },
        [rail, railDivider ? divider({ vertical: true }) : null, mainPane],
      )
    : mainPane;
  const content = ui.box(shellProps, [body, ...overlays]);

  return ui.modal(
    {
      ...(modalKey ? { key: modalKey } : {}),
      focusReturn,
      onDismiss: pending ? undefined : onDismiss,
      onPrimarySubmit: pending || submit?.keyboard === false ? undefined : primary,
    },
    [content],
  );
}

function confirmDialog(
  {
    key,
    width = 400,
    footerLeft,
    title,
    message,
    messageKey,
    confirmKey = key + "-confirm",
    confirmTitle = "Delete",
    danger = true,
    confirmSymbol = danger ? "delete" : null,
    cancelKey = key + "-cancel",
    cancelTitle = "Cancel",
    disabled = false,
    confirmDisabled = false,
    focusReturn,
    onCancel,
    onConfirm,
  },
  children,
) {
  const cancel = button({
    key: cancelKey,
    title: cancelTitle,
    compact: true,
    disabled,
    onPress: onCancel,
  });
  return dialog(
    {
      key,
      modalKey: "confirm-" + key,
      title,
      subtitle: message,
      subtitleKey: messageKey,
      width,
      footerLeft,
      hideClose: true,
      focusReturn,
      pending: disabled,
      onDismiss: onCancel,
      footer: [
        ui.menuRow({ id: cancelKey, autoFocus: true }, [cancel]),
        onConfirm
          ? iconTextButton({
              key: confirmKey,
              title: confirmTitle,
              symbol: confirmSymbol,
              danger,
              primary: !danger,
              compact: true,
              disabled: disabled || confirmDisabled,
              onPress: onConfirm,
            })
          : null,
      ],
    },
    children,
  );
}

function splitButton({
  key,
  title,
  name = title,
  symbol,
  options,
  open,
  primary = false,
  disabled = false,
  optionsDisabled = false,
  reason,
  onPress,
  onOptions,
}) {
  const emphasized = primary && !disabled;
  const ink = disabled ? "text-weaker" : emphasized ? "text-on-inverse" : "text-strong";
  const optionsInk = optionsDisabled ? "icon-weaker" : emphasized ? "text-on-inverse" : "icon-base";
  const hover = emphasized ? "surface-inverse-hover" : "surface-2";
  const press = emphasized ? "surface-inverse-hover" : "surface-press";
  return ui.row(
    {
      key: key + "-split",
      h: toolbarLayout.size,
      align: "center",
      shrink: false,
      radius: control.radius,
      fill: emphasized ? "surface-inverse" : "surface-hover",
      shadow: emphasized ? "primary" : control.shadow,
    },
    [
      withTooltip(
        ui.row(
          {
            key,
            role: "button",
            label: name,
            ...action(disabled ? undefined : onPress),
            h: toolbarLayout.size,
            px: 10,
            gap: 6,
            align: "center",
            radius: control.radius,
            hover: disabled ? undefined : hover,
            press: disabled ? undefined : press,
          },
          [
            symbol ? icon(symbol, ink, 14) : null,
            label(title, "control", { weight: 500, color: ink }),
          ],
        ),
        reason ?? (name === title ? null : name),
        { side: "bottom" },
      ),
      ui.box({
        w: 1,
        h: 14,
        shrink: false,
        fill: emphasized ? "surface-inverse-hover" : "border-base",
      }),
      withTooltip(
        ui.row(
          {
            key: key + "-options",
            role: "button",
            label: options,
            selected: open,
            ...action(optionsDisabled ? undefined : onOptions),
            w: 22,
            h: toolbarLayout.size,
            center: true,
            shrink: false,
            radius: control.radius,
            fill: open ? press : undefined,
            hover: optionsDisabled ? undefined : hover,
            press: optionsDisabled ? undefined : press,
          },
          [icon("down", optionsInk, 12)],
        ),
        options,
        { side: "bottom" },
      ),
    ],
  );
}

function hoverActions(status, actions, held, minW = 22) {
  return ui.row({ minW, h: 22, shrink: false, align: "center", justify: "end" }, [
    ui.hideOnHover([ui.row({ align: "center", gap: 6, opacity: held ? 0 : undefined }, status)]),
    ui.row(
      {
        pin: { left: 0, right: 0, top: 0, bottom: 0 },
        align: "center",
        justify: "end",
        gap: 4,
        hoverTransition: 0,
        revealOnHover: !held,
      },
      actions(held),
    ),
  ]);
}

function toolbarActions(children) {
  return ui.row({ align: "center", shrink: false, gap: toolbarLayout.gap }, children);
}

function syncStatus({ key, syncedAt, syncing = false, compact = false, onRefresh }) {
  return ui.row({ align: "center", shrink: false, gap: toolbarLayout.groupGap }, [
    syncedAt && !compact
      ? label("Synced " + ago(syncedAt).toLowerCase(), "meta", {
          key: key + "-last-sync",
          shrink: false,
        })
      : null,
    button({
      key: key + "-refresh",
      title: "Refresh",
      symbol: "reload",
      spinning: syncing,
      disabled: !onRefresh,
      onPress: () => {
        if (!syncing) onRefresh();
      },
    }),
  ]);
}

function toolbar(children, key = "surface-toolbar") {
  return ui.row(
    {
      key,
      w: "full",
      h: 44,
      pl: 8,
      pr: 12,
      align: "center",
      gap: toolbarLayout.groupGap,
      shrink: false,
    },
    children,
  );
}

function searchField({ leading, ...field }, clear, inline = false, compact = false) {
  return ui.row(
    {
      ...(inline
        ? { gap: leading ? menuLayout.gap : 8, align: "center" }
        : {
            ...control,
            ...(compact ? { h: toolbarLayout.size } : {}),
            fill: "bg-base",
            shadow: "track",
            px: 9,
            clip: true,
          }),
      key: field.id + "-search",
      grow: 1,
      minW: 0,
    },
    [
      leading ?? icon("find", "icon-weak", 14),
      ui.col({ grow: 1, minW: 0 }, [ui.textField({ transient: true, maxLines: 1, ...field })]),
      clear
        ? iconButton({
            key: field.id + "-clear",
            title: "Clear search",
            symbol: "close",
            size: 20,
            onPress: clear,
          })
        : null,
    ],
  );
}

function findButton(key, title, find, setFind, context = {}) {
  function show() {
    setFind(
      find
        ? { ...find, revision: find.revision + 1 }
        : { query: "", index: 0, matches: [], revision: 0 },
    );
  }
  return ui.shortcuts({ commands: ["chat.find"], context, onPress: show }, [
    iconButton({
      key,
      title,
      symbol: "find",
      pressed: !!find,
      onPress: find ? () => setFind(null) : show,
    }),
  ]);
}

function findBar(key, find, lines, dismiss) {
  const prefix = find.search ? key + "-" : "";
  const result = find.search ? find.result : find;
  const count = find.search ? result?.total : find.matches.length;
  const canStep = count && (!find.search || result.query === find.query.trim());
  function step(delta, refocus = true) {
    if (refocus) find.revision++;
    if (!canStep) return;
    const next = ((find.pending?.index ?? result.index) + count + delta) % count;
    if (find.search) find.search(find.query, next);
    else find.index = next;
  }
  const floating = !!find.search;
  const size = floating ? 24 : toolbarLayout.size;
  const children = [
    searchField(
      {
        id: "find-" + key,
        focusRequest: find.revision,
        placeholder: find.placeholder ?? (floating ? "Find in thread" : "Find"),
        autoFocus: true,
        initial: find.query,
        onChange: ({ text }) => {
          if (find.search) return find.search(text);
          find.query = text;
          find.index = 0;
          const needle = text.toLowerCase();
          find.matches = [];
          if (needle)
            lines.forEach((line, index) => {
              if (line.toLowerCase().includes(needle)) find.matches.push(index + 1);
            });
        },
        onHistory: ({ step: delta }) => step(delta, false),
        onEscape: dismiss,
      },
      null,
      floating,
    ),
    ui.row({ w: 16 * String(count ?? 0).length + 12, center: true, shrink: false }, [
      find.query.trim() && count != null
        ? label((count ? result.index + 1 : 0) + " / " + count, "meta", {
            key: prefix + "match-count",
            tabular: true,
          })
        : null,
    ]),
    toolbarActions([
      iconButton({
        key: prefix + "find-previous",
        title: "Previous match",
        symbol: floating ? "up" : "left",
        size,
        onPress: canStep ? () => step(-1) : undefined,
      }),
      iconButton({
        key: prefix + "find-next",
        title: "Next match",
        symbol: floating ? "down" : "right",
        size,
        onPress: canStep ? () => step(1) : undefined,
      }),
      iconButton({
        key: prefix + "find-dismiss",
        title: "Close search",
        size,
        symbol: "close",
        onPress: dismiss,
      }),
    ]),
  ];
  if (floating)
    return ui.col(
      {
        key: prefix + "find",
        w: 280,
        fill: "surface-floating",
        radius: radius.panel,
        shadow: "floating",
        enter: "none",
        exit: "none",
      },
      [
        ui.row(
          {
            key: prefix + "find-bar",
            w: "full",
            h: 40,
            pl: 10,
            pr: 6,
            gap: toolbarLayout.groupGap,
            align: "center",
          },
          children,
        ),
        find.error
          ? label(find.error, "control", { color: "status-danger", px: 10, pb: 10, wrap: true })
          : null,
      ],
    );
  return ui.motion({ key: "find", w: "full", shrink: false, instantEntrances: true }, [
    toolbar(children, "find-bar"),
  ]);
}

/** The mark of what opens in place. Rune blurs a rotated icon, so each side has its own. */
function chevron(open, { size = 12, color = "text-weaker", hoverGroupColor } = {}) {
  return ui.row({ w: size, h: size, center: true, shrink: false }, [
    icon(open ? "down" : "right", color, size, "grid", hoverGroupColor),
  ]);
}

function disclosureTitle(title, open) {
  return ui.row({ grow: 1, minW: 0, align: "center", gap: toolbarLayout.gap }, [
    title,
    open === undefined
      ? null
      : chevron(open, { size: 10, color: "icon-weak", hoverGroupColor: "text-strong" }),
  ]);
}

function sidebarHeading({ title, open, leading, trailing, end }, props = {}) {
  return ui.row(
    {
      w: "full",
      h: 26,
      shrink: false,
      align: "center",
      gap: sidebarLayout.inner,
      pl: sidebarLayout.inner,
      pr: end ? sidebarLayout.axis - sidebarLayout.lead / 2 : sidebarLayout.inner,
      ...props,
    },
    [
      leading ? lead(leading) : null,
      disclosureTitle(
        label(title, "section", { truncate: true, hoverGroupColor: "text-strong" }),
        open,
      ),
      trailing,
      end,
    ],
  );
}

function disclosure(key, title, count, open, leading) {
  return sidebarHeading(
    { title, open, leading, trailing: label(String(count), "meta", { tabular: true }) },
    {
      key,
      enter: "none",
      exit: "none",
      focusable: true,
      hoverGroup: true,
      hoverTransition: 0.075,
      role: "button",
      label: title,
      radius: radius.lg,
    },
  );
}

function layer(order, child) {
  return ui.layer({ order }, [child]);
}

const accessLevels = {
  "read-only": { title: "Read only", symbol: "eye" },
  "approval-required": { title: "Ask for approval", symbol: "ask" },
  "auto-accept-edits": { title: "Accept edits", symbol: "accept-edits" },
  auto: { title: "Approve for me", symbol: "access" },
  "full-access": { title: "Full access", symbol: "full-access", warning: true },
};

function selection(group, selected, corner = tabRadius(), raised = true) {
  if (!selected) {
    return ui.box({
      pin: { left: 0, top: 0, right: 0, bottom: 0 },
      enter: "none",
      exit: "none",
    });
  }
  const key = "selection-" + group;
  return ui.motion(
    {
      key,
      matched: key,
      matchedInPlace: true,
      pin: { left: 0, top: 0, right: 0, bottom: 0 },
      radius: corner,
      fill: "surface-2",
      shadow: raised ? "raised" : undefined,
      enter: "none",
      exit: "none",
    },
    [],
  );
}

function segments(options, value, onChange, group, compact = false, subject = "") {
  return ui.row(
    {
      ...track,
      gap: 2,
      h: control.h,
      ...(group ? { key: group, grow: compact ? 0 : 1, role: "radiogroup" } : {}),
    },
    options.map(({ key, title, detail, maxW, symbol, count, warning, alert }, index) => {
      const selected = key === value;
      const id = group ? group + "-" + key : key;
      const pin = {
        left: index ? 1 : 0,
        right: index + 1 < options.length ? 1 : 0,
        top: 0,
        bottom: 0,
      };
      const tone = warning ? "status-warning" : selected ? "text-strong" : "text-weak";
      const iconTone = warning ? "status-warning" : selected ? "icon-strong" : "icon-base";
      const tab = ui.row(
        {
          key: id,
          role: group ? "radio" : "button",
          label: [title, detail, count].filter(Boolean).join(", "),
          selected,
          h: tabSize,
          ...(detail !== undefined
            ? { px: 10, minW: 0, maxW }
            : compact
              ? { px: 10, shrink: false }
              : group
                ? { grow: 1, minW: 0, maxW, px: 5 }
                : { px: 11, shrink: false }),
          gap: symbol || alert ? 6 : count || detail ? 5 : 0,
          center: true,
          focusable: true,
          radius: tabRadius(),
          press: "surface-press",
          hoverGroup: true,
          hoverTransition: 0.075,
          onPress() {
            onChange(key);
          },
        },
        [
          selection((group || options[0].key) + subject, selected),
          ...face(id, pin, tabRadius(), false),
          symbol ? icon(symbol, iconTone, 14) : null,
          compact && symbol && !selected
            ? null
            : label(title, "control", {
                color: tone,
                weight: 500,
                truncate: true,
                minW: 0,
              }),
          detail
            ? ui.row({ shrink: false, maxW: maxW && maxW * 0.45 }, [
                label(detail, "meta", { truncate: true, minW: 0 }),
              ])
            : null,
          count ? label(String(count), "count", { tabular: true }) : null,
          alert
            ? ui.box({
                w: 6,
                h: 6,
                radius: 3,
                shrink: false,
                fill: alert === true ? "status-danger" : alert,
              })
            : null,
        ],
      );
      const wrapped = withTooltip(tab, detail ? title + " · " + detail : title);
      return selected ? layer(-1, wrapped) : wrapped;
    }),
  );
}

function selectTrigger({
  symbol,
  symbolColor,
  valueColor,
  key,
  title,
  valueText,
  valueNode,
  open,
  compact = false,
  fill = false,
  shrink = false,
  disabled,
  tooltip: tip = fill ? false : undefined,
  tooltipSide,
  onPress,
}) {
  const node = ui.row(
    {
      key,
      role: "button",
      label: title + ": " + valueText,
      selected: open,
      ...(disabled ? { disabled: true } : { onPress, focusable: true, hoverTransition: 0.1 }),
      h: compact ? 28 : control.h,
      px: compact ? 10 : 12,
      gap: 6,
      align: "center",
      shrink,
      ...(shrink ? { minW: 0 } : {}),
      ...(fill ? { w: "full" } : {}),
      radius: radius.lg,
      shadow: "button",
      fill: open ? "surface-press" : "surface-hover",
      hover: disabled ? undefined : "surface-2",
      press: "surface-press",
    },
    [
      symbol
        ? icon(symbol, disabled ? "icon-weaker" : (symbolColor ?? "icon-base"), compact ? 14 : 16)
        : null,
      valueNode ??
        label(valueText, "control", {
          color: disabled ? "text-weaker" : (valueColor ?? "text-strong"),
          ...(fill ? { grow: 1, minW: 0 } : { maxW: 240, ...(shrink ? { minW: 0 } : {}) }),
          truncate: true,
        }),
      icon("down", disabled ? "icon-weaker" : "icon-base", 12),
    ],
  );
  const tipText = tip === false ? null : (tip ?? (title ? title + ": " + valueText : valueText));
  return withTooltip(node, tipText, { side: tooltipSide });
}

function badge(value) {
  return ui.row({ minW: 18, h: 18, px: 5, center: true, fill: "accent", radius: 9 }, [
    label(String(value), "count", { color: "text-on-accent", weight: 600, tabular: true }),
  ]);
}

const agentIcons = {
  "claude-acp": "claude",
  copilot: "copilot",
  "github-copilot-cli": "copilot",
  opencode: "opencode",
  "opencode-v2": "opencode",
  claudeAgent: "claude",
  codex: "codex",
  "codex-acp": "codex",
  grok: "grokBuild",
  grokBuild: "grokBuild",
  cursor: "grokBuild",
  antigravity: { image: "provider-icon://antigravity" },
  "antigravity-acp": { image: "provider-icon://antigravity" },
  gemini: "gemini",
  goose: "goose",
  qwen: "qwen",
  "qwen-code": "qwen",
  kimi: "kimi",
  "kimi-code": "kimi",
  "mistral-vibe": "mistral-vibe",
  auggie: "auggie",
  kiro: "kiro",
  fx: "fx",
  pi: "pi",
  "pi-acp": "pi",
  muse: "muse",
  ollama: "ollama",
  openrouter: "openrouter",
  acpRegistry: "acp",
};

const providerAccentColors = ["blue", "purple", "pink", "red", "orange", "yellow", "green", "cyan"];

function providerAccentDot(accentColor, size = 6) {
  const token = accentColor && avatarOf[accentColor];
  if (!token) return null;
  return ui.box({
    w: size,
    h: size,
    radius: size / 2,
    fill: "avatar-" + token,
    shrink: false,
  });
}

function agentIcon(driver, size = 16, fallback = driver, accentColor = null) {
  const entry = agentIcons[fallback] ?? agentIcons[driver];
  const base =
    typeof entry === "string"
      ? icon(entry, "icon-strong", size)
      : entry && typeof entry === "object" && entry.image
        ? ui.image({ src: entry.image, size, radius: 0 }, [])
        : fallback === null
          ? null
          : tile({ title: fallback, projectIcon: null }, size);
  if (!base) return null;
  const dotSize = Math.max(6, Math.round(size * 0.38));
  const dot = providerAccentDot(accentColor, dotSize);
  if (!dot) return base;
  return ui.box({ w: size, h: size, shrink: false, center: true }, [
    base,
    ui.box(
      {
        pin: { right: -1, bottom: -1 },
        radius: dotSize / 2 + 1,
        border: "surface-1",
        borderWidth: 1,
      },
      [dot],
    ),
  ]);
}

/** The name of an agent's icon, for a link to say which one it is. */
function agentSymbol(driver, provider) {
  const entry = agentIcons[provider] ?? agentIcons[driver];
  return entry?.image?.slice("provider-icon://".length) ?? entry ?? "agent";
}

function providerIcon(thread, driver, size = 16) {
  return agentIcon(driver, size, thread.providerInstanceId);
}

const nameColors = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
];

const avatarOf = {
  gray: "gray",
  red: "red",
  rose: "red",
  orange: "orange",
  amber: "orange",
  yellow: "yellow",
  lime: "yellow",
  green: "green",
  emerald: "green",
  teal: "cyan",
  cyan: "cyan",
  sky: "cyan",
  blue: "blue",
  indigo: "blue",
  violet: "purple",
  purple: "purple",
  fuchsia: "pink",
  pink: "pink",
};

function nameColor(name) {
  const seed = name.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) index = (index * 31 + glyph.codePointAt(0)) % nameColors.length;
  return nameColors[index];
}

function monogram(name) {
  const words =
    name
      .normalize("NFKC")
      .trim()
      .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
  const first = words[0];
  if (!first) return "PR";
  const glyphs = first.match(/\P{M}\p{M}*/gu);
  if (/^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(glyphs[0]))
    return glyphs[0];
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? words.at(-1).match(/\P{M}\p{M}*/u)[0] : glyphs.at(-1));
  return (glyphs[0] + second).toUpperCase();
}

const marks = new Map();

function mark(title) {
  let value = marks.get(title);
  if (!value) {
    value = { color: nameColor(title), letter: monogram(title).match(/\P{M}\p{M}*/u)[0] };
    marks.set(title, value);
  }
  return value;
}

const pickable = new Set(["folder", "search", "inbox", "branch", "machines"]);

const noProject = { id: null, title: "No project", noProject: true };

function tile(project, size = 20) {
  if (project.noProject) return icon("folder", "icon-weak", size);
  const { title, projectIcon, faviconPath, workspaceRoot } = project.look ?? project;
  return identityTile(title, size, projectIcon, faviconPath, workspaceRoot);
}

function tileRadius(size) {
  return size <= 16 ? radius.sm : radius.md;
}

function avatarFill(color) {
  return {
    fill: "avatar-" + avatarOf[color],
    gradient: ["avatar-sheen", "avatar-shade"],
    angle: 180,
  };
}

function avatarRing(corner) {
  return ui.box({
    pin: { left: 0, right: 0, top: 0, bottom: 0 },
    radius: corner,
    border: "avatar-ring",
    borderWidth: 0.5,
  });
}

function identityTile(name, size, chosen, src, cwd) {
  const corner = tileRadius(size);
  if (chosen?.kind === "emoji") {
    return ui.row({ w: size, h: size, center: true, shrink: false }, [
      ui.text(chosen.emoji, { size: Math.floor(size * 0.75), lineHeight: size }),
    ]);
  }
  const color = chosen?.color ?? mark(name).color;
  const glyph =
    chosen?.kind === "lucide" && pickable.has(chosen.name)
      ? icon(chosen.name, "avatar-text", size - 2 * Math.round(size * 0.2))
      : ui.text(
          chosen?.kind === "monogram" ? chosen.text.match(/\P{M}\p{M}*/u)[0] : mark(name).letter,
          {
            size: 10,
            lineHeight: 12,
            weight: 700,
            color: "avatar-text",
          },
        );
  const letter = ui.row(
    {
      w: size,
      h: size,
      center: true,
      radius: corner,
      ...avatarFill(color),
    },
    [glyph],
  );
  const picture = !chosen && src ? ui.image({ src, cwd, size, radius: corner }, [letter]) : letter;
  return ui.box({ w: size, h: size, shrink: false }, [picture, avatarRing(corner)]);
}

function spaceTile(space, size, options) {
  const content = identityTile(space.name, size, space.color && { color: space.color });
  return options ? withStatus(content, size, tileRadius(size), options) : content;
}

function botPortrait(name, appearance, size, options = {}) {
  if (!appearance?.face) return avatar(name, appearance?.color ?? "blue", size, options);
  const content = require("./bot-avatar").portrait(appearance, size, options.state);
  return options.needsYou ? withStatus(content, size, 0, { needsYou: true }) : content;
}

function avatar(name, color, size, { src, ...options } = {}) {
  const letter = ui.row(
    { w: size, h: size, center: true, radius: size / 2, ...avatarFill(color) },
    [
      ui.text(name[0], {
        size: size > 32 ? 24 : 10,
        lineHeight: size > 32 ? 28 : 12,
        weight: 600,
        color: "avatar-text",
      }),
    ],
  );
  const content = src
    ? ui.box({ w: size, h: size }, [
        ui.image({ src, size, radius: size / 2 }, [letter]),
        avatarRing(size / 2),
      ])
    : letter;
  return withStatus(content, size, size / 2, options);
}

function withStatus(
  content,
  size,
  corner,
  { working = false, needsYou = false, halo = 0, haloFill = "bg-weak" } = {},
) {
  const around = (inset, props) =>
    ui.box({
      pin: { left: -inset, right: -inset, top: -inset, bottom: -inset },
      radius: corner + inset,
      ...props,
    });
  return ui.box({ w: size, h: size, shrink: false }, [
    halo ? around(halo, { fill: haloFill }) : null,
    content,
    working ? around(2, { border: "text-interactive", borderWidth: 1 }) : null,
    needsYou
      ? ui.box({
          pin: { right: -4, top: -4 },
          w: 12,
          h: 12,
          radius: 6,
          fill: "status-warning",
          border: "bg-weak",
          borderWidth: 2,
        })
      : null,
  ]);
}

function lead(child) {
  return ui.row({ w: sidebarLayout.lead, center: true, shrink: false }, [child]);
}

function trail(child) {
  const w = 2 * (sidebarLayout.axis - sidebarLayout.inner);
  return ui.row({ w, center: true, shrink: false }, [child]);
}

/** What a thread's row says of it, nothing while it is at rest. */
function threadStatus({ needsYou, working, waitingSince }) {
  return needsYou ? "attention" : working ? "working" : waitingSince ? "waiting" : null;
}

const threadStatuses = {
  attention: { text: "Needs attention", color: "status-warning", size: 14 },
  working: { text: "Working", color: "text-interactive", size: 12 },
  waiting: { text: "Waiting on background work", color: "text-interactive", size: 14 },
};

const waitingTurnSeconds = 4;

function threadStatusIcon(status, side) {
  if (!status) return null;
  const { text, color, size } = threadStatuses[status];
  return withTooltip(icon(status, color, size), text, { side });
}

/** How a thread's row ends: that it needs you, how long it has worked or waited, or its age. */
function threadState(thread, { age, live = true, prefix = "" }) {
  const { threadId, waitingSince, working, workingSince } = thread;
  const status = threadStatus(thread);
  const timer = prefix + "elapsed-" + threadId;
  const aged = (color) =>
    age ? label(age, "meta", { shrink: false, tabular: true, color }) : null;
  if (status === "attention")
    return ui.tooltip({ text: threadStatuses.attention.text, side: "right" }, [
      ui.row({ key: prefix + "needs-you-" + threadId, shrink: false }, [
        icon("attention", "status-warning", 14),
      ]),
    ]);
  if (status === "waiting")
    return ui.tooltip({ text: threadStatuses.waiting.text, side: "right" }, [
      ui.row({ key: prefix + "waiting-" + threadId, gap: 4, align: "center", shrink: false }, [
        ui.spin({ id: prefix + "waiting-" + threadId, active: live, seconds: waitingTurnSeconds }, [
          icon("waiting", "text-interactive", 14),
        ]),
        live
          ? elapsed(timer, waitingSince, "meta", { color: "text-interactive" })
          : aged("text-interactive"),
      ]),
    ]);
  if (live && working && workingSince)
    return elapsed(timer, workingSince, "meta", { color: "text-interactive" });
  return aged(working ? "text-interactive" : "text-weaker");
}

/** Where the row at `index` of `drag.rows` is drawn from its place while `drag.row` is dragged. */
function slideOf(drag, index) {
  if (!drag) return { y: 0, held: false };
  const from = drag.rows.indexOf(drag.row);
  if (index === from) return { y: drag.y, held: true };
  const to = from + drag.steps;
  if (index > from && index <= to) return { y: -drag.height, held: false };
  if (index < from && index >= to) return { y: drag.height, held: false };
  return { y: 0, held: false };
}

/** The handle that reorders its row. `along` is the `pitch` of the rows, or the `rows` and this `row`. */
function grip({ key, title, onMove, h = 28, color = "text-weaker", ...along }) {
  const disabled = !onMove;
  return ui.dragHandle({ ...along, onMove }, [
    ui.tooltip({ text: title }, [
      ui.row(
        {
          key,
          role: "button",
          label: title,
          focusable: !disabled,
          disabled,
          w: 20,
          h,
          center: true,
          shrink: false,
          radius: radius.lg,
          hover: disabled ? undefined : "surface-hover",
        },
        [icon("grip", color, 16)],
      ),
    ]),
  ]);
}

function virtualRows(props, source, before = [], footer) {
  const { rowHeights, growsAtEnd, ...list } = source;
  const gap = prepareRows(list, props.switching || props.instantHeight);
  if (growsAtEnd) delete list.rowKey;
  let heights = rowHeights;
  if (gap) {
    const { rowKey, renderRow } = list;
    const index = (i) => (i < gap[0] ? i : i + gap[1]);
    list.rowKey = (i) => rowKey(index(i));
    list.renderRow = (i) => renderRow(index(i));
    if (heights) {
      const shown = (_, i) => i < gap[0] || i >= gap[0] + gap[1];
      heights = { ids: heights.ids.filter(shown), estimates: heights.estimates.filter(shown) };
    }
  }
  if (heights) {
    const { renderRow } = list;
    const { ids } = heights;
    list.renderRow = (i) => {
      const child = renderRow(i);
      return child && ids[i] ? ui.measuredRow({ list: list.key, row: ids[i] }, [child]) : child;
    };
  }
  const children = [...before, ui.virtualList(list)];
  if (footer) children.push(footer);
  return ui.virtualRows(
    {
      ...props,
      list: list.key,
      stickyFooter: !!footer,
      ...(heights ? { rowIds: heights.ids, rowEstimates: heights.estimates } : {}),
    },
    children,
  );
}

/**
 * Spreads a list's first drawing over frames. Each frame draws a few more of the rows in view,
 * and the others hold their place at `height`, so the list keeps its length and scroll offset.
 */
function rowPace({ first, next, height }) {
  let drawn = new Set();
  let finished = false;
  let left = 0;
  let held = 0;
  return {
    reset() {
      drawn = new Set();
      finished = false;
    },
    begin(wait = false) {
      left = wait ? 0 : drawn.size ? next : first;
      held = 0;
    },
    finish() {
      finished = true;
    },
    finished: () => finished,
    covers: (space) => !held || drawn.size * height >= space,
    step: () => drawn.size,
    version: (id, version) => (finished || drawn.has(id) ? version : "held-" + drawn.size),
    row(id, draw) {
      if (!finished && !drawn.has(id)) {
        if (left-- <= 0) {
          held++;
          return ui.box({ w: "full", h: height, shrink: false });
        }
        drawn.add(id);
      }
      return draw();
    },
  };
}

module.exports = {
  optionIndicator,
  rowPace,
  keycap,
  setExtensionIcons,
  iconTextButton,
  privateText,
  settingsSwitch,
  type,
  sidebarLayout,
  titlebar,
  label,
  icon,
  item,
  disclosure,
  chevron,
  disclosureTitle,
  sidebarHeading,
  trail,
  threadState,
  threadStatus,
  threadStatuses,
  threadStatusIcon,
  tile,
  noProject,
  spaceTile,
  avatar,
  botPortrait,
  lead,
  providerIcon,
  agentIcon,
  agentSymbol,
  providerAccentColors,
  providerAccentDot,
  badge,
  control,
  track,
  tabSize,
  tabRadius,
  selection,
  layer,
  accessLevels,
  segments,
  selectTrigger,
  radius,
  button,
  buttonFace,
  iconButton,
  stopMark,
  feedback,
  toastAction,
  toaster,
  undoToast,
  virtualList: ui.virtualList,
  motion: ui.motion,
  hold: ui.hold,
  virtualRows,
  rowWithCalls: ui.rowWithCalls,
  fold: ui.fold,
  scrollOrigin: ui.scrollOrigin,
  scrollStrip: ui.scrollStrip,
  fadeScroll: ui.fadeScroll,
  shimmer: ui.shimmer,
  reveal: ui.reveal,
  spin: ui.spin,
  island: ui.island,
  hoverIntent: ui.hoverIntent,
  contextMenu: ui.contextMenu,
  row: ui.row,
  setRadius,
  setTypography,
  rich: (spans, props = {}) => ui.rich(spans, sized(props)),
  markdown: ui.markdown,
  caretMenu: ui.caretMenu,
  fileIcon: ui.fileIcon,
  citedPassage: ui.citedPassage,
  htmlPage,
  modelPage,
  lacks,
  videoSurface: ui.videoSurface,
  terminalSurface: ui.terminalSurface,
  browserSurface: ui.browserSurface,
  mediaBlock,
  audioStrip,
  pdfCover,
  videoStill,
  image: ui.image,
  zoomImage: ui.zoomImage,
  turn: ui.turn,
  textField: ui.textField,
  toolbar,
  toolbarLayout,
  toolbarActions,
  syncStatus,
  pageHeader,
  divider,
  card,
  chip,
  emptyState,
  sectionHeading,
  fieldError,
  input,
  textarea,
  stepper,
  popover,
  popoverFacts,
  select,
  calendar,
  formRow,
  settingRow,
  settingsControlGap,
  settingsControls,
  dialog,
  railItem,
  commentBox,
  dialogActions,
  confirmDialog,
  searchField,
  searchDivider,
  findButton,
  findBar,
  menu,
  menuLayout,
  menuRow: ui.menuRow,
  menuItem,
  popupMenu,
  menuItems,
  menuDivider,
  menuHeading,
  meterBar,
  dotGrid: ui.dotGrid,
  panZoom: ui.panZoom,
  canvasAction: ui.canvasAction,
  connector: ui.connector,
  progressRing: ui.progressRing,
  elapsed,
  fieldAction: ui.fieldAction,
  submitField: ui.submitField,
  copyText: ui.copyText,
  extensionView: ui.extensionView,
  wrapAnywhere: ui.wrapAnywhere,
  pickFiles: ui.pickFiles,
  dropFiles: ui.dropFiles,
  pickFile: ui.pickFile,
  pickFolder: ui.pickFolder,
  openFolder: ui.openFolder,
  discardDraft: ui.discardDraft,
  openMedia: ui.openMedia,
  openMediaButton,
  fileKind,
  mediaKind,
  mediaViewer,
  audioPlayer: ui.audioPlayer,
  audioKeys: ui.audioKeys,
  openUrl: ui.openUrl,
  shortcuts: ui.shortcuts,
  onLeave: ui.onLeave,
  recordShortcut: ui.recordShortcut,
  keymap: shortcuts,
  dragHandle: ui.dragHandle,
  dragGrip: ui.dragGrip,
  floatingBox: ui.floatingBox,
  measured: ui.measured,
  grip,
  slideRow: ui.slideRow,
  slideOf,
  col: ui.col,
  backdrop: ui.backdrop,
  /** Keeps presses off what it is drawn over, and gives them to `field`. The wheel still scrolls. */
  cover: ui.cover,
  box: ui.box,
  slot: ui.slot,
  anchored: ui.anchored,
  windowDrag: ui.windowDrag,
  scrollToBottom: ui.scrollToBottom,
  selectionToolbar: ui.selectionToolbar,
  slideWidth: ui.slideWidth,
  swap: ui.swap,
  tooltip: ui.tooltip,
  hideOnHover: ui.hideOnHover,
  hoverActions,
  splitButton,
  afterFrame: ui.afterFrame,
};
