const {
  anchored,
  box,
  button,
  chord,
  col,
  icon,
  iconButton,
  label,
  menu,
  menuDivider,
  menuItem,
  radius,
  row,
  textField,
  tile,
} = require("./view");
const { git, patch, usage } = require("./thread");

let open = null;
let renaming = null;
const pinnedFrom = new Map();

function tokens(count) {
  return count >= 1000 ? (count / 1000).toFixed(1).replace(/\.0$/, "") + "K" : String(count);
}

function toggle(name) {
  open = open === name ? null : name;
}

function close() {
  open = null;
}

function chevron(direction = "right") {
  return row({ w: 10, h: 10, center: true, rotate: direction === "down" ? 90 : 0 }, [
    icon("right", "text-weaker", 10),
  ]);
}

function pullRequest(pr) {
  return row(
    {
      key: "pull-request",
      w: "full",
      py: 8,
      px: 10,
      gap: 10,
      radius: radius.md,
      fill: "surface-hover",
    },
    [
      icon("pull-request", "status-success", 15),
      col({ grow: 1, minW: 0, gap: 6 }, [
        label(pr.title, "control", { color: "text-strong", wrap: true }),
        row({ w: "full", gap: 6, align: "center" }, [
          label("#" + pr.number, "reference"),
          pr.checks === "passed"
            ? icon("passed", "status-success", 13)
            : icon("working", "text-interactive", 13),
          box({ grow: 1 }),
          button({ key: "merge", title: "Merge", compact: true }),
        ]),
      ]),
    ],
  );
}

function detailsMenu(machine, repo) {
  const changes = repo && (repo.additions || repo.deletions);
  return menu({ key: "thread-details-menu", width: 300, label: "Thread details" }, [
    menuItem({
      key: "details-machine",
      symbol: "laptop",
      title: machine.name,
      height: 34,
      trailing: [box({ w: 6, h: 6, radius: 3, fill: "status-success" })],
    }),
    menuItem({
      key: "details-folder",
      symbol: "folder",
      title: "Open folder",
      height: 34,
      trailing: [chevron("down")],
    }),
    menuItem({
      key: "details-script",
      symbol: "terminal",
      title: "Run project script",
      height: 34,
      trailing: [chevron("down")],
    }),
    repo ? menuDivider() : null,
    repo
      ? menuItem({
          key: "details-branch",
          symbol: "branch",
          title: repo.branch,
          height: 34,
          trailing: [chevron("down")],
        })
      : null,
    repo?.pullRequest ? pullRequest(repo.pullRequest) : null,
    repo
      ? menuItem({
          key: "details-commit",
          symbol: "commit",
          title: "Commit",
          height: 34,
          disabled: !repo.uncommitted,
          trailing: [
            label(
              repo.uncommitted
                ? repo.uncommitted + (repo.uncommitted === 1 ? " file" : " files")
                : "Nothing to commit",
              "meta",
            ),
          ],
        })
      : null,
    changes
      ? menuItem({
          key: "details-changes",
          symbol: "diff",
          title: "Changes vs " + repo.base,
          height: 34,
          trailing: [
            repo.additions
              ? label("+" + repo.additions, "reference", { color: "status-success" })
              : null,
            repo.deletions
              ? label("−" + repo.deletions, "reference", { color: "status-danger" })
              : null,
          ],
        })
      : null,
  ]);
}

function act(run) {
  return () => {
    run();
    close();
  };
}

