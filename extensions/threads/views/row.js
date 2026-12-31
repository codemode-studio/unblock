const { keymap, label } = require("./view");

const page = require("./preview-page");
const workspace = require("./workspace");
const terminal = require("./terminal-fixture");
const sourceControl = require("./source-control-fixture");
const review = require("./diff");
const surfaces = {
  "pull-request": require("./pull-request"),
  linked: require("./linked"),
  issue: require("./issue"),
  browser: require("./browser"),
  terminal: (input) => terminal(snapshots.terminals, input),
  files: require("./files"),
  gallery: require("./gallery"),
  context: require("./context-tab"),
  code: require("./code"),
  diff: review.render,
};
const galleryLists = require("./gallery-lists");
let snapshots;
let diffs;
const header = require("./header");
const threadView = require("./thread");
const { setDefaultPresets } = require("./pickers");
let session;

function heldContext(threadId) {
  return {
    now: Date.parse(session.now),
    use: threadView.usage(threadId),
    held: snapshots.contexts[threadId] ?? { turns: [], parts: null },
    compact: { run() {} },
    jumpTo: () => threadView.patch(threadId, { openPanel: { uncoverThread: true } }),
    openFile() {},
  };
}

module.exports = {
  shortcuts: keymap.receive,
  preview: require("./preview"),
  header(view, input, machine, providers) {
    if (!input.thread) return header.draft(threadView.draftProject(input), input.compact);
    return header(view, input, machine, { ...session, providers });
  },
  contextMenu(view, input) {
    if (!input.thread) return null;
    return header.contextMenu(view, input, session);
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
    if (tab.kind === "terminal" && !input.covers)
      context.composer = { quote: (text) => threadView.quoteTerminal(threadId, text) };
    if (tab.kind === "pull-request" || tab.kind === "linked" || tab.kind === "issue")
      context.review = sourceControl(snapshots.reviews, context, threadView.git, (status) =>
        threadView.patch(threadId, status),
      );
    const git = threadView.git(threadId);
    return surfaces[tab.kind]({
      ...context,
      page: (target) => page(target, snapshots.reviews),
      git,
      comments: threadView.comments(threadId),
      lists: galleryLists.fixed(snapshots.media[threadId] ?? []),
      ...(tab.kind === "context" ? heldContext(threadId) : {}),
      show: () => threadView.patch(threadId, { openPanel: { uncoverThread: true } }),
      buildIssue(project, issue) {
        const title = issue.displayKey + " · " + issue.title;
        const draft = "Build " + title + "\n" + issue.url;
        const id = threadView.startThread(project, title, input.selection, { draft });
        snapshots.reviews[id] = { issues: [issue] };
        threadView.patch(id, { openPanel: "linked", hasPullRequest: false, hasLinkedItems: true });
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
  render: require("./line"),
};
