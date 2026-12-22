const ui = require("./view");
const { col, row, box, icon, label, button, iconButton, radius } = ui;
const items = require("./review-items");
const { attach, empty, divider } = items;
const reviewActions = require("./review-actions");
const states = new Map();
let pendingSerial = 0;
let codeRender = 0;

const TABS = [
  { key: "summary", title: "Summary" },
  { key: "timeline", title: "Timeline" },
  { key: "code", title: "Code" },
  { key: "artifacts", title: "Artifacts" },
];
const FILTERS = [
  { key: "all", title: "All activity" },
  { key: "comments", title: "Comments" },
  { key: "reviews", title: "Reviews" },
  { key: "threads", title: "Code comments" },
  { key: "unresolved", title: "Unresolved" },
];
const VERDICT_LABELS = {
  comment: "Comment",
  approve: "Approve",
  "request-changes": "Request changes",
};
const MERGE_METHOD_LABELS = {
  merge: "Merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
  "fast-forward": "Fast-forward",
};
const FAILED = new Set(["failure", "action-required", "cancelled"]);
const PASSED = new Set(["success", "skipped", "neutral"]);
const LONG_COMMENT = { characters: 1200, lines: 18, height: 320 };
const OPEN_DIFF_LINES = 800;
const MAX_INLINE_FILE_LINES = 400;

function stateOf(input, url) {
  const key = (input.threadId ?? "page") + "-" + url;
  if (!states.has(key))
    states.set(key, {
      key,
      tab: "summary",
      drafts: new Map(),
      expanded: new Set(),
      toggled: new Map(),
      fullFiles: new Set(),
      descriptionOpen: true,
      checksOpen: null,
      commentsOpen: true,
      filter: "all",
      sort: "newest",
      editing: false,
      editTitle: "",
      editBody: "",
      editVersion: 0,
      pendingComments: [],
      inlineDraft: null,
      fileFilter: "",
      fileFilterVersion: 0,
      mergeMethod: null,
      mergeMethodOpen: false,
      composer: { open: false, mode: null },
      comment: { text: "", posting: false, error: null },
      review: { text: "", verdict: null, posting: false, error: null },
    });
  return states.get(key);
}

function statusOf(request) {
  if (request.state === "merged") return ["Merged", "text-interactive", "merge"];
  if (request.state === "closed") return ["Closed", "status-danger", "pull-request"];
  if (request.isDraft) return ["Draft", "text-weak", "pull-request"];
  return ["Open", "status-success", "pull-request"];
}

function repositoryOf(url) {
  const found = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:pull|pulls|merge_requests)\/\d+/.exec(
    url ?? "",
  );
  return found?.[1] ?? null;
}

function hostOf(url) {
  return /^https?:\/\/([^/]+)/.exec(url ?? "")?.[1]?.toLowerCase() ?? null;
}

function authorOf(actor) {
  if (!actor) return "Unknown";
  if (typeof actor === "string") return actor;
  return actor.login || actor.name || "Unknown";
}

function ageOf(iso, now) {
  return iso && now ? items.age(iso, now) : null;
}

function external(input, key, url, title, children, props = {}) {
  const live = !!input.review.live;
  const node = row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      align: "center",
      gap: 4,
      minW: 0,
      radius: radius.sm,
      hover: "surface-hover",
      onPress: live ? () => {} : () => input.open({ kind: "browser", url }),
      ...props,
    },
    children,
  );
  return live ? ui.openUrl({ url }, [node]) : node;
}

function fold(key, title, open, onPress, trailing = []) {
  return row({ w: "full", h: 28, align: "center", gap: 8, shrink: false }, [
    row(
      {
        key,
        role: "button",
        label: title,
        focusable: true,
        align: "center",
        gap: 4,
        h: 24,
        px: 4,
        ml: -4,
        radius: radius.sm,
        hover: "surface-hover",
        onPress,
      },
      [label(title, "section"), icon(open ? "down" : "right", "icon-weak", 10)],
    ),
    box({ grow: 1 }),
    ...trailing,
  ]);
}

function checksSummary(checks) {
  const real = checks.filter((check) => !check.placeholder);
  const failed = real.filter((check) => FAILED.has(check.status)).length;
  const pending = real.filter((check) => check.status === "pending").length;
  const passed = real.filter((check) => PASSED.has(check.status)).length;
  if (failed)
    return [
      failed + (failed === 1 ? " check failed" : " checks failed"),
      "failed",
      "status-danger",
    ];
  if (pending) return [pending + " in progress", "working", "text-interactive"];
  if (real.length && passed === real.length)
    return ["All checks passed", "passed", "status-success"];
  return [passed + " of " + real.length + " passing", "clock", "text-weaker"];
}

function crumbs(input, { url, number, repository, status, trigger, checkout }) {
  const back = input.threadId ? (input.tab?.url ? () => input.open("linked") : null) : input.back;
  const headerLeft = back || !input.standalone ? 8 : input.pad;
  const headerRight = !input.standalone ? 12 : input.pad;
  return row(
    {
      key: "request-crumbs",
      w: "full",
      h: 44,
      pl: headerLeft,
      pr: headerRight,
      align: "center",
      gap: ui.toolbarLayout.gap,
      shrink: false,
    },
    [
      back
        ? iconButton({
            key: "request-back",
            title: input.threadId ? "Linked items" : "Back",
            symbol: "left",
            onPress: back,
          })
        : null,
      repository ? label(repository, "meta", { truncate: true, minW: 0, shrink: true }) : null,
      url
        ? external(input, "request-external", url, "Open #" + number + " in browser", [
            label("#" + number, "meta", { color: "text-interactive" }),
            icon("open-file", "text-interactive", 11),
          ])
        : label("#" + number, "meta"),
      box({ grow: 1 }),
      status
        ? row(
            {
              key: "request-status",
              h: 28,
              px: 8,
              gap: 5,
              align: "center",
              shrink: false,
              radius: radius.lg,
              shadow: "ring",
            },
            [
              icon(status[2], status[1], 13),
              label(status[0], "meta", { color: status[1], weight: 500 }),
            ],
          )
        : null,
      ui.toolbarActions([checkout, trigger]),
    ],
  );
}

