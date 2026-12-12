const ui = require("@rune/ui");
const radius = require("./radius");

const type = {
  title: { size: 19, lineHeight: 25, weight: 600, color: "text" },
  card: { size: 14, lineHeight: 18, weight: 500, color: "text" },
  control: { size: 13, lineHeight: 16, weight: 400, color: "textMuted" },
  reference: { size: 12, lineHeight: 16, weight: 400, mono: true, color: "textFaint" },
  body: { size: 14, lineHeight: 18, weight: 400, color: "textMuted" },
  section: { size: 12, lineHeight: 16, weight: 500, color: "textFaint" },
  meta: { size: 11, lineHeight: 14, weight: 400, color: "textFaint" },
};

function label(content, style = "body", props = {}) {
  return ui.text(content, { ...type[style], ...props });
}

function icon(name, color = "textMuted", size = 16) {
  return ui.icon({ name, color, size, ...(name === "working" ? { loop: "spin:1" } : {}) });
}

function face(key, pin, corner, fill) {
  return [
    fill ? ui.box({ pin, radius: corner, fill, shadow: "raised" }) : null,
    ui.box({
      key: "highlight-" + key,
      pin,
      radius: corner,
      fill: "hover",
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
        selected && "layer1",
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
      fill: primary ? "text" : "hover",
      hover: primary ? "textMuted" : "layer2",
      press: primary ? "textMuted" : "pressed",
      hoverTransition: reduced ? "instant" : 0.1,
      pressScale: reduced ? 1 : 0.97,
    },
    [
      symbol
        ? icon(symbol, primary ? "bgBase" : "text")
        : label(title, "control", { weight: 500, color: primary ? "bgBase" : "text" }),
    ],
  );
}

function disclosureEnd(count, open) {
  return ui.row({ align: "center", gap: 6, shrink: false }, [
    label(String(count), "meta"),
    icon(open ? "down" : "right", "textFaint", 10),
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
    { pad: 2, fill: "bgDeep", radius: radius.lg },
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
          ...face(key, { left: 1, right: 1, top: 1, bottom: 1 }, radius.md, selected && "layer2"),
          label(title, "control", { color: selected ? "text" : "textMuted" }),
        ],
      );
    }),
  );
}

function badge(value) {
  return ui.row({ minW: 18, h: 18, px: 5, center: true, fill: "accentSolid", radius: radius.xl }, [
    label(String(value), "meta", { color: "text", weight: 600 }),
  ]);
}

function providerIcon(thread, providers, size = 16) {
  const id = thread.providerInstanceId;
  const driver = providers.find((provider) => provider.id === id)?.driver;
  if (driver === "claudeAgent") return icon("claude", "text", size);
  return tile(id[0].toUpperCase(), "textMuted");
}

function tile(letter, color) {
  return ui.row({ w: 14, h: 14, center: true, fill: color, radius: radius.sm }, [
    ui.text(letter, { size: 9, weight: 600, color: "bgDeep" }),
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
  row: ui.row,
  col: ui.col,
  box: ui.box,
  slot: ui.slot,
  anchored: ui.anchored,
};
