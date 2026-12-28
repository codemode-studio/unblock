const { button, col, label, radius } = require("./view");

const LINES = 300;

function tone(line) {
  if (/^\+(?!\+\+)/.test(line)) return "status-success";
  return /^-(?!--)/.test(line) ? "status-danger" : "text-weaker";
}

/** The lines of a patch, as many as `shown`. `more` is called with how many to show next. */
module.exports = function changedCode({ key, diff, shown = LINES, more }) {
  const lines = diff.trimEnd().split("\n");
  return col(
    {
      key,
      w: "full",
      shrink: false,
      px: 12,
      py: 10,
      radius: radius.lg,
      fill: "bg-base",
      shadow: "track",
    },
    diff.trim()
      ? [
          ...lines
            .slice(0, shown)
            .map((line) =>
              label(line || " ", "reference", { wrap: true, exit: "none", color: tone(line) }),
            ),
          lines.length > shown
            ? button({
                key: key + "-more",
                title: "Show " + Math.min(LINES, lines.length - shown) + " more lines",
                quiet: true,
                compact: true,
                onPress: () => more(shown + LINES),
              })
            : null,
        ]
      : [label("No edits.", "reference")],
  );
};
