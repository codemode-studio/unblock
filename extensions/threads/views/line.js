const { row, elapsed, tile, icon, label, lead, providerIcon, hideOnHover } = require("./view");

module.exports = function render(
  view,
  { thread, project, selected, live, age, byProject, driver, actionsOpen },
) {
  const trailing = thread.needsYou
    ? row({ key: "needs-you-" + thread.threadId, shrink: false }, [
        icon("attention", "status-warning", 13),
      ])
    : live && thread.working && thread.workingSince
      ? elapsed("elapsed-" + thread.threadId, thread.workingSince, "meta", {
          color: "text-interactive",
        })
      : age
        ? label(age, "meta", {
            shrink: false,
            tabular: true,
            color: thread.working ? "text-interactive" : "text-weaker",
          })
        : null;
  return row({ key: "content-" + thread.threadId, minW: 0, grow: 1, gap: 10, align: "center" }, [
    lead(byProject ? providerIcon(thread, driver, 14) : tile(project, 20)),
    label(thread.title, "body", {
      grow: 1,
      truncate: true,
      color: selected ? "text-strong" : "text-weak",
    }),
    trailing && !actionsOpen ? hideOnHover([trailing]) : null,
  ]);
};