function options(thread) {
  const threadId = thread.threadId;
  const pinned = thread.section === "pinned";
  const item = (key, symbol, title, onPress) =>
    menuItem({ key: "options-" + key, symbol, title, onPress });
  const more = (key, symbol, title) =>
    menuItem({ key: "options-" + key, symbol, title, trailing: [chevron()] });
  return menu({ key: "thread-options-menu", width: 280, label: "Thread options" }, [
    menuItem({
      key: "options-find",
      symbol: "find",
      title: "Find in thread",
      trailing: [label(chord("F"), "reference", { size: 11, lineHeight: 14 })],
    }),
    menuDivider(),
    item(
      "pin",
      "pin",
      pinned ? "Unpin thread" : "Pin thread",
      act(() => {
        if (pinned) patch(threadId, { section: pinnedFrom.get(threadId) ?? "active" });
        else {
          pinnedFrom.set(threadId, thread.section);
          patch(threadId, { section: "pinned" });
        }
      }),
    ),
    item(
      "unread",
      "unread",
      thread.unread ? "Mark as read" : "Mark as unread",
      act(() => patch(threadId, { unread: !thread.unread })),
    ),
    more("snooze", "snoozed", "Snooze"),
    item(
      "settle",
      "settled",
      "Settle thread",
      thread.section === "settled" ||
        thread.working ||
        ["approval", "input", "request"].includes(thread.needsYou)
        ? undefined
        : act(() => patch(threadId, { section: "settled" })),
    ),
    more("auto-settle", "clock", "Auto-settle behavior"),
    menuDivider(),
    item(
      "rename",
      "rename",
      "Rename title",
      act(() => {
        renaming = threadId;
      }),
    ),
    item("regenerate", "regenerate", "Regenerate title"),
    item("move", "move", "Move to project"),
    menuDivider(),
    item("handoff", "handoff", "Continue on another machine"),
    more("copy", "copy", "Copy"),
    menuDivider(),
    menuItem({ key: "options-delete", symbol: "delete", title: "Delete", danger: true }),
  ]);
}

function threadTitle(thread) {
  const threadId = thread.threadId;
  if (renaming !== threadId)
    return label(thread.title, "card", { minW: 0, shrink: true, truncate: true });
  const stop = () => {
    renaming = null;
  };
  return col({ key: "rename-" + threadId + "-frame", grow: 1, minW: 0, maxW: 420 }, [
    textField({
      id: "rename-" + threadId,
      placeholder: thread.title,
      initial: thread.title,
      transient: true,
      autoFocus: true,
      onSubmit: ({ text }) => {
        patch(threadId, { title: text.trim() });
        stop();
      },
      onSubmitBlank: stop,
      onEscape: stop,
    }),
  ]);
}

function popover(anchor, align, child) {
  return anchored({ anchor, side: "bottom", align, gap: 4, onDismiss: close }, [child]);
}

module.exports = function header(view, { thread, project }, machine) {
  if (renaming !== thread.threadId) renaming = null;
  const context = usage(thread.threadId);
  return row(
    {
      key: "header-" + thread.threadId,
      enter: "none",
      exit: "none",
      grow: 1,
      minW: 0,
      align: "center",
      gap: 8,
    },
    [
      tile(project, 16),
      label(project.title, "body", { color: "text-weaker", maxW: 160, truncate: true }),
      label("/", "body", { color: "icon-weaker", shrink: false }),
      threadTitle(thread),
      iconButton({
        key: "thread-options",
        title: "Thread options",
        symbol: "more",
        size: 26,
        color: "text-weak",
        onPress: () => toggle("options"),
      }),
      box({ grow: 1 }),
      context
        ? row(
            {
              key: "context",
              role: "button",
              label: "Context used: " + context.usedTokens + " of " + context.maxTokens + " tokens",
              h: 28,
              px: 8,
              gap: 6,
              align: "center",
              shrink: false,
            },
            [icon("context", "text-weak", 14), label(tokens(context.usedTokens), "reference")],
          )
        : null,
      row({ shrink: false }, [
        iconButton({
          key: "thread-details",
          title: "Thread details",
          symbol: "details",
          onPress: () => toggle("details"),
        }),
        iconButton({
          key: "right-panel",
          title: "Show right panel",
          symbol: "panel",
        }),
      ]),
      open === "options" ? popover("thread-options", "start", options(thread)) : null,
      open === "details" && machine
        ? popover("thread-details", "end", detailsMenu(machine, git(thread.threadId)))
        : null,
    ],
  );
};
