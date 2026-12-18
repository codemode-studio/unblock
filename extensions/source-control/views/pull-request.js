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
              onPress: () =>
                input.open({
                  kind: "diff",
                  branchRange: true,
                  ...(input.review.live && request.baseBranch
                    ? { baseRef: request.baseBranch }
                    : {}),
                }),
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
  const failed =
    check.status === "failure" ||
    check.status === "action-required" ||
    check.status === "cancelled";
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
            if (!expanded && failed) input.review.loadCheckLog?.(check.name);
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
      failed && input.review.rerunCheck
        ? button({
            key: "check-rerun-" + index,
            title: "Re-run",
            compact: true,
            quiet: true,
            disabled: !!input.review.busy,
            onPress: () => input.review.rerunCheck(check),
          })
        : null,
      failed && Array.isArray(input.comments)
        ? attach(input, "check-attach-" + index, {
            title: check.name,
            symbol: "failed",
            url: check.url || ref.url + "#" + index,
            text: "Fix the failing check on #" + ref.number + ".\n" + (details ?? ""),
          })
        : null,
    ]),
    expanded && (details || log?.error)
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
            log?.error
              ? label(log.error, "meta", { w: "full", wrap: true, color: "status-danger" })
              : null,
            details
              ? label(details, "reference", {
                  w: "full",
                  lineHeight: 19,
                  wrap: true,
                  selectable: true,
                  color: "text-weak",
                })
              : null,
            log?.truncated ? label("Showing the last lines", "meta") : null,
          ],
        )
      : null,
  ]);
}

function reply(input, state, thread) {
  const field = "reply-" + input.threadId + "-" + thread.id;
  const busy = !!input.review.busy;
  function cancel() {
    state.reply = null;
    state.drafts.delete(thread.id);
  }
  function submit(text) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    input.review.reply(thread, trimmed, cancel);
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
        onSubmit: ({ text }) => submit(text),
      }),
    ]),
    ui.dialogActions([
      button({
        key: "cancel-reply",
        compact: true,
        title: "Cancel",
        quiet: true,
        disabled: busy,
        onPress: cancel,
      }),
      ui.submitField({ field }, [
        button({
          key: "send-reply",
          compact: true,
          title: "Reply",
          primary: true,
          disabled: busy,
        }),
      ]),
    ]),
  ]);
}

function discussion(input, state, thread, index) {
  const path = thread.path;
  const line = thread.line;
  const canResolve = thread.canResolve !== false && input.review.canResolve !== false;
  const busy = !!input.review.busy;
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
            disabled: busy,
            onPress: () => {
              state.reply = thread.id;
            },
          }),
          canResolve
            ? button({
                key: "resolve-" + index,
                title: thread.isResolved ? "Reopen" : "Resolve",
                compact: true,
                quiet: true,
                disabled: busy,
                onPress: () => input.review.resolve(thread),
              })
            : null,
        ]),
  ]);
}

const VERDICT_LABELS = {
  comment: "Comment",
  approve: "Approve",
  "request-changes": "Request changes",
};

