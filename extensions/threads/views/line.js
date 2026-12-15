const { row, elapsed, spinner, tile, icon, label, lead, providerIcon } = require("./view");

module.exports = function render(
  view,
  { thread, project, selected, live, age, byProject, driver },
) {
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
    !thread.needsYou && thread.working ? spinner("spinner-" + thread.threadId, 11) : null,
    !thread.needsYou && live && thread.working && thread.workingSince
      ? elapsed("elapsed-" + thread.threadId, thread.workingSince, "meta", {
          color: "text-interactive",
        })
      : !thread.needsYou && age
        ? label(age, "meta", { color: thread.working ? "text-interactive" : "text-weaker" })
        : null,
  ]);
};
