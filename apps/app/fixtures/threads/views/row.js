const { row, tile, icon, label } = require("./view");

module.exports = {
  render(view, { thread, project, color, selected, age }) {
    return row({ key: "content-" + thread.threadId, minW: 0, grow: 1, gap: 10, align: "center" }, [
      tile(project.title[0].toUpperCase(), color),
      label(thread.title, "body", {
        grow: 1,
        truncate: true,
        color: selected ? "text" : "textMuted",
      }),
      thread.needsYou ? icon("attention", "warning", 13) : null,
      thread.working ? icon("working", "accent", 11) : null,
      !thread.needsYou && age ? label(age, "meta") : null,
    ]);
  },
};