function reviewComposer(input, state) {
  const verdicts = input.review.verdicts ?? [];
  if (!verdicts.length) return null;
  const verdict = verdicts.includes(state.verdict) ? state.verdict : verdicts[0];
  state.verdict = verdict;
  const body = state.reviewBody ?? "";
  const busy = !!input.review.busy;
  const needsSha = verdict === "approve" && !input.review.request?.headSha;
  const needsBody = verdict !== "approve" && !body.trim();
  const field = "pr-review-body-" + input.threadId + "-" + input.review.request.number;

  function cancel() {
    state.reviewOpen = false;
    state.reviewBody = "";
  }

  function submit(text) {
    if (busy || needsSha) return;
    const content = text ?? state.reviewBody ?? "";
    if (verdict !== "approve" && !content.trim()) return;
    input.review.submitReview({ verdict, body: content }, cancel);
  }

  return col(
    {
      key: "pr-review-form",
      w: "full",
      gap: 10,
      pad: 12,
      radius: radius.lg,
      fill: "surface-1",
      shadow: "ring",
      shrink: false,
    },
    [
      verdicts.length > 1
        ? ui.segments(
            verdicts.map((id) => ({
              key: id,
              title: VERDICT_LABELS[id] ?? id,
            })),
            verdict,
            (next) => {
              state.verdict = next;
            },
            "pr-verdict",
          )
        : null,
      col({ w: "full", fill: "bg-base", radius: radius.lg, shadow: "input", pad: 10 }, [
        ui.textField({
          id: field,
          placeholder:
            verdict === "approve"
              ? "Add an optional approval note"
              : verdict === "request-changes"
                ? "Describe the changes needed"
                : "Write a review comment",
          autoFocus: true,
          transient: true,
          maxLines: 6,
          initial: body,
          onChange: ({ text }) => {
            state.reviewBody = text;
          },
          onEscape: cancel,
          onSubmit: ({ text }) => submit(text),
        }),
      ]),
      ui.dialogActions([
        button({
          key: "pr-review-cancel",
          compact: true,
          title: "Cancel",
          quiet: true,
          disabled: busy,
          onPress: cancel,
        }),
        button({
          key: "pr-review-submit",
          compact: true,
          title: VERDICT_LABELS[verdict] ?? "Submit review",
          primary: true,
          disabled: busy || needsSha || needsBody,
          onPress: () => submit(state.reviewBody),
        }),
      ]),
    ],
  );
}

function formField(id, title, props) {
  return col({ w: "full", gap: 6, shrink: false }, [
    label(title, "section"),
    col({ w: "full", fill: "bg-base", radius: radius.lg, shadow: "input", pad: 10 }, [
      ui.textField({ id, name: title, transient: true, keepText: true, ...props }),
    ]),
  ]);
}

function createForm(input) {
  const create = input.review.create;
  const { draft, git } = create;
  const busy = !!create.busy;
  const set =
    (name) =>
    ({ text }) =>
      create.setField(name, text);
  return col({ key: "pr-create-form", w: "full", grow: 1, minH: 0 }, [
    col({ w: "full", grow: 1, minH: 0, scrollY: true, px: 18, pt: 14, pb: 18, gap: 14 }, [
      row({ w: "full", align: "center", gap: 8, shrink: false }, [
        icon("pull-request", "status-success", 16),
        label("New pull request", "card", { grow: 1 }),
        button({
          key: "pr-generate",
          title: "Write with agent",
          symbol: "regenerate",
          compact: true,
          disabled: busy,
          onPress: create.generate,
        }),
      ]),
      row({ key: "pr-create-branch", align: "center", gap: 8, minW: 0, shrink: false }, [
        icon("branch", "icon-weak", 14),
        label(git?.branch ?? input.branch ?? "", "reference", {
          truncate: true,
          color: "text-weak",
        }),
        label("→", "control"),
        label(draft.base.trim() || "Default branch", "reference", {
          truncate: true,
          color: "text-weak",
        }),
      ]),
      ui.feedback("pr-create-error", create.error, { dismiss: create.dismissError }),
      formField("pr-create-title", "Title", {
        maxLines: 1,
        autoFocus: true,
        value: draft.title,
        valueVersion: draft.revision,
        onChange: set("title"),
        onEscape: create.cancel,
        onSubmit: create.submit,
      }),
      formField("pr-create-body", "Description", {
        maxLines: 8,
        value: draft.body,
        valueVersion: draft.revision,
        onChange: set("body"),
        onEscape: create.cancel,
      }),
      formField("pr-create-base", "Base branch", {
        maxLines: 1,
        placeholder: "Default branch",
        value: draft.base,
        valueVersion: draft.revision,
        onChange: set("base"),
        onEscape: create.cancel,
      }),
      row({ w: "full", align: "center", gap: 8, shrink: false }, [
        label("Open as draft", "control", { grow: 1, color: "text-strong" }),
        ui.settingsSwitch({
          key: "pr-create-draft",
          title: "Open as draft",
          checked: draft.draft,
          disabled: busy,
          onPress: () => create.setField("draft", !draft.draft),
        }),
      ]),
    ]),
    divider(),
    row({ w: "full", minH: 60, shrink: false, align: "center", gap: 8, pad: 14 }, [
      git?.unpushed
        ? button({
            key: "pr-push-branch",
            title: "Push branch",
            compact: true,
            disabled: busy,
            onPress: create.push,
          })
        : null,
      box({ grow: 1 }),
      ui.toolbarActions([
        button({
          key: "pr-create-cancel",
          title: "Cancel",
          compact: true,
          quiet: true,
          disabled: busy,
          onPress: create.cancel,
        }),
        button({
          key: "pr-create-submit",
          title: "Create pull request",
          compact: true,
          primary: true,
          disabled: busy || !draft.title.trim() || !!git?.unpushed,
          onPress: create.submit,
        }),
      ]),
    ]),
  ]);
}

