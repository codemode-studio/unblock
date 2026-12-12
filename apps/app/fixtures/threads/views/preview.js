const { col, icon, label, providerIcon, radius, row, tile } = require("./view");

function detail(symbol, value, mono = false) {
  return row({ w: "full", gap: 10, align: "center" }, [
    row({ w: 16, center: true }, [symbol]),
    label(value, mono ? "reference" : "control", { grow: 1, truncate: true }),
  ]);
}

module.exports = function preview(view, { thread, project, color }, machine, providers) {
  const { instanceId, model: slug } = thread.modelSelection;
  const model = providers
    .find((provider) => provider.id === instanceId)
    ?.models.find((candidate) => candidate.slug === slug);
  const worktree = thread.worktreePath?.split("/").slice(-2).join("/");
  return col(
    {
      key: "preview-" + thread.threadId,
      w: 320,
      px: 14,
      pt: 14,
      pb: 12,
      gap: 12,
      fill: "layer1",
      radius: radius.xl,
      shadow: "floating",
    },
    [
      label(thread.title, "card", { w: "full" }),
      col({ w: "full", gap: 9 }, [
        detail(tile(project.title[0].toUpperCase(), color), project.title),
        detail(icon("machines", "textFaint"), machine.name),
        thread.branch ? detail(icon("branch", "textFaint"), thread.branch, true) : null,
        worktree ? detail(icon("folder", "textFaint"), worktree, true) : null,
        detail(providerIcon(thread, providers, 14), model?.shortName ?? model?.name ?? slug),
      ]),
    ],
  );
};
