const { row, tile, icon, label, providerIcon } = require("./view");

module.exports = {
  preview: require("./preview"),
  render(view, { thread, project, color, selected, age, byProject }, providers) {
    return row({ key: "content-" + thread.threadId, minW: 0, grow: 1, gap: 10, align: "center" }, [
      byProject ? providerIcon(thread, providers, 14) : tile(project.title[0].toUpperCase(), color),
      label(thread.title, "body", {
        grow: 1,
        truncate: true,
        color: selected ? "text" : "textMuted",
      }),
      thread.needsYou ? icon("attention", "warning", 13) : null,
      !thread.needsYou && thread.working ? icon("working", "accent", 11) : null,
      !thread.needsYou && age
        ? label(age, "meta", { color: thread.working ? "accent" : "textFaint" })
        : null,
    ]);
  },
};
