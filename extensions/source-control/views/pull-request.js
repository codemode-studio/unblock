const ui = require("./view");
const { col, row, box, icon, label, button, radius } = ui;
const { attach, note, empty, divider } = require("./review-items");
const reviewActions = require("./review-actions");
const states = new Map();

function heading(input, request, trigger) {
  const merged = request.state === "merged";
  const color = merged
    ? "text-interactive"
    : request.state === "closed"
      ? "status-danger"
      : request.isDraft
        ? "text-weak"
        : "status-success";
  const status = merged
    ? "Merged"
    : request.state === "closed"
      ? "Closed"
      : request.isDraft
        ? "Draft"
        : "Open";
  return col({ key: "request-heading", w: "full", shrink: false, gap: 8 }, [
    row({ w: "full", gap: 7, align: "center" }, [
      icon(merged ? "merge" : "pull-request", color, 16),
      label(status, "control", { weight: 500, color }),
      label("#" + request.number, "reference"),
      box({ grow: 1 }),
      ui.toolbarActions([
        input.review.primary
          ? button({
              key: "review-diff",
              title: "View diff",
              compact: true,
              onPress: () => input.open({ kind: "diff", branchRange: true }),
            })
          : null,
        trigger,
      ]),
    ]),
    label(request.title, "title", { wrap: true, selectable: true }),
    row({ align: "center", gap: 8, minW: 0 }, [
      icon("branch", "icon-weak", 14),
      label(request.headBranch, "reference", { truncate: true, color: "text-weak" }),
      label("→", "control"),
      label(request.baseBranch, "reference", { truncate: true, color: "text-weak" }),
      box({ grow: 1 }),
      label("+" + request.additions, "reference", { color: "status-success" }),
      label("−" + request.deletions, "reference", { color: "status-danger" }),
    ]),
    request.body ? label(request.body, "body", { wrap: true, selectable: true, pt: 4 }) : null,
  ]);
}

function checkRow(input, state, check, index) {
  const expanded = state.check === index;
  const failed = check.status === "failure" || check.status === "action-required";
  const [symbol, color] = failed
    ? ["failed", "status-danger"]
    : check.status === "success"
      ? ["passed", "status-success"]
      : check.status === "pending"
        ? ["working", "text-interactive"]
        : ["clock", "text-weaker"];
  const log = input.review.logs?.find((item) => item.name === check.name);
  const details = log?.log ?? log?.detail ?? check.description;
  const ref = input.review.request;
  return col({ key: "check-row-" + index, w: "full", shrink: false, gap: 4 }, [
    row({ w: "full", h: 36, align: "center", gap: 8 }, [
      row(
        {
          key: "check-" + index,
          role: "button",
          label: check.name,
          focusable: true,
          grow: 1,
          minW: 0,
          h: 32,
          gap: 8,
          align: "center",
          radius: radius.md,
          hover: "surface-hover",
          onPress: () => {
            state.check = expanded ? null : index;
          },
        },
        [
          icon(symbol, color, 15),
          label(check.name, "control", { grow: 1, color: "text-strong", truncate: true }),
          label(check.description || check.status, "meta", {
            color: failed ? color : "text-weaker",
            truncate: true,
          }),
          box({ w: 14, h: 14, center: true, rotate: expanded ? 90 : 0 }, [
            icon("right", "icon-weak", 10),
          ]),
        ],
      ),
      failed
        ? attach(input, "check-attach-" + index, {
            title: check.name,
            symbol: "failed",
            url: check.url || ref.url + "#" + index,
            text: "Fix the failing check on #" + ref.number + ".\n" + (details ?? ""),
          })
        : null,
    ]),
    expanded && details
      ? col(
          {
            key: "check-log-" + index,
            w: "full",
            pad: 12,
            fill: "bg-weak",
            radius: radius.lg,
            shadow: "input",
            gap: 8,
            shrink: false,
          },
          [
            label(details, "reference", {
              w: "full",
              lineHeight: 19,
              wrap: true,
              selectable: true,
              color: "text-weak",
            }),
            log?.truncated ? label("Showing the last lines", "meta") : null,
          ],
        )
      : null,
  ]);
}

function reply(input, state, thread) {
  const field = "reply-" + input.threadId + "-" + thread.id;
  function cancel() {
    state.reply = null;
    state.drafts.delete(thread.id);
  }
  return col({ key: "reply-editor", w: "full", gap: 10, shrink: false }, [
    col({ w: "full", fill: "bg-base", radius: radius.lg, shadow: "input", pad: 10 }, [
      ui.textField({
        id: field,
        placeholder: "Write a reply",
        autoFocus: true,
        transient: true,
        maxLines: 6,
        initial: state.drafts.get(thread.id) ?? "",
        onChange: ({ text }) => state.drafts.set(thread.id, text),
        onEscape: cancel,
        onSubmit: ({ text }) => {
          input.review.reply(thread, text);
          cancel();
        },
      }),
    ]),
    ui.dialogActions([
      button({ key: "cancel-reply", compact: true, title: "Cancel", quiet: true, onPress: cancel }),
      ui.submitField({ field }, [
        button({ key: "send-reply", compact: true, title: "Reply", primary: true }),
      ]),
    ]),
  ]);
}

