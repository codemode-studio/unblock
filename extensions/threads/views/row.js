const { row, tile, icon, label, lead, providerIcon } = require("./view");

const review = require("./diff");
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
  summary(view, { threadId }) {
    return review.counts(threadView.git(threadId));
  },
  diff(view, { threadId }) {
    return review.render(threadId, threadView.comments(threadId));
  },
  initialize(data, context, changes) {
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
