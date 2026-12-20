const { anchored, button, label, menu, menuItem, row, tile } = require("./view");

let choosing;

function suggestion(projects, issue) {
  const source = projects.find((project) => project.id === issue.projectId);
  const repository = issue.scope.includes("/") && issue.scope.split("/").pop();
  if (!repository) return source;
  const matches = projects.filter((project) =>
    [project.title, project.workspaceRoot.split("/").pop()].some(
      (name) => name.toLowerCase() === repository.toLowerCase(),
    ),
  );
  if (matches.length === 1) return matches[0];
  if (matches.includes(source)) return source;
}

module.exports = ({ projects, buildIssue }, issue, primary = false) => {
  const key = "issue-build-" + issue.key;
  const trigger = button({
    key,
    title: "Start thread",
    trailingSymbol: "down",
    compact: true,
    primary,
    selected: choosing === issue.url,
    disabled: !projects.length,
    onPress: () => {
      choosing = issue.url;
    },
  });
  if (choosing !== issue.url) return trigger;
  const suggested = suggestion(projects, issue);
  const choices = suggested
    ? [suggested, ...projects.filter((entry) => entry !== suggested)]
    : projects;
  const dismiss = () => {
    choosing = null;
  };
  return row({ shrink: false }, [
    trigger,
    anchored({ anchor: key, side: "bottom", align: "end", gap: 4, onDismiss: dismiss }, [
      menu({ key: "build-projects", label: "Start thread in project", width: 248 }, [
        label("Start thread in", "section", { px: 6, py: 8 }),
        ...choices.map((project) =>
          menuItem({
            key: "build-in-" + project.id,
            title: project.title,
            leading: tile(project, 16),
            trailing: project === suggested ? [label("Suggested", "meta")] : undefined,
            onPress: () => {
              dismiss();
              buildIssue(project, issue);
            },
          }),
        ),
      ]),
    ]),
  ]);
};
