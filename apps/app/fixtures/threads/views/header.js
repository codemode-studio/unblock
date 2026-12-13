const { box, iconButton, label, row, tile } = require("./view");

module.exports = function header(view, { thread, project }) {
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
