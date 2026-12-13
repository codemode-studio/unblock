const { box, icon, iconButton, label, row, tile } = require("./view");
const { usage } = require("./thread");

function tokens(count) {
  return count >= 1000 ? (count / 1000).toFixed(1).replace(/\.0$/, "") + "K" : String(count);
}

module.exports = function header(view, { thread, project }) {
  const context = usage(thread.threadId);
  return row(
    {
      key: "header-" + thread.threadId,
      enter: "none",
      exit: "none",
      grow: 1,
      minW: 0,
      align: "center",
      gap: 8,
    },
    [
      tile(project, 16),
      label(project.title, "body", { color: "text-weaker", maxW: 160, truncate: true }),
      label("/", "body", { color: "icon-weaker", shrink: false }),
      label(thread.title, "card", { minW: 0, shrink: true, truncate: true }),
      iconButton({
        key: "thread-options",
        title: "Thread options",
        symbol: "more",
        size: 26,
        color: "text-weak",
      }),
      box({ grow: 1 }),
      context
        ? row(
            {
              key: "context",
              role: "button",
              label: "Context used: " + context.usedTokens + " of " + context.maxTokens + " tokens",
              h: 28,
              px: 8,
              gap: 6,
              align: "center",
              shrink: false,
            },
            [icon("context", "text-weak", 14), label(tokens(context.usedTokens), "reference")],
          )
        : null,
      row({ shrink: false }, [
        iconButton({
          key: "thread-details",
          title: "Thread details",
          symbol: "details",
        }),
        iconButton({
          key: "right-panel",
          title: "Show right panel",
          symbol: "panel",
        }),
      ]),
    ],
  );
};