function header(input, state, request, trigger, wide) {
  const status = statusOf(request);
  const repository = input.tab?.link?.repository ?? repositoryOf(request.url);
  const checkout =
    wide && input.review.checkout
      ? button({
          key: "pr-checkout",
          title: "Check out",
          symbol: "branch",
          showTitle: true,
          compact: true,
          disabled: !!input.review.busy,
          onPress: () => {
            state.confirmCheckout = true;
          },
        })
      : null;
  const author = authorOf(request.author);
  const updated = ageOf(request.updatedAt, input.now);
  const github = hostOf(request.url) === "github.com";
  const command = "gh pr checkout " + request.number;
  const changed = request.changedFiles;
  return col({ key: "request-heading", w: "full", shrink: false, pb: 12 }, [
    crumbs(input, {
      url: request.url,
      number: request.number,
      repository,
      status,
      trigger,
      checkout,
    }),
    col({ w: "full", px: input.pad, gap: 8, shrink: false }, [
      state.editing
        ? col({ key: "pr-edit-form", w: "full", gap: 8, shrink: false }, [
            ui.textField({
              id: "pr-edit-title",
              maxLines: 1,
              name: "Pull request title",
              placeholder: "Pull request title",
              value: state.editTitle,
              valueVersion: state.editVersion,
              transient: true,
              disabled: !!input.review.busy,
              onChange: ({ text }) => {
                state.editTitle = text;
              },
            }),
            ui.textarea({
              id: "pr-edit-body",
              name: "Pull request description",
              placeholder: "Describe this pull request",
              value: state.editBody,
              valueVersion: state.editVersion,
              transient: true,
              minH: 88,
              maxLines: 10,
              disabled: !!input.review.busy,
              onChange: ({ text }) => {
                state.editBody = text;
              },
            }),
            row({ w: "full", gap: 6, justify: "end", align: "center", shrink: false }, [
              button({
                key: "pr-edit-cancel",
                title: "Cancel",
                compact: true,
                quiet: true,
                disabled: !!input.review.busy,
                onPress: () => {
                  state.editing = false;
                },
              }),
              button({
                key: "pr-edit-save",
                title: "Save",
                compact: true,
                primary: true,
                disabled: !!input.review.busy || !state.editTitle.trim(),
                onPress: () => {
                  const nextTitle = state.editTitle.trim();
                  if (!nextTitle || !input.review.update) return;
                  input.review.update({ title: nextTitle, body: state.editBody }, () => {
                    state.editing = false;
                  });
                },
              }),
            ]),
          ])
        : row({ w: "full", gap: 8, align: "start", shrink: false }, [
            label(request.title, "title", {
              grow: 1,
              minW: 0,
              wrap: true,
              selectable: true,
            }),
            input.review.canEdit && input.review.update
              ? iconButton({
                  key: "pr-edit-start",
                  symbol: "rename",
                  title: "Edit title and description",
                  disabled: !!input.review.busy,
                  onPress: () => {
                    state.editing = true;
                    state.editTitle = request.title ?? "";
                    state.editBody = request.body ?? "";
                    state.editVersion++;
                  },
                })
              : null,
          ]),
      row({ key: "pr-author-row", w: "full", align: "center", gap: 6, minW: 0 }, [
        ui.avatar(author, "violet", 16),
        label(author, "control", { color: "text-strong", truncate: true, shrink: true }),
        updated
          ? label("· updated " + updated.toLowerCase(), "meta", {
              key: "pr-author-updated",
              truncate: true,
              shrink: true,
            })
          : null,
        box({ key: "pr-author-spacer", grow: 1 }),
        github && input.width >= 420 && !input.review.readOnly
          ? ui.copyText({ key: "pr-copy-checkout-wrap", text: command }, [
              row(
                {
                  key: "pr-copy-checkout",
                  role: "button",
                  label: "Copy " + command,
                  focusable: true,
                  px: 4,
                  h: 22,
                  align: "center",
                  radius: radius.sm,
                  hover: "surface-hover",
                  onPress: () => {},
                },
                [label(command, "reference", { truncate: true })],
              ),
            ])
          : null,
      ]),
      row({ w: "full", align: "center", gap: 8, minW: 0 }, [
        label(request.baseBranch, "reference", {
          truncate: true,
          shrink: true,
          color: "text-weak",
        }),
        label("←", "control"),
        label(request.headBranch, "reference", {
          truncate: true,
          shrink: true,
          color: "text-weak",
        }),
        box({ grow: 1 }),
        row(
          {
            key: "request-files",
            role: "button",
            label: "Show changes",
            focusable: true,
            align: "center",
            gap: 6,
            h: 24,
            px: 4,
            shrink: false,
            radius: radius.sm,
            hover: "surface-hover",
            onPress: () => selectTab(input, state, "code"),
          },
          [
            changed != null ? icon("file", "icon-weak", 13) : null,
            changed != null ? label(changed + (changed === 1 ? " file" : " files"), "meta") : null,
            label("+" + request.additions, "reference", { color: "status-success" }),
            label("−" + request.deletions, "reference", { color: "status-danger" }),
          ],
        ),
      ]),
    ]),
  ]);
}

function tabsOf(input) {
  return TABS.filter(
    (tab) =>
      tab.key !== "code" || input.review.primary || input.review.loadDiff || input.review.diff,
  );
}

function selectTab(input, state, tab) {
  state.tab = tab;
  if (tab === "code" && !input.review.diff) input.review.loadDiff?.();
  if (tab === "artifacts" && !input.review.artifacts) input.review.loadArtifacts?.();
}

function tabBar(input, state, request) {
  const checks = request.checks ?? [];
  const [checksLabel, symbol, tone] = checksSummary(checks);
  const narrow = input.width < 460;
  return row(
    {
      key: "request-tabs",
      w: "full",
      h: 48,
      px: input.pad,
      align: "center",
      gap: 8,
      shrink: false,
    },
    [
      row({ shrink: true, minW: 0 }, [
        ui.segments(tabsOf(input), state.tab, (tab) => selectTab(input, state, tab), "pr-tab"),
      ]),
      box({ grow: 1 }),
      checks.length
        ? ui.tooltip({ text: checksLabel }, [
            row(
              {
                key: "request-checks-summary",
                role: "button",
                label: checksLabel,
                focusable: true,
                align: "center",
                gap: 6,
                h: 28,
                px: 6,
                shrink: false,
                radius: radius.lg,
                hover: "surface-hover",
                onPress: () => {
                  state.tab = "summary";
                  state.checksOpen = true;
                },
              },
              [
                icon(symbol, tone, 14),
                narrow ? null : label(checksLabel, "meta", { color: "text-weak" }),
              ],
            ),
          ])
        : null,
    ],
  );
}

function property(title, symbol, children) {
  return row({ w: "full", minH: 28, align: "center", gap: 8, shrink: false }, [
    row({ w: 104, gap: 8, align: "center", shrink: false }, [
      icon(symbol, "icon-weak", 14),
      label(title, "control"),
    ]),
    row({ grow: 1, minW: 0, gap: 6, align: "center", wrap: true }, children),
  ]);
}

function chip(key, text) {
  return ui.chip({ key, text, tone: "subtle" });
}

function properties(request) {
  const reviewers = request.reviewers ?? [];
  const labels = request.labels ?? [];
  return col({ key: "request-properties", w: "full", gap: 2, shrink: false }, [
    property(
      "Reviewers",
      "account",
      reviewers.length
        ? reviewers.map((reviewer, i) =>
            row({ key: "reviewer-" + i, gap: 6, align: "center", shrink: false }, [
              ui.avatar(authorOf(reviewer), "blue", 16),
              label(authorOf(reviewer), "control", { color: "text-strong" }),
            ]),
          )
        : [label("None", "control", { color: "text-weaker" })],
    ),
    property(
      "Labels",
      "hash",
      labels.length
        ? labels.map((item, i) => chip("label-" + i, item.name))
        : [label("None", "control", { color: "text-weaker" })],
    ),
  ]);
}

function description(input, state, request) {
  const body = request.body?.trim();
  return col({ key: "request-description", w: "full", gap: 6, shrink: false }, [
    fold("request-description-toggle", "Description", state.descriptionOpen, () => {
      state.descriptionOpen = !state.descriptionOpen;
    }),
    state.descriptionOpen
      ? body
        ? items.markdown("request-body-" + request.url, body, input.contentWidth, input.open)
        : label("No description", "body", { color: "text-weaker" })
      : null,
  ]);
}

