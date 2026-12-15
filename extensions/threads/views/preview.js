const { agentIcon, col, icon, label, radius, row, tile } = require("./view");

function detail(symbol, value, mono = false) {
  return row({ w: "full", gap: 10, align: "center" }, [
    row({ w: 16, center: true }, [symbol]),
    label(value, mono ? "reference" : "control", { grow: 1, truncate: true }),
  ]);
}

module.exports = function preview(view, { thread, project, driver }, machine, providers) {
  const { instanceId, model: slug } = thread.modelSelection ?? {};
  const provider = providers.find((candidate) => candidate.id === instanceId);
  const model = provider?.models?.find((candidate) => candidate.slug === slug);
  const worktree = thread.worktreePath?.split("/").slice(-2).join("/");
  return col(
    {
      key: "preview-" + thread.threadId,
      w: 320,
      px: 14,
      pt: 14,
      pb: 12,
      gap: 12,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      label(thread.title, "card", { w: "full", truncate: true }),
      col({ w: "full", gap: 9 }, [
        project ? detail(tile(project, 16), project.title) : null,
        machine?.name ? detail(icon("machines", "icon-weak"), machine.name) : null,
        thread.branch ? detail(icon("branch", "icon-weak"), thread.branch, true) : null,
        worktree ? detail(icon("folder", "icon-weak"), worktree, true) : null,
        slug
          ? detail(
              agentIcon(
                driver ?? provider?.driver,
                14,
                thread.providerInstanceId ?? instanceId ?? null,
              ),
              model?.shortName ?? model?.name ?? slug,
            )
          : null,
      ]),
    ],
  );
};
