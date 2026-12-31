const {
  row,
  tile,
  icon,
  label,
  lead,
  sidebarLayout,
  trail,
  providerIcon,
  hideOnHover,
  threadState,
  tooltip,
} = require("./view");

module.exports = function render(
  view,
  { thread, project, selected, live, age, unsent, byProject, driver, actionsOpen },
) {
  const state = threadState(thread, { age, live });
  const trailing = thread.needsYou ? trail(state) : state;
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
              icon(thread.machineIcon ?? "machines", "icon-weak", 14),
            ]),
          ])
        : null,
      unsent && !actionsOpen
        ? hideOnHover([
            tooltip({ text: "Unsent draft", side: "right" }, [
              row({ key: "unsent-" + thread.threadId, shrink: false }, [
                icon("compose", "status-warning", 14),
              ]),
            ]),
          ])
        : null,
      trailing && !actionsOpen ? hideOnHover([trailing]) : null,
    ],
  );
};