function discussion(input, state, thread, index) {
  const path = thread.path;
  const line = thread.line;
  return col({ key: "review-" + thread.id, w: "full", gap: 12, shrink: false }, [
    row(
      {
        key: "review-code-" + index,
        role: "button",
        label: path,
        focusable: true,
        w: "full",
        gap: 8,
        align: "center",
        h: 28,
        radius: radius.md,
        hover: "surface-hover",
        onPress: () =>
          input.open({ kind: "code", path, line, side: thread.side === "left" ? "old" : "new" }),
      },
      [
        icon("file", "icon-weak", 14),
        label(path, "reference", { grow: 1, minW: 0, truncate: true, color: "text-weak" }),
        line ? label("L" + line, "reference", { color: "text-interactive" }) : null,
        thread.isOutdated ? label("Outdated", "meta") : null,
        thread.isResolved ? icon("check", "status-success", 15) : null,
        icon("open-file", "icon-weak", 14),
      ],
    ),
    ...thread.comments.map((comment) => note(comment, input.now)),
    state.reply === thread.id
      ? reply(input, state, thread)
      : row({ key: "comment-actions", w: "full", align: "center", gap: 4, pl: 30 }, [
          button({
            key: "reply-" + index,
            title: "Reply",
            compact: true,
            onPress: () => {
              state.reply = thread.id;
            },
          }),
          thread.canResolve === false
            ? null
            : button({
                key: "resolve-" + index,
                title: thread.isResolved ? "Reopen" : "Resolve",
                compact: true,
                quiet: true,
                onPress: () => input.review.resolve(thread),
              }),
        ]),
  ]);
}

function merge(input, state) {
  const { request, blocked } = input.review;
  const approved = request.reviewDecision === "approved";
  const confirm = state.confirm && !blocked;
  return row(
    { key: "merge-actions", w: "full", minH: 60, shrink: false, align: "center", gap: 8, pad: 14 },
    [
      icon(blocked ? "attention" : "passed", blocked ? "icon-weak" : "status-success"),
      label(
        confirm
          ? "Merge into " + request.baseBranch + "?"
          : blocked || (approved ? "Approved" : "Ready to merge"),
        "control",
        { grow: 1, minW: 0, wrap: true },
      ),
      ui.toolbarActions([
        confirm
          ? button({
              compact: true,
              key: "merge-cancel",
              title: "Cancel",
              quiet: true,
              onPress: () => {
                state.confirm = false;
              },
            })
          : null,
        button({
          compact: confirm,
          key: confirm ? "merge-confirm" : "merge",
          title: confirm ? "Confirm merge" : "Merge",
          primary: !blocked,
          disabled: !!blocked,
          onPress: () => {
            if (confirm) input.review.merge();
            state.confirm = !confirm;
          },
        }),
      ]),
    ],
  );
}

module.exports = (input) => {
  const { request, issues, detached } = input.review;
  if (!request)
    return empty(
      "pull-request",
      detached ? "No linked pull request" : "No pull request for this branch",
      detached
        ? button({
            key: "pr-relink",
            title: "Link #" + detached.number + " to this thread",
            onPress: input.review.relink,
          })
        : issues.length
          ? button({
              key: "request-linked",
              title: "View linked items",
              onPress: () => input.open("linked"),
            })
          : null,
    );
  const key = input.threadId + "-" + request.url;
  if (!states.has(key)) states.set(key, { drafts: new Map() });
  const state = states.get(key);
  const { trigger, overlay } = reviewActions(input, state);
  const active = request.state === "open";
  return col({ key: "request-view", w: "full", grow: 1, minH: 0 }, [
    col(
      {
        key: "request-" + key,
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        px: 18,
        pt: 10,
        pb: 18,
        gap: 18,
      },
      [
        heading(input, request, trigger),
        request.checks.length
          ? col({ w: "full", gap: 2, shrink: false }, [
              row({ w: "full", align: "center", pb: 4 }, [
                label("Checks", "section", { grow: 1 }),
                input.review.refreshed ? label("Checked just now", "meta") : null,
              ]),
              ...request.checks.map((check, i) => checkRow(input, state, check, i)),
            ])
          : null,
        request.reviewThreads.length || request.reviews.length
          ? col({ w: "full", gap: 12, shrink: false }, [
              label("Review", "section"),
              ...request.reviews.map((comment) => note(comment, input.now)),
              ...request.reviewThreads.map((thread, i) => discussion(input, state, thread, i)),
            ])
          : null,
        (issues.length || input.review.related.length) && input.review.primary
          ? ui.item("review-linked", "Linked items", false, () => input.open("linked"), [
              icon("link", "icon-weak"),
              label("Linked items", "control", { grow: 1 }),
              label(String(issues.length + input.review.related.length), "meta"),
              icon("right", "icon-weak", 12),
            ])
          : null,
      ],
    ),
    active ? divider() : null,
    active ? merge(input, state) : null,
    overlay,
  ]);
};