function readyFooter(input) {
  const busy = !!input.review.busy;
  const canReady = !!input.review.canReady;
  return row(
    { key: "merge-actions", w: "full", minH: 60, shrink: false, align: "center", gap: 8, pad: 14 },
    [
      icon("pull-request", "icon-weak"),
      label("Draft", "control", { grow: 1, minW: 0, wrap: true }),
      button({
        key: "pr-ready",
        title: "Ready for review",
        primary: canReady,
        disabled: !canReady || busy,
        onPress: () => input.review.setReady(true),
      }),
    ],
  );
}

function merge(input, state) {
  const { request, blocked, busy } = input.review;
  const approved = request.reviewDecision === "approved";
  const confirm = state.confirm && !blocked && !busy;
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
              disabled: !!busy,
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
          disabled: !!blocked || !!busy,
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
  const { request, issues, detached, loading, error, create } = input.review;
  if (create?.open) return createForm(input);
  if (loading) return col({ key: "request-loading", w: "full", grow: 1 });
  if (!request)
    return empty(
      "pull-request",
      detached ? "No linked pull request" : "No pull request for this branch",
      col({ gap: 12, align: "center" }, [
        error ? ui.feedback("pr-error", error, { dismiss: input.review.dismissError }) : null,
        detached
          ? button({
              key: "pr-relink",
              title: "Link #" + detached.number + " to this thread",
              onPress: input.review.relink,
            })
          : create
            ? button({
                key: "pr-create-open",
                title: "Create pull request",
                primary: true,
                onPress: create.start,
              })
            : issues.length
              ? button({
                  key: "request-linked",
                  title: "View linked items",
                  onPress: () => input.open("linked"),
                })
              : null,
      ]),
    );
  const key = input.threadId + "-" + request.url;
  if (!states.has(key)) states.set(key, { drafts: new Map() });
  const state = states.get(key);
  const { trigger, overlay } = reviewActions(input, state);
  const active = request.state === "open";
  const comments = request.comments ?? [];
  const canReview = active && (input.review.verdicts?.length ?? 0) > 0;
  const hasReviewSection =
    request.reviewThreads.length || request.reviews.length || comments.length || canReview;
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
        error
          ? ui.feedback("pr-error", error, {
              dismiss: input.review.dismissError,
              action:
                input.review.dismissError || !input.review.retry
                  ? null
                  : button({
                      key: "pr-error-retry",
                      title: "Try again",
                      compact: true,
                      onPress: input.review.retry,
                    }),
            })
          : null,
        heading(input, request, trigger),
        request.checks.length
          ? col({ key: "request-checks", w: "full", gap: 2, shrink: false }, [
              row({ w: "full", align: "center", pb: 4 }, [
                label("Checks", "section", { grow: 1 }),
                input.review.refreshed ? label("Checked just now", "meta") : null,
              ]),
              ...request.checks.map((check, i) => checkRow(input, state, check, i)),
            ])
          : null,
        hasReviewSection
          ? col({ key: "request-review", w: "full", gap: 12, shrink: false }, [
              row({ w: "full", align: "center", gap: 8 }, [
                label("Review", "section", { grow: 1 }),
                canReview && !state.reviewOpen
                  ? button({
                      key: "pr-review-open",
                      title: "Review",
                      compact: true,
                      disabled: !!input.review.busy,
                      onPress: () => {
                        state.reviewOpen = true;
                      },
                    })
                  : null,
              ]),
              state.reviewOpen && canReview ? reviewComposer(input, state) : null,
              ...[...request.reviews, ...comments]
                .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
                .map((comment) => note(comment, input.now)),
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
    active
      ? request.isDraft && input.review.setReady
        ? readyFooter(input)
        : merge(input, state)
      : null,
    overlay,
  ]);
};