function checkRow(input, state, check, index) {
  const expanded = state.check === index;
  const failed = FAILED.has(check.status);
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
    row({ w: "full", h: 32, align: "center", gap: 8 }, [
      row(
        {
          key: "check-" + index,
          role: "button",
          label: check.name,
          focusable: true,
          grow: 1,
          minW: 0,
          h: 28,
          px: 4,
          gap: 8,
          align: "center",
          radius: radius.lg,
          hover: "surface-hover",
          onPress: () => {
            state.check = expanded ? null : index;
            if (!expanded) input.review.loadCheckLog?.(check.name);
          },
        },
        [
          icon(symbol, color, 15),
          label(check.name, "control", { grow: 1, color: "text-strong", truncate: true }),
          check.required ? chip("check-required-" + index, "Required") : null,
          label(check.description || check.status, "meta", {
            color: failed ? color : "text-weaker",
            truncate: true,
            shrink: true,
          }),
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
            url: check.url || ref.url + "#check-" + index,
            text: "Fix the failing check on #" + ref.number + ".\n" + (details ?? ""),
          })
        : null,
    ]),
    expanded && (log?.loading || details || log?.error || check.url)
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
            log?.loading ? items.skeletonBar("check-log-loading-" + index, 180, 12) : null,
            log?.error
              ? row({ key: "check-log-error-" + index, w: "full", gap: 8, align: "center" }, [
                  label(log.error, "meta", {
                    grow: 1,
                    minW: 0,
                    wrap: true,
                    color: "status-danger",
                  }),
                  input.review.loadCheckLog
                    ? button({
                        key: "check-log-retry-" + index,
                        title: "Retry",
                        compact: true,
                        quiet: true,
                        onPress: () => input.review.loadCheckLog(check.name),
                      })
                    : null,
                ])
              : null,
            details
              ? col(
                  {
                    key: "check-log-body-" + index,
                    w: "full",
                    maxH: 280,
                    scrollY: true,
                    shrink: false,
                  },
                  [
                    label(details, "reference", {
                      w: "full",
                      wrap: true,
                      selectable: true,
                      color: "text-weak",
                    }),
                  ],
                )
              : null,
            row(
              {
                key: "check-log-footer-" + index,
                w: "full",
                gap: 8,
                align: "center",
                shrink: false,
              },
              [
                log?.truncated ? label("Showing the last lines", "meta") : null,
                box({ grow: 1 }),
                details
                  ? ui.copyText({ text: details }, [
                      button({
                        key: "check-copy-" + index,
                        title: "Copy log",
                        symbol: "copy",
                        compact: true,
                        quiet: true,
                        onPress: () => {},
                      }),
                    ])
                  : null,
                check.url
                  ? external(input, "check-open-" + index, check.url, "Open " + check.name, [
                      label("Open details", "meta", { color: "text-interactive" }),
                      icon("open-file", "text-interactive", 11),
                    ])
                  : null,
              ],
            ),
          ],
        )
      : null,
  ]);
}

function checksSection(input, state, request) {
  const checks = request.checks ?? [];
  if (!checks.length) return null;
  const hasFailed = checks.some((check) => FAILED.has(check.status));
  const open =
    state.checksOpen ??
    checks.some((check) => FAILED.has(check.status) || check.status === "pending");
  return col({ key: "request-checks", w: "full", gap: 2, shrink: false }, [
    fold(
      "request-checks-toggle",
      "Checks",
      open,
      () => {
        state.checksOpen = !open;
      },
      [
        input.review.refreshed ? label("Checked just now", "meta") : null,
        hasFailed && input.review.rerunFailedChecks
          ? button({
              key: "pr-checks-rerun-failed",
              title: "Re-run failed",
              compact: true,
              quiet: true,
              disabled: !!input.review.busy,
              onPress: () => input.review.rerunFailedChecks(),
            })
          : null,
      ].filter(Boolean),
    ),
    ...(open ? checks.map((check, i) => checkRow(input, state, check, i)) : []),
  ]);
}

