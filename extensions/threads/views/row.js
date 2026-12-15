const { row, tile, icon, label, lead, providerIcon } = require("./view");

const page = require("./preview-page");
const workspace = require("./workspace");
const terminal = require("./terminal-fixture");
const sourceControl = require("./source-control-fixture");
const review = require("./diff");
const surfaces = {
  "pull-request": require("./pull-request"),
  linked: require("./linked"),
  browser: require("./browser"),
  terminal: require("./terminal"),
  files: require("./files"),
  code: require("./code"),
  diff: review.render,
};
let snapshots;
let diffs;
const header = require("./header");
const threadView = require("./thread");
const { setDefaultPresets } = require("./pickers");
let session;

module.exports = {
  preview: require("./preview"),
  header(view, input, machine) {
    return header(view, input, machine, session);
  },
  thread: threadView.render,
  draft: threadView.draft,
  summary(view, { threadId, kind }) {
    const git = threadView.git(threadId);
    if (kind === "pull-request")
      return label(git?.pullRequest ? "#" + git.pullRequest.number : "", "reference");
    return review.counts(git);
  },
  panel(view, input) {
    const { threadId, tab } = input;
    const context = { ...input, now: session.now };
    if (tab.kind === "terminal" || tab.kind === "files" || tab.kind === "code")
      context.workspace = workspace(snapshots, diffs, input);
    if (tab.kind === "pull-request" || tab.kind === "linked")
      context.review = sourceControl(snapshots.reviews, context, threadView.git);
    const git = threadView.git(threadId);
    return surfaces[tab.kind]({
      ...context,
      terminal: () => terminal(snapshots.terminals, context),
      page: (target) => page(target, snapshots.reviews),
      git,
      comments: threadView.comments(threadId),
      buildIssue(project, issue) {
        const title = issue.displayKey + " · " + issue.title;
        const draft = "Build " + title + "\n" + issue.url;
        const id = threadView.startThread(project, title, input.selection, { draft });
        snapshots.reviews[id] = { issues: [issue] };
        threadView.patch(id, { openPanel: "linked" });
      },
      open: (openPanel) => threadView.patch(threadId, { openPanel }),
      title: (title) => threadView.patch(threadId, { panelTitle: { tabId: tab.id, title } }),
    });
  },
  initialize(data, context, changes, panels) {
    snapshots = panels;
    diffs = changes;
    if (changes) review.initialize(changes);
    if (context) {
      session = context;
      setDefaultPresets(context.presets);
    }
    threadView.initialize(data, session.now);
  },
  changes: threadView.changes,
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
