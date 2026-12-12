const ui = require("@rune/ui");
const radius = require("./radius");

const type = {
  title: { size: 19, lineHeight: 25, weight: 600, color: "text-strong" },
  card: { size: 14, lineHeight: 18, weight: 500, color: "text-strong" },
  control: { size: 13, lineHeight: 16, weight: 400, color: "text-weak" },
  reference: { size: 12, lineHeight: 16, weight: 400, mono: true, color: "text-weaker" },
  body: { size: 14, lineHeight: 18, weight: 400, color: "text-weak" },
  section: { size: 12, lineHeight: 16, weight: 500, color: "text-weaker" },
  meta: { size: 11, lineHeight: 14, weight: 400, color: "text-weaker" },
};

function label(content, style = "body", props = {}) {
  return ui.text(content, { ...type[style], ...props });
}

function icon(name, color = "icon-base", size = 16) {
  return ui.icon({ name, color, size, ...(name === "working" ? { loop: "spin:1" } : {}) });
}

function face(key, pin, corner, fill) {
  return [
    fill ? ui.box({ pin, radius: corner, fill, shadow: "raised" }) : null,
    ui.box({
      key: "highlight-" + key,
      pin,
      radius: corner,
      fill: "surface-hover",
      revealOnHover: true,
      hoverTransition: "instant",
    }),
  ];
}

function item(key, title, selected, onPress, children, options = {}) {
  const { inset = 0, onHover, height = 32, top = 1, bottom = 1, gap = 10 } = options;
  return ui.row(
    {
      key,
      selected,
      hoverGroup: true,
      hoverTransition: "instant",
      label: title,
      role: "button",
      onPress,
      onHover,
      w: "full",
      h: height + top + bottom,
      mt: -top,
      mb: -bottom,
      pt: top,
      pb: bottom,
      shrink: false,
      px: 10,
      gap,
      align: "center",
    },
    [
      ...face(
        key,
        { left: inset, right: inset, top, bottom },
        inset ? radius.md : radius.lg,
        selected && "surface-1",
      ),
      ...children,
    ],
  );
}

function button({ key, title, symbol, primary = false, selected = false, onPress, reduced }) {
  return ui.row(
    {
      key,
      role: "button",
      label: title,
      selected,
      onPress,
      center: true,
      ...(symbol ? { w: 28 } : { px: 12 }),
      shadow: "raised",
      h: symbol ? 28 : 32,
      radius: radius.lg,
      fill: primary ? "surface-inverse" : "surface-hover",
      hover: primary ? "surface-inverse-hover" : "surface-2",
      ...(primary ? {} : { press: "surface-press" }),
      hoverTransition: reduced ? "instant" : 0.1,
      pressScale: reduced ? 1 : 0.97,
    },
    [
      symbol
        ? icon(symbol, primary ? "text-on-inverse" : "text-strong")
        : label(title, "control", {
            weight: 500,
            color: primary ? "text-on-inverse" : "text-strong",
          }),
    ],
  );
}

function iconButton({ key, title, symbol, onPress }) {
  return ui.row(
    {
      key,
      role: "button",
      label: title,
      onPress,
      w: 28,
      h: 28,
      center: true,
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      press: "surface-press",
      hoverTransition: "instant",
    },
    [icon(symbol, "icon-weak")],
  );
}

function disclosureEnd(count, open) {
  return ui.row({ align: "center", gap: 6, shrink: false }, [
    label(String(count), "meta"),
    icon(open ? "down" : "right", "icon-weak", 10),
  ]);
}

function disclosure(key, title, count, open, onPress, leading) {
  return item(
    key,
    title,
    false,
    onPress,
    [leading, label(title, "section", { grow: 1 }), disclosureEnd(count, open)],
    { height: 26, gap: 6 },
  );
}

function segments(options, value, onChange) {
  return ui.row(
    { pad: 2, fill: "bg-weak", radius: radius.lg },
    options.map(({ key, title }) => {
      const selected = key === value;
      return ui.row(
        {
          key,
          role: "button",
          label: title,
          selected,
          h: 28,
          px: 13,
          center: true,
          hoverGroup: true,
          hoverTransition: "instant",
          onPress() {
            onChange(key);
          },
        },
        [
          ...face(
            key,
            { left: 1, right: 1, top: 1, bottom: 1 },
            radius.md,
            selected && "surface-2",
          ),
          label(title, "control", { color: selected ? "text-strong" : "text-weak" }),
        ],
      );
    }),
  );
}

function badge(value) {
  return ui.row({ minW: 18, h: 18, px: 5, center: true, fill: "accent", radius: radius.xl }, [
    label(String(value), "meta", { color: "text-on-accent", weight: 600 }),
  ]);
}

function providerIcon(thread, providers, size = 16) {
  const id = thread.providerInstanceId;
  const driver = providers.find((provider) => provider.id === id)?.driver;
  if (driver === "claudeAgent") return icon("claude", "icon-strong", size);
  return tile(id);
}

const avatars = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple"];

function tile(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  const fill = "avatar-" + avatars[hash % avatars.length];
  return ui.row({ w: 14, h: 14, center: true, fill, radius: radius.sm }, [
    ui.text(name[0].toUpperCase(), { size: 9, weight: 600, color: "avatar-text" }),
  ]);
}

module.exports = {
  label,
  icon,
  item,
  disclosure,
  disclosureEnd,
  tile,
  providerIcon,
  badge,
  segments,
  radius,
  button,
  iconButton,
  row: ui.row,
  col: ui.col,
  box: ui.box,
  slot: ui.slot,
  anchored: ui.anchored,
  windowDrag: ui.windowDrag,
};
