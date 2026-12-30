const {
  row,
  elapsed,
  tile,
  icon,
  label,
  lead,
  sidebarLayout,
  trail,
  providerIcon,
  hideOnHover,
  tooltip,
} = require("./view");

module.exports = function render(
  view,
  { thread, project, selected, live, age, unsent, byProject, driver, actionsOpen },
) {
  const trailing = thread.needsYou
    ? trail(
        tooltip({ text: "Needs attention", side: "right" }, [
          row({ key: "needs-you-" + thread.threadId, shrink: false }, [
            icon("attention", "status-warning", 13),
          ]),
        ]),
      )
    : thread.waitingSince
      ? tooltip({ text: "Waiting on background work", side: "right" }, [
          row({ key: "waiting-" + thread.threadId, gap: 4, align: "center", shrink: false }, [
            icon("waiting", "icon-weaker", 13),
            live
              ? elapsed("elapsed-" + thread.threadId, thread.waitingSince, "meta", {
                  color: "text-weaker",
                })
              : label(age, "meta", { shrink: false, tabular: true, color: "text-weaker" }),
          ]),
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
  const leadTip = byProject
    ? (thread.providerName ?? thread.provider ?? driver ?? null)
    : (project?.title ?? null);
  const leadGlyph = byProject
    ? providerIcon(thread, driver, 14)
    : tile(project, sidebarLayout.lead);
  return row(
    {
      key: "content-" + thread.threadId,
      minW: 0,
      grow: 1,
      gap: sidebarLayout.inner,
      align: "center",
    },
    [
      lead(leadTip ? tooltip({ text: leadTip, side: "right" }, [leadGlyph]) : leadGlyph),
      label(thread.title, "body", {
        grow: 1,
        truncate: true,
        color: selected ? "text-strong" : "text-weak",
        hoverGroupColor: "text-strong",
      }),
      thread.machine && !byProject && !actionsOpen
        ? hideOnHover([
            tooltip({ text: thread.machineLabel ?? thread.machine, side: "right" }, [
              icon(thread.machineIcon ?? "machines", "icon-weak", 13),
            ]),
          ])
        : null,
      unsent && !actionsOpen
        ? hideOnHover([
            tooltip({ text: "Unsent draft", side: "right" }, [
              row({ key: "unsent-" + thread.threadId, shrink: false }, [
                icon("compose", "status-warning", 13),
              ]),
            ]),
          ])
        : null,
      trailing && !actionsOpen ? hideOnHover([trailing]) : null,
    ],
  );
};
