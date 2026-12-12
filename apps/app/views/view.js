const ui = require("@rune/ui");
const radius = require("./radius");

const type = {
  title: { size: 20, lineHeight: 26, weight: 600, color: "text" },
  body: { size: 14, lineHeight: 18, weight: 400, color: "textMuted" },
  section: { size: 12, lineHeight: 16, weight: 500, color: "textFaint" },
  meta: { size: 11, lineHeight: 14, weight: 400, color: "textFaint" },
};

function label(content, style = "body", props = {}) {
  return ui.text(content, { ...type[style], ...props });
}

function icon(name, color = "textMuted", size = 16) {
  return ui.icon({ name, color, size });
}

function item(key, title, selected, onPress, children, inset = false) {
  return ui.row(
    {
      key,
      selected,
      hoverTransition: "instant",
      label: title,
      role: "button",
      onPress,
      w: "full",
      h: 32,
      shrink: false,
      px: inset ? 8 : 10,
      gap: 10,
      align: "center",
      radius: radius.lg,
      ...(selected ? { fill: "layer1", shadow: "raised" } : {}),
      hover: selected ? "layer2" : "hover",
      press: "pressed",
    },
    children,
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
      h: 28,
      radius: radius.md,
      fill: primary ? "text" : "layer1",
      hover: primary ? "textMuted" : "layer2",
      press: primary ? "textMuted" : "pressed",
      hoverTransition: reduced ? "instant" : 0.1,
      pressScale: reduced ? 1 : 0.97,
    },
    [
      symbol
        ? icon(symbol, primary ? "bgBase" : "text")
        : label(title, "section", { color: primary ? "bgBase" : "text" }),
    ],
  );
}

function disclosure(key, title, count, open, onPress, leading) {
  return ui.row(
    {
      key,
      hoverTransition: "instant",
      w: "full",
      h: 26,
      shrink: false,
      px: 10,
      gap: 6,
      align: "center",
      role: "button",
      label: title,
      onPress,
      hover: "hover",
      radius: radius.md,
    },
    [
      leading,
      label(title, "section", { grow: 1 }),
      label(String(count), "meta"),
      icon(open ? "down" : "right", "textFaint", 10),
    ],
  );
}

function segments(options, value, onChange) {
  return ui.row(
    { gap: 2, pad: 3, fill: "bgDeep", radius: radius.lg },
    options.map(({ key, title }) => {
      const selected = key === value;
      return ui.row(
        {
          key,
          role: "button",
          label: title,
          selected,
          h: 26,
          px: 12,
          center: true,
          radius: radius.md,
          ...(selected ? { fill: "layer1", shadow: "raised" } : { hover: "hover" }),
          hoverTransition: "instant",
          press: "pressed",
          onPress() {
            onChange(key);
          },
        },
        [label(title, "section", { color: selected ? "text" : "textMuted" })],
      );
    }),
  );
}

function badge(value) {
  return ui.row({ minW: 18, h: 18, px: 5, center: true, fill: "accentSolid", radius: radius.xl }, [
    label(String(value), "meta", { color: "text", weight: 600 }),
  ]);
}

function providerIcon(thread, size = 16) {
  if (thread.providerInstanceId === "claudeAgent") return icon("claude", "text", size);
  return tile(thread.providerInstanceId[0].toUpperCase(), "textMuted");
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
};
