const { row, tile, icon, label, lead, providerIcon } = require("./view");

module.exports = {
  preview: require("./preview"),
  header: require("./header"),
  thread: require("./thread").render,
  draft: require("./thread").draft,
  initialize: require("./thread").initialize,
  changes: require("./thread").changes,
  render(view, { thread, project, selected, age, byProject, driver }) {
    return row({ key: "content-" + thread.threadId, minW: 0, grow: 1, gap: 10, align: "center" }, [
      lead(byProject ? providerIcon(thread, driver, 14) : tile(project, 20)),
      label(thread.title, "body", {
        grow: 1,
        truncate: true,
        color: selected ? "text-strong" : "text-weak",
      }),
      thread.needsYou
        ? row({ key: "needs-you-" + thread.threadId }, [icon("attention", "status-warning", 13)])
        : null,
      !thread.needsYou && thread.working ? icon("working", "text-interactive", 11) : null,
      !thread.needsYou && age
        ? label(age, "meta", { color: thread.working ? "text-interactive" : "text-weaker" })
        : null,
    ]);
  },
};
