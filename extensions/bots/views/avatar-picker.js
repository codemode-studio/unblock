const { col, row, segments, tooltip } = require("./view");
const { portrait, swatch, characters, colors } = require("./bot-avatar");

const styles = [
  { key: "dither", title: "Dither" },
  { key: "soft-matte", title: "Soft matte" },
];
const swatches = colors.filter((color) => color !== "gray");
function colorForName(name) {
  const trimmed = name.trim();
  if (!trimmed) return "blue";
  let hash = 0;
  for (let i = 0; i < trimmed.length; i++) {
    hash = (hash * 31 + trimmed.charCodeAt(i)) >>> 0;
  }
  return swatches[hash % swatches.length] ?? "blue";
}

function picker(prefix, avatar, disabled, change) {
  const { color, face } = avatar;
  function choices(field, values) {
    const palette = field === "color";
    const size = palette ? 22 : 40;
    return row(
      {
        gap: 6,
        align: "center",
        role: "radiogroup",
        label: palette ? "Avatar color" : "Character",
      },
      values.map((value) => {
        const title = value[0].toUpperCase() + value.slice(1);
        const selected = value === (palette ? color : face.character);
        return tooltip({ text: title }, [
          row(
            {
              key: prefix + "-" + field + "-" + value,
              role: "radio",
              label: title,
              selected,
              focusable: !disabled,
              disabled,
              onPress: disabled
                ? undefined
                : () =>
                    change(
                      palette
                        ? { ...avatar, color: value }
                        : { ...avatar, face: { ...face, character: value } },
                      field,
                    ),
              w: size,
              h: size,
              center: true,
              radius: palette ? 11 : 8,
              border: selected ? "border-focus" : undefined,
              borderWidth: selected ? 1.5 : 0,
              hover: "surface-hover",
            },
            [
              palette
                ? swatch(value)
                : portrait({ color, face: { ...face, character: value } }, 34),
            ],
          ),
        ]);
      }),
    );
  }
  return col({ align: "center", gap: 10, w: "full", shrink: false }, [
    portrait(avatar, 72, "idle"),
    segments(
      styles,
      face.style,
      (style) => {
        if (!disabled) change({ ...avatar, face: { ...face, style } });
      },
      prefix + "-style",
      true,
    ),
    choices("character", characters),
    choices("color", color === "gray" ? colors : swatches),
  ]);
}
module.exports = { colorForName, picker };
