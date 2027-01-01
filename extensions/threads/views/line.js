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
  shimmer,
  threadState,
  tooltip,
} = require("./view");

module.exports = function render(
  view,
  { thread, project, selected, live, age, unsent, byProject, machineNamed, driver, actionsOpen },
) {
  const state = threadState(thread, { age, live });
  const trailing = thread.needsYou ? trail(state) : state;
  const leadTip = byProject
    ? (thread.providerName ?? thread.provider ?? driver ?? null)
    : (project?.title ?? null);
  const leadGlyph = byProject
    ? providerIcon(thread, driver, 14)
    : tile(project, sidebarLayout.lead);
  const title = label(thread.title, "body", {
    key: "title-" + thread.threadId,
    minW: 0,
    ...(thread.titling ? {} : { grow: 1 }),
    truncate: true,
    color: selected ? "text-strong" : "text-weak",
    hoverGroupColor: "text-strong",
  });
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
      thread.titling
        ? row({ grow: 1, minW: 0 }, [shimmer({ minW: 0, shrink: true }, [title])])
        : title,
      thread.machine && !machineNamed && !actionsOpen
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
