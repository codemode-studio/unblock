const {
  anchored,
  confirmDialog,
  copyText,
  iconButton,
  keymap,
  label,
  menu,
  menuDivider,
  menuItem,
  openUrl,
  shortcuts,
} = require("./view");
const { hostOf, itemTab } = require("./review-items");

const destinations = {
  github: "Open on GitHub",
  gitlab: "Open on GitLab",
  linear: "Open in Linear",
  jira: "Open in Jira",
};

module.exports = (input, state, issue) => {
  const { request, primary, reverted, issues } = input.review;
  const target = issue ?? request;
  const tracker = issue?.tracker ?? "github";
  const prefix = issue ? "issue" : "pr";
  const title = issue ? "Issue actions" : "Pull request actions";
  const anchor = prefix + "-actions";
  const commands = [
    { command: "thread.copyReference", copy: target.url, id: "link", title: "Copy link" },
    {
      command: "pullRequest.copyNumber",
      copy: issue?.key ?? String(request.number),
      id: "number",
      title: !issue
        ? "Copy PR number"
        : issue.displayKey.startsWith("#")
          ? "Copy issue number"
          : "Copy issue ID",
    },
  ];
  const trigger = shortcuts(
    { commands: commands.map(({ command, copy }) => ({ id: command, copy })) },
    [
      iconButton({
        key: anchor,
        title,
        symbol: "more",
        pressed: state.menu,
        onPress: () => {
          state.confirm = false;
          state.menu = true;
        },
      }),
    ],
  );
  if (!state.menu) return { trigger };

  const dismiss = () => {
    state.menu = false;
    state.reverting = false;
  };
  function action(id, symbol, name, run, detail) {
    return menuItem({
      key: prefix + "-" + id,
      symbol,
      title: name,
      detail,
      onPress: () => {
        dismiss();
        run();
      },
    });
  }
  function attach(text) {
    const entry = {
      title: issue?.displayKey ?? "#" + request.number,
      symbol: issue?.tracker ?? "pull-request",
      url: target.url,
      text,
    };
    const index = input.comments.findIndex((item) => item.url === target.url);
    if (index >= 0) input.comments[index] = entry;
    else input.comments.push(entry);
  }
  function openRevert() {
    const revert = input.review.revert();
    dismiss();
    input.open(itemTab("pull-request", revert));
  }
  const linked = issue ? issues.includes(issue) : primary;
  const linkAction = issue
    ? input.review.setIssueLinked
      ? action(
          linked ? "unlink" : "relink",
          "link",
          linked ? "Unlink from this thread" : "Link to this thread",
          () => input.review.setIssueLinked(issue, !linked),
        )
      : null
    : (input.review.linked ?? primary) && input.review.unlink
      ? action("unlink", "link", "Unlink from this thread", input.review.unlink)
      : !(input.review.linked ?? primary) && input.review.link
        ? action("relink", "link", "Link to this thread", input.review.link)
        : null;
  const watch = issue ? null : input.review.watch;
  const watchAction = (until, name) =>
    menuItem({
      key: "pr-watch-" + until,
      symbol: "eye",
      title: name,
      marked: watch.until === until,
      onPress: () => {
        dismiss();
        if (watch.until !== until) watch.start(until);
      },
    });
  const watchActions = watch
    ? [
        menuDivider(),
        watchAction("checks", "Watch until checks finish"),
        watchAction("merged", "Watch until merged"),
        watch.until ? action("unwatch", "eye-off", "Stop watching", watch.stop) : null,
      ]
    : [];
  const checkoutAction =
    !issue && input.review.checkout && !state.wide
      ? action("checkout", "branch", "Check out branch", () => {
          state.confirmCheckout = true;
        })
      : null;
  const draftAction =
    !issue && input.review.canDraft
      ? action("draft", "pull-request", "Convert to draft", () => input.review.setReady(false))
      : null;
  const checkoutCommand =
    !issue && !input.review.readOnly && hostOf(request.url) === "github.com"
      ? copyText({ text: "gh pr checkout " + request.number }, [
          menuItem({
            key: "pr-copy-checkout",
            symbol: "copy",
            title: "Copy checkout command",
            onPress: dismiss,
          }),
        ])
      : null;
  const canAttach = Array.isArray(input.comments);
  const openExternal = input.review.live
    ? openUrl({ url: target.url }, [
        menuItem({
          key: prefix + "-" + tracker,
          symbol: "open-file",
          title: destinations[tracker] ?? "Open in browser",
          onPress: dismiss,
        }),
      ])
    : action(tracker, "open-file", destinations[tracker] ?? "Open in browser", () =>
        input.open({ kind: "browser", url: target.url }),
      );
  const merged = !issue && request.state === "merged";
  const canRevert = merged && typeof input.review.revert === "function";
  if (state.reverting && canRevert) {
    return {
      trigger,
      overlay: confirmDialog({
        key: "pr-revert-dialog",
        title: "Revert #" + request.number + "?",
        message: "Creates a pull request that reverses the merged changes.",
        confirmKey: "pr-revert-confirm",
        confirmTitle: "Create revert PR",
        danger: false,
        focusReturn: anchor,
        onCancel: dismiss,
        onConfirm: openRevert,
      }),
    };
  }
  const overlay = anchored(
    {
      anchor,
      side: "bottom",
      align: "end",
      gap: 4,
      focusReturn: input.threadId ? "composer-" + input.threadId : anchor,
      onDismiss: dismiss,
    },
    [
      menu({ key: prefix + "-menu", label: title, width: 304 }, [
        ...(input.actions?.items ?? []).map((item) =>
          menuItem({
            ...item,
            onPress:
              item.onPress &&
              (() => {
                dismiss();
                item.onPress();
              }),
          }),
        ),
        linkAction,
        action(
          "refresh",
          "reload",
          "Refresh",
          issue ? () => input.review.refreshIssue(issue) : input.review.refresh,
        ),
        draftAction,
        checkoutAction,
        ...watchActions,
        canAttach ? menuDivider() : null,
        canAttach
          ? action(
              "ask",
              "comment",
              "Ask a question",
              () => attach(target.title),
              issue ? "Add this issue to the composer." : "Add this pull request to the composer.",
            )
          : null,
        canAttach
          ? issue
            ? action(
                "explain",
                "book",
                "Explain this issue",
                () =>
                  attach(
                    "Explain the problem, expected behavior and open questions in this issue.",
                  ),
                "Summarize the problem and expected result.",
              )
            : action(
                "explain",
                "book",
                "Explain this PR",
                () => attach("Explain the changes in this pull request and where to look closely."),
                "Walk through the diff and what to review.",
              )
          : null,
        canAttach
          ? issue
            ? action("plan", "compose", "Plan in this thread", () =>
                attach("Plan how to implement and verify this issue."),
              )
            : action("fix", "hammer", "Fix findings in this thread", () =>
                attach(
                  "Fix the outstanding review findings and failing checks on this pull request.",
                ),
              )
          : null,
        menuDivider(),
        openExternal,
        ...commands.map(({ id, title: name, command, copy }) =>
          copyText({ text: copy }, [
            menuItem({
              key: prefix + "-copy-" + id,
              symbol: id === "link" ? "link" : "copy",
              title: name,
              trailing: [label(keymap.label(command), "reference")],
              onPress: dismiss,
            }),
          ]),
        ),
        checkoutCommand,
        canRevert ? menuDivider() : null,
        !canRevert
          ? null
          : reverted
            ? action("reverted", "pull-request", "View revert #" + reverted.number, openRevert)
            : menuItem({
                key: "pr-revert",
                symbol: "revert",
                title: "Revert changes",
                onPress: () => {
                  state.reverting = true;
                },
              }),
      ]),
    ],
  );
  return { trigger, overlay };
};
