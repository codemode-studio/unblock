const { box, iconButton, label, row, tile } = require("./view");

module.exports = function header(view, { thread, project }) {
  return row({ key: "header-" + thread.threadId, grow: 1, minW: 0, align: "center", gap: 8 }, [
    tile(project, 16),
    label(project.title, "body", { color: "text-weaker", maxW: 160, truncate: true }),
    label("/", "body", { color: "icon-weaker", shrink: false }),
    label(thread.title, "card", { minW: 0, shrink: true, truncate: true }),
    iconButton({
      key: "thread-options",
      title: "Thread options",
      symbol: "more",
      color: "icon-base",
      size: 26,
    }),
    box({ grow: 1 }),
    iconButton({
      key: "thread-details",
      title: "Thread details",
      symbol: "details",
      color: "icon-base",
    }),
    iconButton({
      key: "right-panel",
      title: "Show right panel",
      symbol: "panel",
      color: "icon-base",
    }),
  ]);
};