function replyEditor(input, state, thread) {
  const field = "reply-" + (input.threadId ?? "page") + "-" + thread.id;
  if (!state.drafts.has(thread.id))
    state.drafts.set(thread.id, { text: "", posting: false, error: null });
  const draft = state.drafts.get(thread.id);
  const busy = !!input.review.busy || draft.posting;
  function cancel() {
    if (draft.posting) return;
    state.reply = null;
    state.drafts.delete(thread.id);
  }
  function submit(text) {
    const trimmed = (text ?? draft.text).trim();
    if (!trimmed || busy) return;
    draft.text = text ?? draft.text;
    input.review.reply(
      thread,
      trimmed,
      () => {
        if (input.review.live && draft.text) return;
        if (state.reply === thread.id) state.reply = null;
        state.drafts.delete(thread.id);
      },
      draft,
    );
  }
  return col({ key: "reply-editor", w: "full", gap: 10, shrink: false }, [
    ui.textarea({
      id: field,
      placeholder: "Write a reply",
      autoFocus: true,
      transient: true,
      minH: 56,
      maxLines: 6,
      initial: draft.text,
      onChange: ({ text }) => {
        draft.text = text;
      },
      onEscape: cancel,
      onSubmit: ({ text }) => submit(text),
    }),
    ui.feedback("reply-error", draft.error, {
      dismiss: () => {
        draft.error = null;
      },
    }),
    ui.dialogActions([
      button({
        key: "cancel-reply",
        compact: true,
        title: "Cancel",
        quiet: true,
        disabled: draft.posting,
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
  const { path, line } = thread;
  const canResolve = thread.canResolve !== false && input.review.canResolve !== false;
  const busy = !!input.review.busy;
  return col(
    {
      key: "review-" + thread.id,
      w: "full",
      gap: 10,
      pad: 10,
      radius: radius.lg,
      shadow: "ring",
      shrink: false,
    },
    [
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
          px: 4,
          radius: radius.lg,
          hover: "surface-hover",
          onPress: () => {
            if (input.standalone || input.review.readOnly) {
              state.toggled.set(path, true);
              state.fileFilter = "";
              state.fileFilterVersion++;
              selectTab(input, state, "code");
            } else {
              input.open({
                kind: "code",
                path,
                line,
                side: thread.side === "left" ? "old" : "new",
              });
            }
          },
        },
        [
          icon("file", "icon-weak", 14),
          label(path, "reference", { grow: 1, minW: 0, truncate: true, color: "text-weak" }),
          line ? label("L" + line, "reference", { color: "text-interactive" }) : null,
          thread.isOutdated ? label("Outdated", "meta") : null,
          thread.isResolved ? icon("check", "status-success", 15) : null,
        ],
      ),
      ...thread.comments.map((comment) =>
        items.note(comment, input.now, input.contentWidth - 22, input.open),
      ),
      input.review.readOnly
        ? null
        : state.reply === thread.id
          ? replyEditor(input, state, thread)
          : row({ key: "comment-actions-" + index, w: "full", align: "center", gap: 4 }, [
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
    ],
  );
}

function commentCard(input, state, request, comment) {
  const body = comment.body ?? "";
  const long =
    body.length > LONG_COMMENT.characters || body.split("\n").length > LONG_COMMENT.lines;
  const open = state.expanded.has(comment.id);
  const card = items.note(comment, input.now, input.contentWidth, input.open);
  const canAttach = Array.isArray(input.comments) && body.trim();
  return col({ key: "comment-" + comment.id, w: "full", gap: 4, shrink: false }, [
    long && !open ? col({ w: "full", maxH: LONG_COMMENT.height, clip: true }, [card]) : card,
    long || canAttach
      ? row({ w: "full", align: "center", gap: 4 }, [
          long
            ? button({
                key: "comment-more-" + comment.id,
                title: open ? "Show less" : "Show full comment",
                compact: true,
                quiet: true,
                onPress: () => {
                  if (open) state.expanded.delete(comment.id);
                  else state.expanded.add(comment.id);
                },
              })
            : null,
          box({ grow: 1 }),
          canAttach
            ? attach(input, "comment-attach-" + comment.id, {
                title: authorOf(comment.author) + " on #" + request.number,
                symbol: "comment",
                url: comment.url ?? request.url + "#" + comment.id,
                text: body,
              })
            : null,
        ])
      : null,
  ]);
}

function conversation(request) {
  const entries = [];
  for (const comment of request.comments ?? [])
    entries.push({ kind: "comments", at: comment.createdAt, comment });
  for (const review of request.reviews ?? []) {
    if (!review.body?.trim() && (!review.reviewState || review.reviewState === "COMMENTED"))
      continue;
    entries.push({ kind: "reviews", at: review.createdAt, comment: review });
  }
  request.reviewThreads.forEach((thread, index) =>
    entries.push({ kind: "threads", at: thread.comments[0]?.createdAt, thread, index }),
  );
  return entries;
}

function filterMenu(state, filters) {
  if (!state.filterMenu) return null;
  const dismiss = () => {
    state.filterMenu = false;
  };
  return ui.anchored(
    {
      anchor: "pr-filter",
      side: "bottom",
      align: "end",
      gap: 4,
      focusReturn: "pr-filter",
      onDismiss: dismiss,
    },
    [
      ui.menu(
        { key: "pr-filter-menu", label: "Filter comments", width: 220 },
        filters.map((filter) =>
          ui.menuItem({
            key: "pr-filter-" + filter.key,
            title: filter.title,
            marked: state.filter === filter.key,
            onPress: () => {
              state.filter = filter.key;
              dismiss();
            },
          }),
        ),
      ),
    ],
  );
}

function commentsSection(input, state, request) {
  const all = conversation(request);
  const filters = FILTERS.filter(
    (filter) =>
      filter.key === "all" ||
      (filter.key === "unresolved"
        ? request.reviewThreads.some((thread) => !thread.isResolved)
        : all.some((entry) => entry.kind === filter.key)),
  );
  if (!filters.some((filter) => filter.key === state.filter)) state.filter = "all";
  const shown = all
    .filter((entry) =>
      state.filter === "all"
        ? true
        : state.filter === "unresolved"
          ? entry.kind === "threads" && !entry.thread.isResolved
          : entry.kind === state.filter,
    )
    .toSorted((a, b) => {
      const order = Date.parse(a.at ?? 0) - Date.parse(b.at ?? 0);
      return state.sort === "newest" ? -order : order;
    });
  const title = "Comments (" + all.length + ")";
  const tools = all.length
    ? [
        filters.length > 1
          ? button({
              key: "pr-filter",
              title:
                state.filter === "all"
                  ? "Filter"
                  : filters.find((f) => f.key === state.filter).title,
              symbol: "filter",
              showTitle: true,
              compact: true,
              quiet: true,
              selected: state.filter !== "all",
              onPress: () => {
                state.filterMenu = true;
              },
            })
          : null,
        all.length > 1
          ? button({
              key: "pr-sort",
              title: state.sort === "newest" ? "Newest first" : "Oldest first",
              symbol: "sort",
              showTitle: true,
              compact: true,
              quiet: true,
              onPress: () => {
                state.sort = state.sort === "newest" ? "oldest" : "newest";
              },
            })
          : null,
      ]
    : [];
  return col({ key: "request-review", w: "full", gap: 10, shrink: false }, [
    fold(
      "request-comments-toggle",
      title,
      state.commentsOpen,
      () => {
        state.commentsOpen = !state.commentsOpen;
      },
      tools,
    ),
    ...(state.commentsOpen
      ? [
          request.commentsTruncated ? label("Showing the most recent comments", "meta") : null,
          ...shown.map((entry) =>
            entry.kind === "threads"
              ? discussion(input, state, entry.thread, entry.index)
              : commentCard(input, state, request, entry.comment),
          ),
        ]
      : []),
    filterMenu(state, filters),
  ]);
}

function summary(input, state, request) {
  return [
    properties(request),
    description(input, state, request),
    checksSection(input, state, request),
    commentsSection(input, state, request),
  ];
}

const REVIEW_EVENTS = {
  APPROVED: ["passed", "status-success", "approved"],
  CHANGES_REQUESTED: ["attention", "status-danger", "requested changes"],
  DISMISSED: ["close", "text-weaker", "review was dismissed"],
};

function timeline(input, request) {
  const events = [
    {
      at: request.createdAt,
      symbol: "pull-request",
      tone: "status-success",
      text: authorOf(request.author) + " opened this pull request",
    },
  ];
  for (const commit of request.commits ?? []) {
    events.push({
      at: commit.committedDate,
      symbol: "commit",
      tone: "icon-weak",
      text: commit.messageHeadline || "Commit",
      ref: commit.oid?.slice(0, 7),
    });
  }
  for (const review of request.reviews ?? []) {
    const [symbol, tone, verb] = REVIEW_EVENTS[review.reviewState] ?? [
      "comment",
      "icon-weak",
      "reviewed",
    ];
    events.push({ at: review.createdAt, symbol, tone, text: authorOf(review.author) + " " + verb });
  }
  for (const comment of request.comments ?? []) {
    events.push({
      at: comment.createdAt,
      symbol: "comment",
      tone: "icon-weak",
      text: authorOf(comment.author) + " commented",
    });
  }
  for (const thread of request.reviewThreads) {
    const first = thread.comments[0];
    if (!first) continue;
    events.push({
      at: first.createdAt,
      symbol: "code",
      tone: "icon-weak",
      text: authorOf(first.author) + " commented on " + thread.path,
    });
  }
  if (request.mergedAt)
    events.push({
      at: request.mergedAt,
      symbol: "merge",
      tone: "text-interactive",
      text: "Merged into " + request.baseBranch,
    });
  else if (request.closedAt)
    events.push({ at: request.closedAt, symbol: "close", tone: "status-danger", text: "Closed" });
  const sorted = events
    .filter((event) => event.at)
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return [
    col(
      { key: "request-timeline", w: "full", gap: 0, shrink: false },
      sorted.map((event, i) =>
        row({ key: "timeline-" + i, w: "full", h: 32, align: "center", gap: 10, shrink: false }, [
          icon(event.symbol, event.tone, 14),
          label(event.text, "control", { grow: 1, minW: 0, truncate: true, color: "text-weak" }),
          event.ref ? label(event.ref, "reference") : null,
          label(ageOf(event.at, input.now) ?? "", "meta", { shrink: false }),
        ]),
      ),
    ),
  ];
}

function unquoteGitPath(raw) {
  if (!raw || raw[0] !== '"' || raw.at(-1) !== '"') return raw;
  const inner = raw.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== "\\") {
      for (const byte of new TextEncoder().encode(inner[i])) bytes.push(byte);
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += 2;
        continue;
      }
    }
    const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '"': 34, "\\": 92 };
    if (map[next] !== undefined) bytes.push(map[next]);
    else for (const byte of new TextEncoder().encode(next)) bytes.push(byte);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripDiffPrefix(raw, prefix) {
  const path = unquoteGitPath(raw.trim());
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parsePatch(patch) {
  const files = [];
  let file = null;
  let oldLine;
  let newLine;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git ("(?:\\.|[^"])*"|\S+) ("(?:\\.|[^"])*"|\S+)$/.exec(line);
      file = {
        path: match ? stripDiffPrefix(match[2], "b/") : line.slice(11),
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(file);
      oldLine = undefined;
      continue;
    }
    if (!file) continue;
    if (oldLine === undefined && line.startsWith("rename to ")) {
      file.path = unquoteGitPath(line.slice(10));
      continue;
    }
    if (oldLine === undefined && line.startsWith("+++ ")) {
      const raw = line.slice(4).split("\t")[0];
      if (raw === "/dev/null") file.deleted = true;
      else file.path = stripDiffPrefix(raw, "b/");
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      file.lines.push({ header: line });
      continue;
    }
    const mark = line[0];
    if (oldLine === undefined || (mark !== " " && mark !== "-" && mark !== "+")) continue;
    if (mark === "+") file.additions++;
    if (mark === "-") file.deletions++;
    file.lines.push({
      mark,
      text: line.slice(1),
      before: mark === "+" ? null : oldLine++,
      after: mark === "-" ? null : newLine++,
    });
  }
  return files;
}

function lineNumberAndSide(line) {
  if (line.mark === "-") return { line: line.before, side: "old" };
  return { line: line.after, side: "new" };
}

function diffLine(key, line, { canInlineComment, onStartComment } = {}) {
  if (line.header)
    return row(
      { key, w: "full", h: 26, px: 10, align: "center", fill: "surface-1", shrink: false },
      [label(line.header, "reference", { truncate: true })],
    );
  const tone = line.mark === "+" ? "status-success" : line.mark === "-" ? "status-danger" : null;
  const loc = lineNumberAndSide(line);
  return row(
    {
      key,
      w: "full",
      px: 8,
      py: 2,
      gap: 6,
      align: "start",
      shrink: false,
      fill: tone ? tone + "-bg" : undefined,
    },
    [
      canInlineComment && loc.line
        ? iconButton({
            key: key + "-comment",
            symbol: "plus",
            title: "Comment on line " + loc.line,
            size: 18,
            iconSize: 10,
            onPress: () => onStartComment(loc.line, loc.side),
          })
        : null,
      row({ w: 28, justify: "end", shrink: false }, [
        label(String(line.before ?? ""), "reference"),
      ]),
      row({ w: 28, justify: "end", shrink: false }, [label(String(line.after ?? ""), "reference")]),
      label(line.mark, "reference", { w: 10, shrink: false, color: tone ?? "text-weaker" }),
      label(line.text || " ", "reference", {
        grow: 1,
        minW: 0,
        wrap: true,
        selectable: true,
        color: tone ? "text-strong" : "text-weak",
      }),
    ],
  );
}

function queueInlineDraft(state) {
  const { text = "", ...at } = state.inlineDraft ?? {};
  state.inlineDraft = null;
  if (!text.trim()) return;
  state.pendingComments = [
    ...state.pendingComments,
    { ...at, id: "pending-" + ++pendingSerial, body: text.trim() },
  ];
}

function inlineCommentEditor(state) {
  const draft = state.inlineDraft;
  return col(
    {
      key: "pr-inline-comment-editor",
      w: "full",
      pad: 10,
      gap: 8,
      fill: "bg-weak",
      border: "border-base",
      borderWidth: 0.5,
      shrink: false,
    },
    [
      label(
        "Review comment on " +
          draft.path +
          " L" +
          draft.line +
          (draft.side === "old" ? " (base)" : ""),
        "meta",
        { color: "text-weak" },
      ),
      ui.textarea({
        id: "pr-inline-comment-input",
        name: "Inline review comment",
        placeholder: "Write a review comment",
        autoFocus: true,
        transient: true,
        minH: 56,
        maxLines: 8,
        initial: draft.text,
        onChange: ({ text }) => {
          draft.text = text;
        },
        onEscape: () => {
          state.inlineDraft = null;
        },
        onSubmit: () => queueInlineDraft(state),
      }),
      row({ w: "full", gap: 6, justify: "end", align: "center", shrink: false }, [
        button({
          key: "pr-inline-comment-cancel",
          title: "Cancel",
          compact: true,
          quiet: true,
          onPress: () => {
            state.inlineDraft = null;
          },
        }),
        button({
          key: "pr-inline-comment-add",
          title: "Add to review",
          compact: true,
          primary: true,
          disabled: !draft.text.trim(),
          onPress: () => queueInlineDraft(state),
        }),
      ]),
    ],
  );
}

function cardRow({ top, bottom, children }, gap) {
  const past = -Math.max(1, radius.lg);
  return box({ w: "full", pb: bottom ? gap : 0, shrink: false }, [
    col({ w: "full", clip: true, fill: "bg-base", shrink: false }, [
      ...children(),
      box({
        pin: {
          left: 0,
          right: 0,
          top: top ? 0 : past,
          bottom: bottom ? 0 : past,
        },
        radius: radius.lg,
        border: "border-base",
        borderWidth: 0.5,
      }),
    ]),
  ]);
}

function code(input, state, request) {
  const entry = input.review.diff;
  if (!entry?.loaded && !entry?.loading && !entry?.error) input.review.loadDiff?.();
  const local = input.review.primary
    ? button({
        key: "review-diff",
        title: "View diff",
        compact: true,
        onPress: () =>
          input.open({
            kind: "diff",
            branchRange: true,
            ...(input.review.live && request.baseBranch ? { baseRef: request.baseBranch } : {}),
          }),
      })
    : null;
  const localBar = () =>
    local ? [row({ w: "full", align: "center", justify: "end", shrink: false }, [local])] : [];
  if (entry?.error && !entry.loaded)
    return [
      ...localBar(),
      ui.feedback("pr-diff-error", entry.error, {
        action: button({
          key: "pr-diff-retry",
          title: "Try again",
          compact: true,
          onPress: input.review.retryDiff,
        }),
      }),
    ];
  if (!entry?.loaded) return [...localBar(), items.loadingSkeleton("pr-diff-loading", "issue")];
  entry.parsed ??= parsePatch(entry.patch);
  const allFiles = entry.parsed;
  const needle = state.fileFilter.trim().toLowerCase();
  const files = needle
    ? allFiles.filter((file) => file.path.toLowerCase().includes(needle))
    : allFiles;

  const threadsByLoc = new Map();
  for (const thread of request.reviewThreads ?? []) {
    if (!thread.path || !thread.line) continue;
    const side = thread.side === "left" ? "old" : "new";
    const key = thread.path + "\n" + side + "\n" + thread.line;
    const list = threadsByLoc.get(key) ?? [];
    list.push(thread);
    threadsByLoc.set(key, list);
  }
  const pendingByLoc = new Map();
  for (const pending of state.pendingComments) {
    const key = pending.path + "\n" + pending.side + "\n" + pending.line;
    const list = pendingByLoc.get(key) ?? [];
    list.push(pending);
    pendingByLoc.set(key, list);
  }
  const canInlineComment =
    !input.review.readOnly &&
    (input.review.verdicts?.length ?? 0) > 0 &&
    !!input.review.submitReview;

  let budget = OPEN_DIFF_LINES;
  const shown = files.map((file) => {
    const auto = budget > 0;
    budget -= file.lines.length;
    return { file, open: state.toggled.get(file.path) ?? auto };
  });
  const anyExpanded = shown.some(({ open }) => open);

  const attachments = (file, line, id) => {
    const loc = lineNumberAndSide(line);
    const at = file.path + "\n" + loc.side + "\n" + loc.line;
    const draft = state.inlineDraft;
    return [
      ...(threadsByLoc.get(at) ?? []).map((thread) =>
        box({ key: "pr-inline-thread-" + thread.id, w: "full", pad: 8 }, [
          discussion(input, state, thread, id + "-" + thread.id),
        ]),
      ),
      ...(pendingByLoc.get(at) ?? []).map((item) =>
        row(
          {
            key: "pr-pending-inline-" + item.id,
            w: "full",
            px: 10,
            py: 8,
            gap: 8,
            align: "center",
            fill: "surface-1",
            shrink: false,
          },
          [
            ui.chip({ text: "Pending", tone: "subtle" }),
            label(item.body, "control", { grow: 1, minW: 0, wrap: true }),
            iconButton({
              key: "pr-pending-remove-" + item.id,
              symbol: "delete",
              title: "Remove pending comment",
              size: 24,
              iconSize: 12,
              onPress: () => {
                state.pendingComments = state.pendingComments.filter((each) => each !== item);
              },
            }),
          ],
        ),
      ),
      draft?.path === file.path && draft.line === loc.line && draft.side === loc.side
        ? inlineCommentEditor(state)
        : null,
    ];
  };

  const fileHeader = ({ file, open }, index) => {
    const split = file.path.lastIndexOf("/") + 1;
    return row(
      {
        key: "pr-file-toggle-" + index,
        role: "button",
        label: file.path,
        focusable: true,
        w: "full",
        h: 36,
        px: 10,
        gap: 8,
        align: "center",
        shrink: false,
        hover: "surface-hover",
        onPress: () => state.toggled.set(file.path, !open),
      },
      [
        icon(open ? "down" : "right", "icon-weak", 11),
        label(file.path.slice(split), "control", {
          color: "text-strong",
          weight: 500,
          truncate: true,
          shrink: true,
        }),
        label(split ? file.path.slice(0, split - 1) : "", "meta", {
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        file.additions
          ? label("+" + file.additions, "reference", { color: "status-success" })
          : null,
        file.deletions
          ? label("−" + file.deletions, "reference", { color: "status-danger" })
          : null,
      ],
    );
  };

  const rows = [];
  shown.forEach((shownFile, index) => {
    const { file, open } = shownFile;
    const add = (key, children) => rows.push({ key: file.path + "\n" + key, children });
    const first = rows.length;
    add("header", () => [fileHeader(shownFile, index), open ? divider() : null]);
    if (open) {
      const most = state.fullFiles.has(file.path) ? file.lines.length : MAX_INLINE_FILE_LINES;
      if (!file.lines.length) add("none", () => [label("No text changes", "control", { pad: 12 })]);
      file.lines.slice(0, most).forEach((line, i) =>
        add(i, () => {
          const id = index + "-" + i;
          return [
            diffLine("pr-line-" + id, line, {
              canInlineComment,
              onStartComment: (number, side) => {
                queueInlineDraft(state);
                state.inlineDraft = {
                  path: file.path,
                  line: number,
                  side,
                  headSha: request.headSha,
                  text: "",
                };
              },
            }),
            ...(line.header ? [] : attachments(file, line, id)),
          ];
        }),
      );
      if (file.lines.length > most)
        add("more", () => [
          row({ key: "pr-file-more-" + index, w: "full", pad: 8, justify: "center" }, [
            button({
              key: "pr-file-show-all-" + index,
              title: "Show remaining " + (file.lines.length - most) + " lines",
              compact: true,
              quiet: true,
              onPress: () => state.fullFiles.add(file.path),
            }),
          ]),
        ]);
    }
    rows[first].top = true;
    rows.at(-1).bottom = true;
  });

  return [
    row({ key: "pr-code-header", w: "full", align: "center", gap: 8, shrink: false }, [
      label(
        files.length +
          (needle ? " of " + allFiles.length : "") +
          (files.length === 1 ? " file" : " files"),
        "section",
        { shrink: false },
      ),
      allFiles.length > 1
        ? box({ grow: 1, minW: 120 }, [
            ui.input({
              id: "pr-code-filter",
              name: "Filter files",
              placeholder: "Filter files",
              value: state.fileFilter,
              valueVersion: state.fileFilterVersion,
              transient: true,
              onChange: ({ text }) => {
                state.fileFilter = text;
              },
            }),
          ])
        : box({ grow: 1 }),
      allFiles.length > 1
        ? button({
            key: "pr-code-toggle-all",
            title: anyExpanded ? "Collapse all" : "Expand all",
            compact: true,
            quiet: true,
            onPress: () => {
              const target = !anyExpanded;
              for (const file of files) state.toggled.set(file.path, target);
            },
          })
        : null,
      local,
    ]),
    files.length
      ? null
      : ui.emptyState({
          symbol: needle ? "find" : "diff",
          title: needle ? "No matching files" : "No changes",
        }),
    entry.error
      ? ui.feedback("pr-diff-error", entry.error, {
          action: button({
            key: "pr-diff-retry",
            title: "Try again",
            compact: true,
            onPress: input.review.retryDiff,
          }),
        })
      : null,
    entry.truncated
      ? row({ key: "pr-diff-truncated", w: "full", align: "center", gap: 8, shrink: false }, [
          label("This diff was truncated.", "control", { grow: 1, color: "status-warning" }),
          entry.nextCursor
            ? button({
                key: "pr-diff-more",
                title: "Load more",
                compact: true,
                disabled: !!entry.loading,
                onPress: input.review.loadMoreDiff,
              })
            : null,
        ])
      : null,
    files.length
      ? ui.virtualRows(
          { instantHeight: true },
          {
            key: "pr-code-" + state.key,
            scrollY: false,
            shrink: false,
            count: rows.length,
            estimatedRowHeight: 22,
            version: [++codeRender],
            rowKey: (i) => rows[i].key,
            renderRow: (i) => cardRow(rows[i], i === rows.length - 1 ? 64 : 18),
          },
        )
      : null,
  ];
}

const PREVIEW_HOST =
  /(^|\.)(vercel\.app|netlify\.app|pages\.dev|workers\.dev|fly\.dev|onrender\.com|surge\.sh|chromatic\.com|railway\.app|herokuapp\.com|amplifyapp\.com|web\.app|firebaseapp\.com)$/;
const ARTIFACT_TEXT = /preview|deploy|visit|inspect|storybook|artifact|download|build/i;
const ARTIFACT_CHECK = /deploy|preview|vercel|netlify|pages|storybook|chromatic|artifact/i;

function isBot(actor) {
  if (!actor || typeof actor === "string") return false;
  return !!actor.isBot || /\[bot\]$|-bot$|^github-actions$/.test(actor.login ?? "");
}

function artifactsOf(request) {
  const found = new Map();
  const add = (url, title, detail, symbol) => {
    if (!found.has(url)) found.set(url, { url, title, detail, symbol });
  };
  for (const check of request.checks ?? []) {
    if (check.url && ARTIFACT_CHECK.test(check.name + " " + (check.description ?? "")))
      add(check.url, check.name, check.description, "globe");
  }
  for (const comment of [...(request.comments ?? []), ...(request.reviews ?? [])]) {
    if (!isBot(comment.author)) continue;
    const body = comment.body ?? "";
    const author = authorOf(comment.author);
    for (const match of body.matchAll(/(!?)\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g)) {
      if (match[1]) continue;
      const host = hostOf(match[3]);
      if (ARTIFACT_TEXT.test(match[2]) || PREVIEW_HOST.test(host ?? ""))
        add(match[3], match[2].replace(/[*_`]/g, "").trim() || host, author, "globe");
    }
    for (const match of body.matchAll(/https?:\/\/[^\s)<>"'\]]+/g)) {
      const host = hostOf(match[0]);
      if (PREVIEW_HOST.test(host ?? "")) add(match[0], host, author, "globe");
    }
  }
  return Array.from(found.values());
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return (bytes || 0) + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function artifacts(input, request) {
  const ci = input.review.artifacts;
  if (!ci && input.review.loadArtifacts) input.review.loadArtifacts();
  const ciItems = ci?.items ?? [];
  const downloads = input.review.downloadedArtifacts;
  const found = artifactsOf(request);
  const sections = [];

  if (ci?.loading) {
    sections.push(
      col({ key: "request-ci-artifacts-loading", w: "full", gap: 8, shrink: false }, [
        label("CI artifacts", "section"),
        items.loadingSkeleton("pr-artifacts-loading", "issue"),
      ]),
    );
  } else if (ci?.error) {
    sections.push(
      ui.feedback("pr-artifacts-error", ci.error, {
        action: input.review.loadArtifacts
          ? button({
              key: "pr-artifacts-retry",
              title: "Retry",
              compact: true,
              onPress: () => input.review.loadArtifacts(true),
            })
          : null,
      }),
    );
  } else if (ciItems.length) {
    sections.push(
      col({ key: "request-ci-artifacts", w: "full", gap: 6, shrink: false }, [
        row({ w: "full", align: "center", gap: 8 }, [
          label("CI artifacts", "section", { grow: 1 }),
          input.review.loadArtifacts
            ? iconButton({
                key: "pr-artifacts-refresh",
                symbol: "reload",
                title: "Refresh CI artifacts",
                size: 24,
                iconSize: 12,
                onPress: () => input.review.loadArtifacts(true),
              })
            : null,
        ]),
        ...ciItems.map((artifact) => {
          const dl = downloads?.get(artifact.id);
          return col(
            {
              key: "pr-ci-artifact-" + artifact.id,
              w: "full",
              px: 10,
              py: 8,
              gap: 6,
              radius: radius.lg,
              fill: "bg-weak",
              border: "border-base",
              borderWidth: 0.5,
              shrink: false,
            },
            [
              row({ w: "full", gap: 8, align: "center" }, [
                icon("file", "icon-weak", 15),
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label(artifact.name, "control", { color: "text-strong", truncate: true }),
                  label(
                    [artifact.workflowName, formatBytes(artifact.sizeBytes)]
                      .filter(Boolean)
                      .join(" · "),
                    "meta",
                    { truncate: true },
                  ),
                ]),
                artifact.expired
                  ? chip("artifact-expired-" + artifact.id, "Expired")
                  : input.review.downloadArtifact
                    ? button({
                        key: "pr-ci-artifact-download-" + artifact.id,
                        title: dl?.path ? "Re-download" : "Download",
                        compact: true,
                        disabled: !!dl?.loading,
                        onPress: () => input.review.downloadArtifact(artifact),
                      })
                    : null,
                artifact.url
                  ? external(
                      input,
                      "pr-ci-artifact-open-" + artifact.id,
                      artifact.url,
                      "Open workflow run",
                      [icon("open-file", "icon-weak", 12)],
                    )
                  : null,
              ]),
              dl?.error
                ? label(dl.error, "meta", { color: "status-danger", wrap: true })
                : dl?.path
                  ? row({ w: "full", gap: 6, align: "center" }, [
                      label("Saved to " + dl.path, "meta", {
                        grow: 1,
                        minW: 0,
                        truncate: true,
                        color: "status-success",
                      }),
                      ui.copyText({ text: dl.path }, [
                        button({
                          key: "pr-ci-artifact-copy-" + artifact.id,
                          title: "Copy path",
                          compact: true,
                          quiet: true,
                          onPress: () => {},
                        }),
                      ]),
                    ])
                  : null,
            ],
          );
        }),
      ]),
    );
  }

  if (found.length) {
    sections.push(
      col({ key: "request-artifacts", w: "full", gap: 4, shrink: false }, [
        ciItems.length ? label("Previews & deployments", "section") : null,
        ...found.map((artifact, i) =>
          external(
            input,
            "pr-artifact-" + i,
            artifact.url,
            "Open " + artifact.title,
            [
              icon(artifact.symbol, "icon-weak", 15),
              col({ grow: 1, minW: 0, gap: 2 }, [
                label(artifact.title, "control", { color: "text-strong", truncate: true }),
                label(
                  artifact.detail
                    ? artifact.detail + " · " + hostOf(artifact.url)
                    : hostOf(artifact.url),
                  "meta",
                  {
                    truncate: true,
                  },
                ),
              ]),
              icon("open-file", "icon-weak", 13),
            ],
            { w: "full", h: 48, px: 8, gap: 10, radius: radius.lg },
          ),
        ),
      ]),
    );
  }

  if (!sections.length) {
    return [
      ui.emptyState({
        key: "request-artifacts-empty",
        symbol: "globe",
        title: "No CI artifacts, deployments or previews",
        action:
          ci?.supported && input.review.loadArtifacts
            ? button({
                key: "pr-artifacts-refresh",
                title: "Refresh",
                symbol: "reload",
                showTitle: true,
                compact: true,
                onPress: () => input.review.loadArtifacts(true),
              })
            : null,
      }),
    ];
  }
  return sections;
}

function composerModes(input) {
  const modes = [];
  if (input.review.comment && input.review.canComment) modes.push("comment");
  if ((input.review.verdicts?.length ?? 0) > 0 && input.review.submitReview) modes.push("review");
  return modes;
}

function composer(input, state, request, modes) {
  if (!state.composer.open) return null;
  const mode = modes.includes(state.composer.mode) ? state.composer.mode : modes[0];
  state.composer.mode = mode;
  const reviewing = mode === "review";
  const draft = reviewing ? state.review : state.comment;
  const verdicts = input.review.verdicts ?? [];
  if (reviewing && !verdicts.includes(draft.verdict)) draft.verdict = verdicts[0];
  const verdict = draft.verdict;
  const owner = input.threadId ?? "page";
  const field = reviewing
    ? "pr-review-body-" + owner + "-" + request.url
    : "pr-comment-body-" + owner + "-" + request.url;
  const busy = draft.posting;
  const pendingComments = reviewing ? state.pendingComments : [];
  const needsSha = reviewing && verdict === "approve" && !request.headSha;
  const needsBody = !reviewing || (verdict !== "approve" && pendingComments.length === 0);
  const close = () => {
    state.composer.open = false;
  };
  const done = () => {
    if (reviewing) state.pendingComments = [];
    if ((!input.review.live || !draft.text) && state.composer.mode === mode) close();
  };
  function submit(text) {
    if (busy || needsSha) return;
    if (text !== undefined) draft.text = text;
    const body = draft.text ?? "";
    if (needsBody && !body.trim()) return;
    if (reviewing)
      input.review.submitReview({ verdict, body, comments: pendingComments }, done, draft);
    else input.review.comment(body.trim(), done, draft);
  }
  const width = Math.max(260, Math.min(560, input.width - 2 * input.pad));
  return ui.popover(
    {
      key: "pr-composer",
      anchor: "pr-compose",
      side: "top",
      align: "end",
      width,
      label: reviewing ? "Review" : "Comment",
      focusReturn: "pr-compose",
      onDismiss: close,
    },
    [
      row({ w: "full", align: "center", gap: 8 }, [
        modes.length > 1
          ? ui.segments(
              [
                { key: "pr-comment-open", title: "Comment" },
                { key: "pr-review-open", title: "Review" },
              ],
              reviewing ? "pr-review-open" : "pr-comment-open",
              (next) => {
                state.composer.mode = next === "pr-review-open" ? "review" : "comment";
              },
            )
          : label(reviewing ? "Review" : "Comment", "card"),
        box({ grow: 1 }),
        iconButton({
          key: "pr-composer-close",
          title: "Close",
          symbol: "close",
          onPress: close,
        }),
      ]),
      reviewing && verdicts.length > 1
        ? col({ key: "pr-review-form", w: "full" }, [
            ui.segments(
              verdicts.map((id) => ({ key: id, title: VERDICT_LABELS[id] ?? id })),
              verdict,
              (next) => {
                draft.verdict = next;
              },
              "pr-verdict",
            ),
          ])
        : reviewing
          ? box({ key: "pr-review-form" })
          : null,
      reviewing && pendingComments.length
        ? col(
            {
              key: "pr-review-pending-list",
              w: "full",
              gap: 4,
              maxH: 120,
              scrollY: true,
              shrink: false,
            },
            [
              label(
                pendingComments.length +
                  (pendingComments.length === 1 ? " inline comment" : " inline comments"),
                "meta",
              ),
              ...pendingComments.map((item) =>
                row(
                  {
                    key: "pr-review-pending-" + item.id,
                    w: "full",
                    px: 8,
                    py: 4,
                    gap: 6,
                    align: "center",
                    radius: radius.md,
                    fill: "surface-1",
                  },
                  [
                    label(item.path + ":" + item.line, "reference", {
                      color: "text-weak",
                      shrink: false,
                    }),
                    label(item.body, "meta", { grow: 1, minW: 0, truncate: true }),
                    iconButton({
                      key: "pr-review-pending-remove-" + item.id,
                      symbol: "close",
                      title: "Remove inline comment",
                      size: 20,
                      iconSize: 10,
                      onPress: () => {
                        state.pendingComments = state.pendingComments.filter(
                          (pending) => pending.id !== item.id,
                        );
                      },
                    }),
                  ],
                ),
              ),
            ],
          )
        : null,
      ui.textarea({
        id: field,
        placeholder: reviewing
          ? verdict === "approve"
            ? "Add an optional approval note"
            : verdict === "request-changes"
              ? "Describe the changes needed"
              : "Summarize your review"
          : "Leave a comment",
        autoFocus: true,
        transient: true,
        minH: 64,
        maxLines: 8,
        initial: draft.text,
        onChange: ({ text }) => {
          draft.text = text;
        },
        onEscape: close,
        onSubmit: ({ text }) => submit(text),
      }),
      ui.feedback("pr-composer-error", draft.error, {
        dismiss: () => {
          draft.error = null;
        },
      }),
      ui.dialogActions([
        reviewing
          ? button({
              key: "pr-review-submit",
              compact: true,
              primary: true,
              title:
                verdicts.length > 1
                  ? (VERDICT_LABELS[verdict] ?? "Submit review")
                  : "Submit review",
              disabled: busy || needsSha || (needsBody && !draft.text?.trim()),
              onPress: () => submit(),
            })
          : button({
              key: "pr-comment-submit",
              compact: true,
              primary: true,
              title: "Comment",
              symbol: "send",
              showTitle: true,
              disabled: busy || !draft.text?.trim(),
              onPress: () => submit(),
            }),
      ]),
    ],
  );
}

function composeButton(state, modes) {
  if (!modes.length) return null;
  const count = state.pendingComments.length;
  return box({ pin: { right: 16, bottom: 16 } }, [
    count
      ? button({
          key: "pr-compose",
          title: "Review (" + count + ")",
          symbol: "comment",
          primary: true,
          onPress: () => {
            state.composer.mode = "review";
            state.composer.open = !state.composer.open;
          },
        })
      : iconButton({
          key: "pr-compose",
          title: modes.includes("comment") ? "Comment or review" : "Review",
          symbol: "comment",
          size: 32,
          fill: "surface-floating",
          border: "border-base",
          borderWidth: 0.5,
          corner: 16,
          pressed: state.composer.open,
          onPress: () => {
            state.composer.open = !state.composer.open;
          },
        }),
  ]);
}

function formField(id, title, props) {
  const multiline = props.maxLines && props.maxLines > 1;
  return col({ w: "full", gap: 6, shrink: false }, [
    label(title, "section"),
    multiline
      ? ui.textarea({
          id,
          name: title,
          transient: true,
          keepText: true,
          minH: 88,
          ...props,
        })
      : ui.input({
          id,
          name: title,
          transient: true,
          keepText: true,
          ...props,
        }),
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
        compact: true,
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
  const caps = request.mergeCapabilities;
  const methods = caps
    ? ["merge", "squash", "rebase", "fast-forward"].filter((method) => caps[method])
    : [];
  const chosenMethod = methods.includes(state.mergeMethod)
    ? state.mergeMethod
    : (request.mergeMethod ?? null);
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
        confirm && methods.length > 1
          ? ui.select({
              key: "merge-method",
              title: "Merge method",
              compact: true,
              side: "top",
              value: chosenMethod,
              open: state.mergeMethodOpen,
              disabled: !!busy,
              options: methods.map((method) => ({
                value: method,
                label: MERGE_METHOD_LABELS[method] ?? method,
              })),
              onOpen: () => {
                state.mergeMethodOpen = true;
              },
              onDismiss: () => {
                state.mergeMethodOpen = false;
              },
              onSelect: (next) => {
                state.mergeMethod = next;
                input.review.preferMergeMethod?.(next);
                state.mergeMethodOpen = false;
              },
            })
          : null,
        confirm
          ? button({
              compact: true,
              key: "merge-cancel",
              title: "Cancel",
              quiet: true,
              disabled: !!busy,
              onPress: () => {
                state.confirm = false;
                state.mergeMethodOpen = false;
              },
            })
          : null,
        button({
          compact: true,
          key: confirm ? "merge-confirm" : "merge",
          title: confirm ? "Confirm merge" : "Merge",
          primary: !blocked,
          disabled: !!blocked || !!busy,
          onPress: () => {
            if (confirm) input.review.merge(chosenMethod ?? undefined);
            state.confirm = !confirm;
            state.mergeMethodOpen = false;
          },
        }),
      ]),
    ],
  );
}

function checkoutDialog(input, state, request) {
  if (!state.confirmCheckout || !input.review.checkout) return null;
  const folder = /([^/]+)\/*$/.exec(input.cwd ?? "")?.[1];
  return ui.confirmDialog({
    key: "pr-checkout",
    title: "Check out #" + request.number + "?",
    message: "Switches " + (folder ? folder : "this checkout") + " to " + request.headBranch + ".",
    confirmTitle: "Check out",
    confirmSymbol: "branch",
    danger: false,
    disabled: !!input.review.busy,
    focusReturn: "pr-actions",
    onCancel: () => {
      state.confirmCheckout = false;
    },
    onConfirm: () => {
      state.confirmCheckout = false;
      input.review.checkout();
    },
  });
}

function placeholder(input) {
  const { tab, review, now } = input;
  const link = tab.link ?? {};
  const number = link.number ?? /\/(\d+)\/?$/.exec(tab.url)?.[1];
  const previewState =
    link.state === "merged"
      ? "merged"
      : link.state === "closed"
        ? "closed"
        : link.state === "draft" || link.state === "open"
          ? "open"
          : null;
  const previewStatus = previewState
    ? statusOf({ state: previewState, isDraft: link.state === "draft" })
    : null;
  return col(
    {
      key: review.loading ? "request-loading" : "request-unavailable",
      w: "full",
      grow: 1,
      minH: 0,
    },
    [
      crumbs(input, {
        url: review.mismatch ?? tab.url,
        number: review.mismatch ? (/\/(\d+)\/?$/.exec(review.mismatch)?.[1] ?? number) : number,
        repository: link.repository ?? repositoryOf(tab.url),
        status: previewStatus,
        trigger: null,
        checkout: null,
      }),
      col({ w: "full", px: input.pad, pb: 18, gap: 10, shrink: false }, [
        link.title ? label(link.title, "title", { wrap: true, selectable: true }) : null,
        link.author || link.updatedAt
          ? row({ w: "full", gap: 6, align: "center", minW: 0 }, [
              link.author ? ui.avatar(link.author, "violet", 16) : null,
              link.author
                ? label(link.author, "control", { color: "text-strong", shrink: false })
                : null,
              link.updatedAt
                ? label("updated " + items.age(link.updatedAt, now), "meta", { truncate: true })
                : null,
            ])
          : null,
        review.error
          ? ui.feedback("pr-error", review.error, {
              action:
                review.retry && !review.mismatch
                  ? button({
                      key: "pr-error-retry",
                      title: "Try again",
                      compact: true,
                      onPress: review.retry,
                    })
                  : null,
            })
          : review.loading
            ? items.loadingSkeleton("pr-loading", "pull-request")
            : null,
      ]),
    ],
  );
}

function view(input) {
  const { request, issues = [], detached, loading, error, create } = input.review;
  if (create?.open) return createForm(input);
  const width = input.width ?? 520;
  const pad = width < 400 ? 14 : 18;
  input = { ...input, width, pad, contentWidth: width - 2 * pad };
  if (!request && input.tab?.url) return placeholder(input);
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
              compact: true,
              onPress: input.review.relink,
            })
          : create
            ? button({
                key: "pr-create-open",
                title: "Create pull request",
                compact: true,
                primary: true,
                onPress: create.start,
              })
            : issues.length && input.threadId
              ? button({
                  key: "request-linked",
                  title: "View linked items",
                  compact: true,
                  onPress: () => input.open("linked"),
                })
              : null,
      ]),
    );
  const state = stateOf(input, request.url);
  const wide = width >= 640;
  state.wide = wide;
  if (!tabsOf(input).some((tab) => tab.key === state.tab)) state.tab = "summary";
  const { trigger, overlay } = reviewActions(input, state);
  const active = request.state === "open" && !input.review.readOnly;
  const modes = composerModes(input);
  if (!modes.length) state.composer.open = false;
  const body =
    state.tab === "timeline"
      ? timeline(input, request)
      : state.tab === "code"
        ? code(input, state, request)
        : state.tab === "artifacts"
          ? artifacts(input, request)
          : summary(input, state, request);
  const ownsScroll = state.tab === "code" && !!input.review.diff?.loaded;
  return col({ key: "request-view", w: "full", grow: 1, minH: 0 }, [
    header(input, state, request, trigger, wide),
    divider(),
    tabBar(input, state, request),
    divider(),
    col({ key: "request-body", w: "full", grow: 1, minH: 0 }, [
      col(
        {
          key: "request-" + state.key + "-" + state.tab,
          w: "full",
          grow: 1,
          minH: 0,
          px: pad,
          pt: 14,
          ...(ownsScroll ? { gap: 14 } : { scrollY: true, pb: modes.length ? 64 : 18, gap: 18 }),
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
          ...body,
        ],
      ),
      composeButton(state, modes),
    ]),
    active ? divider() : null,
    active
      ? request.isDraft && input.review.setReady
        ? readyFooter(input)
        : merge(input, state)
      : null,
    composer(input, state, request, modes),
    checkoutDialog(input, state, request),
    overlay,
  ]);
}

module.exports = view;
