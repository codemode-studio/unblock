const ui = require("./view");
const {
  anchored,
  avatar,
  box,
  button,
  col,
  icon,
  iconButton,
  label,
  menu,
  menuItem,
  radius,
  row,
  select,
  submitField,
  textarea,
  textField,
  toolbarActions,
  tooltip,
  feedback,
} = ui;
const {
  markdown,
  age,
  folderFor,
  loadingSkeleton,
  sameRepository,
  itemTab,
  note,
} = require("./review-items");
const reviewActions = require("./review-actions");
const buildIssue = require("./build-issue");
const rpc = require("./rpc");

const unknownPost = "Couldn’t confirm the post. Check the issue before posting again.";
const drafts = new Map();
const posts = new Map();
const details = new Map();

function detailFor(folder, url) {
  return details.get(folder + "\n" + url);
}

function remember(folder, value) {
  const key = folder + "\n" + value.url;
  details.delete(key);
  details.set(key, value);
  if (details.size > 64) details.delete(details.keys().next().value);
}
const fixtureSeen = new Map();
const fixtureStates = new Map();

const sameUrl = (a, b) =>
  !!a && !!b && a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

const draftKey = (threadId, url) => (threadId ?? "") + "\n" + url;

function draftFor(threadId, url) {
  const key = draftKey(threadId, url);
  let draft = drafts.get(key);
  if (!draft) {
    draft = { text: "", version: 0, posting: false, error: null };
    drafts.set(key, draft);
  }
  return draft;
}

function receiveComment(frame, active) {
  const post = posts.get(frame.id);
  if (!post) return false;
  posts.delete(frame.id);
  const { threadId, url, draft, text } = post;
  draft.posting = false;
  if (frame.error) {
    draft.error = rpc.reason(frame.error, unknownPost);
    return true;
  }
  if (draft.text === text) {
    draft.text = "";
    draft.version++;
  }
  if (active && active.threadId === threadId && sameUrl(active.url, url)) active.posted();
  return true;
}

function offline() {
  for (const { draft } of posts.values()) {
    draft.posting = false;
    draft.error = unknownPost;
  }
  posts.clear();
}

function pullOf(url) {
  const found =
    /^https?:\/\/([^/]+)\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i.exec(
      url ?? "",
    );
  return found ? { host: found[1], repository: found[2], number: Number(found[3]) } : null;
}

function nameOf(person) {
  return typeof person === "string" ? person : person?.name || person?.login || null;
}

function issueColor(state) {
  if (state?.category !== "closed") return "status-success";
  return state.closeReason && state.closeReason !== "completed"
    ? "text-weaker"
    : "text-interactive";
}

function issueSymbol(state) {
  return state?.category === "closed" ? "issue-closed" : "issue";
}

function pullColor(state, isDraft) {
  if (state === "merged") return "text-interactive";
  if (state === "closed") return "status-danger";
  return isDraft ? "text-weak" : "status-success";
}

const trackerIcons = new Set(["github", "gitlab", "linear", "jira"]);
const trackerIcon = (tracker) => (trackerIcons.has(tracker) ? tracker : "link");
const trackerOf = (host) =>
  /gitlab/i.test(host ?? "") ? "gitlab" : /linear\.app/i.test(host ?? "") ? "linear" : "github";

function ago(iso, now) {
  const text = age(iso, now);
  return text === "Now" ? "just now" : text;
}

function section(key, title, open, toggle) {
  return row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      onPress: toggle,
      h: 24,
      gap: 4,
      align: "center",
      shrink: false,
      radius: radius.md,
      hover: "surface-hover",
      px: 4,
      ml: -4,
    },
    [
      label(title, "section"),
      box({ w: 12, h: 12, center: true, rotate: open ? 0 : -90 }, [icon("down", "icon-weak", 10)]),
    ],
  );
}

function property(name, value, action = null) {
  return row({ w: "full", minH: 24, gap: 12, align: "center", shrink: false }, [
    icon(name === "Labels" ? "hash" : "account", "icon-weak", 13),
    label(name, "control", { w: 76, shrink: false }),
    row({ grow: 1, minW: 0, gap: 6, align: "center", wrap: true }, value),
    action,
  ]);
}

function chip(text) {
  return ui.chip({ text, tone: "subtle" });
}

function eventText(event) {
  const detail = event.detail ?? "";
  switch (event.kind) {
    case "closed":
      return "closed this";
    case "reopened":
      return "reopened this";
    case "labeled":
      return "added the " + detail + " label";
    case "unlabeled":
      return "removed the " + detail + " label";
    case "assigned":
      return "assigned " + detail;
    case "unassigned":
      return "unassigned " + detail;
    case "renamed":
      return "changed the title to " + detail;
    case "referenced":
      return event.reference
        ? "referenced this from " + event.reference.repository + "#" + event.reference.number
        : "referenced this";
    case "state-changed":
      return "moved this to " + detail;
    default:
      return detail;
  }
}

function eventRow(event, now, open) {
  const actor = nameOf(event.actor) ?? "Someone";
  const summary = actor + " " + eventText(event);
  const reference = event.reference;
  const target = reference
    ? itemTab(reference.kind === "issue" ? "issue" : "pull-request", {
        url: reference.url,
        number: reference.number,
        key: String(reference.number),
        displayKey: "#" + reference.number,
        repository: reference.repository,
      })
    : null;
  return tooltip({ text: summary }, [
    row(
      {
        key: "issue-event-" + event.id,
        w: "full",
        h: 26,
        gap: 6,
        align: "center",
        shrink: false,
        ...(target
          ? {
              role: "button",
              label: summary,
              focusable: true,
              radius: radius.md,
              hover: "surface-hover",
              onPress: () => open(target),
            }
          : {}),
      },
      [
        avatar(actor, "violet", 16),
        label(actor, "control", { color: "text-strong", weight: 500, shrink: false }),
        label(eventText(event), "meta", { minW: 0, truncate: true }),
        label(ago(event.createdAt, now), "meta", { shrink: false }),
      ],
    ),
  ]);
}

function relatedRow(issue, pull, index, open) {
  const where = pullOf(pull.url);
  const number = pull.number ?? where?.number;
  const repository = pull.repository ?? where?.repository;
  const local = !repository || repository.toLowerCase() === (issue.scope ?? "").toLowerCase();
  const reference = local ? "#" + number : repository + "#" + number;
  return row(
    {
      key: "issue-pr-" + (number ?? index) + (local ? "" : "-" + repository),
      role: "button",
      label: pull.title,
      focusable: true,
      w: "full",
      h: 32,
      px: 8,
      gap: 8,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      onPress: () =>
        open(
          itemTab("pull-request", {
            url: pull.url,
            number,
            title: pull.title,
            state: pull.state,
            repository,
            host: where?.host,
          }),
        ),
    },
    [
      ui.tooltip(
        {
          text: pull.isDraft
            ? "Draft pull request"
            : pull.state === "merged"
              ? "Merged pull request"
              : pull.state === "closed"
                ? "Closed pull request"
                : "Open pull request",
        },
        [
          icon(
            pull.state === "merged" ? "merge" : "pull-request",
            pullColor(pull.state, pull.isDraft),
            14,
          ),
        ],
      ),
      label(pull.title, "control", { color: "text-strong", grow: 1, minW: 0, truncate: true }),
      pull.closesIssue ? label("Closes this issue", "meta", { shrink: false }) : null,
      label(reference, "reference", { shrink: false }),
    ],
  );
}

function stateControl(model, narrow) {
  const { issue, ui: view } = model;
  const current = issue.state;
  const color = issueColor(current);
  if (!current) return null;
  if (!model.setState || (issue.states?.length ?? 0) < 2) {
    if (narrow) {
      return ui.tooltip({ text: current.name ?? "" }, [
        row({ key: "issue-state", h: 28, px: 4, align: "center", shrink: false }, [
          icon(issueSymbol(current), color, 14, "info"),
        ]),
      ]);
    }
    return row({ key: "issue-state", h: 28, px: 8, gap: 6, align: "center", shrink: false }, [
      icon(issueSymbol(current), color, 14, "info"),
      label(current?.name ?? "", "control", { color: "text-strong" }),
    ]);
  }
  return select({
    key: "issue-state",
    menuKey: "issue-states",
    title: "State",
    value: current?.name,
    valueText: current?.name ?? "",
    symbol: issueSymbol(current),
    symbolColor: color,
    open: view.states,
    compact: true,
    disabled: !!model.busy,
    width: 220,
    options: issue.states.map((each) => ({
      key: "issue-state-" + each.name.toLowerCase().replace(/\W+/g, "-"),
      value: each.name,
      title: each.name,
      leading: icon(issueSymbol(each), issueColor(each), 14, "info"),
      marked: each.name === current?.name,
    })),
    onOpen: () => {
      view.states = true;
    },
    onDismiss: () => {
      view.states = false;
    },
    onSelect: (next) => {
      if (next !== current?.name) model.setState(next);
    },
  });
}

function composer(model) {
  const { field, draft, submit, name } = model.composer;
  const busy = draft.posting || !submit;
  return col(
    { key: "issue-comment-form", w: "full", shrink: false, px: 12, pt: 8, pb: 12, gap: 6 },
    [
      draft.error
        ? feedback("issue-comment-error", draft.error, {
            dismiss: () => {
              draft.error = null;
            },
          })
        : null,
      col(
        {
          role: "textbox",
          w: "full",
          fill: "surface-1",
          radius: radius.xl,
          shadow: "input",
          pl: 12,
          pr: 8,
          pt: 10,
          pb: 8,
          gap: 4,
        },
        [
          textField({
            id: field,
            name,
            placeholder: "Leave a comment",
            transient: true,
            keepText: true,
            maxLines: 8,
            initial: draft.text,
            value: draft.text,
            valueVersion: draft.version,
            onChange: ({ text }) => {
              draft.text = text;
            },
            onSubmit: submit ? ({ text }) => submit(text) : undefined,
          }),
          row({ w: "full", align: "center" }, [
            box({ grow: 1 }),
            submitField({ field }, [
              button({
                key: "issue-comment-submit",
                title: "Comment",
                symbol: "send",
                compact: true,
                primary: true,
                disabled: busy,
              }),
            ]),
          ]),
        ],
      ),
    ],
  );
}

function render(input, model) {
  const { issue, ui: view } = model;
  const now = input.now ?? new Date().toISOString();
  const width = input.width ?? 520;
  const narrow = width < 420;
  const open = (target) => {
    if (target?.link && issue.projectId) target.link.projectId = issue.projectId;
    const foreign = target?.link && !sameRepository(target.url, issue.url);
    if (
      target?.kind === "pull-request" &&
      foreign &&
      issue.linkedPullRequests?.some((pull) => sameUrl(pull.url, target.url))
    ) {
      target.link.viaIssue = issue.url;
    } else if (foreign && !input.standalone) {
      const linked = input.thread?.issues?.find((entry) => sameUrl(entry.url, target.url));
      if (!linked) return model.open({ kind: "browser", url: target.url });
      target.link.projectId = linked.projectId;
    }
    model.open(target);
  };
  const contentWidth = Math.max(160, width - (narrow ? 28 : 36));
  const actions = model.review
    ? reviewActions({ ...input, review: model.review }, view, model.review.issue)
    : null;
  const author = nameOf(issue.author);
  const seenCommentIds = new Set();
  const comments = [...(model.earlierComments ?? []), ...(issue.comments ?? [])].filter(
    (comment) => {
      if (!comment?.id) return true;
      if (seenCommentIds.has(comment.id)) return false;
      seenCommentIds.add(comment.id);
      return true;
    },
  );
  const activity = model.activity ?? [];
  const timeline = [
    ...activity.map((event) => ({ at: event.createdAt, node: () => eventRow(event, now, open) })),
    ...comments.map((comment) => ({
      at: comment.createdAt,
      node: () => note(comment, now, contentWidth, open),
    })),
  ].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const related = issue.linkedPullRequests ?? [];
  const labels = (issue.labels ?? []).map((each) => (typeof each === "string" ? each : each.name));
  const assignees = (issue.assignees ?? []).map(nameOf).filter(Boolean);
  const count = issue.commentCount ?? comments.length;

  const pad = narrow ? 14 : 18;
  const headerLeft = model.back || !input.standalone ? 8 : pad;
  const headerRight = !input.standalone ? 12 : pad;
  const header = row(
    {
      key: "issue-header",
      w: "full",
      h: 44,
      pl: headerLeft,
      pr: headerRight,
      gap: 4,
      align: "center",
      shrink: false,
    },
    [
      model.back
        ? iconButton({
            key: "issue-back",
            symbol: "left",
            title: model.backTitle,
            onPress: model.back,
          })
        : null,
      row(
        {
          key: "issue-external",
          role: "link",
          label: "Open " + issue.displayKey + " in browser",
          focusable: true,
          onPress: () => open({ kind: "browser", url: issue.url }),
          minW: 0,
          h: 24,
          px: 4,
          gap: 4,
          align: "center",
          radius: radius.md,
          hover: "surface-hover",
        },
        [
          icon(trackerIcon(issue.tracker), "icon-weak", 13),
          issue.scope && !narrow ? label(issue.scope, "meta", { minW: 0, truncate: true }) : null,
          label(issue.displayKey, "reference", { color: "text-interactive", shrink: false }),
          icon("open-file", "icon-weak", 11),
        ],
      ),
      box({ grow: 1 }),
      stateControl(model, narrow),
      !narrow && count > 0
        ? row({ key: "issue-count", h: 28, px: 6, gap: 4, align: "center", shrink: false }, [
            icon("comment", "icon-weak", 13),
            label(String(count), "meta", { tabular: true }),
          ])
        : null,
      toolbarActions([
        model.toggleLink
          ? iconButton({
              key: model.linked ? "issue-unlink" : "issue-link",
              symbol: "link",
              title: model.linked ? "Unlink from this thread" : "Link to this thread",
              pressed: model.linked,
              onPress: model.busy ? undefined : model.toggleLink,
            })
          : null,
        model.refresh
          ? iconButton({
              key: "issue-refresh",
              symbol: "reload",
              title: "Refresh issue",
              onPress: model.refresh,
            })
          : null,
        model.build ? buildIssue(input, model.review.issue, true) : null,
        actions?.trigger,
      ]),
    ],
  );

  return col({ key: "issue-" + issue.url, w: "full", grow: 1, minH: 0 }, [
    header,
    col(
      {
        key: "issue-scroll",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        px: pad,
        pt: 4,
        pb: 16,
        gap: 14,
      },
      [
        col({ key: "issue-intro", w: "full", gap: 6, shrink: false }, [
          view.editing
            ? col({ key: "issue-edit-form", w: "full", gap: 8, shrink: false }, [
                textField({
                  id: "issue-edit-title",
                  name: "Issue title",
                  placeholder: "Issue title",
                  value: view.editTitle ?? "",
                  valueVersion: view.editVersion ?? 0,
                  transient: true,
                  disabled: !!model.busy,
                  onChange: ({ text }) => {
                    view.editTitle = text;
                  },
                }),
                textarea({
                  id: "issue-edit-body",
                  name: "Issue description",
                  placeholder: "Add a description",
                  value: view.editBody ?? "",
                  valueVersion: view.editVersion ?? 0,
                  transient: true,
                  minH: 96,
                  maxLines: 12,
                  disabled: !!model.busy,
                  onChange: ({ text }) => {
                    view.editBody = text;
                  },
                }),
                row({ w: "full", gap: 6, justify: "end", align: "center", shrink: false }, [
                  button({
                    key: "issue-edit-cancel",
                    title: "Cancel",
                    compact: true,
                    quiet: true,
                    disabled: !!model.busy,
                    onPress: () => {
                      view.editing = false;
                    },
                  }),
                  button({
                    key: "issue-edit-save",
                    title: "Save",
                    compact: true,
                    primary: true,
                    disabled: !!model.busy || !(view.editTitle ?? "").trim(),
                    onPress: () => {
                      const nextTitle = (view.editTitle ?? "").trim();
                      if (!nextTitle || !model.updateIssue) return;
                      model.updateIssue({ title: nextTitle, body: view.editBody ?? "" }, () => {
                        view.editing = false;
                      });
                    },
                  }),
                ]),
              ])
            : row({ w: "full", gap: 8, align: "start", shrink: false }, [
                label(issue.title, "title", {
                  grow: 1,
                  minW: 0,
                  wrap: true,
                  selectable: true,
                  size: 16,
                  lineHeight: 22,
                }),
                model.canEdit && model.updateIssue
                  ? iconButton({
                      key: "issue-edit-start",
                      symbol: "rename",
                      title: "Edit title and description",
                      disabled: !!model.busy,
                      onPress: () => {
                        view.editing = true;
                        view.editTitle = issue.title ?? "";
                        view.editBody = issue.body ?? "";
                        view.editVersion = (view.editVersion ?? 0) + 1;
                      },
                    })
                  : null,
              ]),
          row({ w: "full", gap: 6, align: "center", minW: 0 }, [
            author ? avatar(author, "violet", 16) : null,
            author ? label(author, "control", { color: "text-strong", shrink: false }) : null,
            issue.createdAt
              ? label("opened " + ago(issue.createdAt, now), "meta", { truncate: true })
              : null,
            issue.closedAt
              ? label("· closed " + ago(issue.closedAt, now), "meta", { truncate: true })
              : null,
            model.linked === false ? label("· Unlinked", "meta", { shrink: false }) : null,
          ]),
        ]),
        model.error
          ? feedback("issue-error", model.error, {
              action: model.retry
                ? button({
                    key: "issue-retry",
                    title: "Retry",
                    compact: true,
                    onPress: model.retry,
                  })
                : null,
            })
          : null,
        model.failure
          ? feedback("issue-action-error", model.failure, { dismiss: model.dismissFailure })
          : null,
        model.loading
          ? loadingSkeleton("issue-loading", "issue")
          : col({ key: "issue-content", w: "full", gap: 14, shrink: false }, [
              !view.editing && issue.body
                ? col({ key: "issue-body", w: "full", gap: 6, shrink: false }, [
                    section("issue-description", "Description", !view.hideBody, () => {
                      view.hideBody = !view.hideBody;
                    }),
                    view.hideBody
                      ? null
                      : markdown("issue-body-" + issue.url, issue.body, contentWidth, open),
                  ])
                : !view.editing && model.canEdit && model.updateIssue
                  ? row({ key: "issue-body-empty", w: "full", align: "center" }, [
                      button({
                        key: "issue-add-body",
                        title: "Add description",
                        compact: true,
                        quiet: true,
                        disabled: !!model.busy,
                        onPress: () => {
                          view.editing = true;
                          view.editTitle = issue.title ?? "";
                          view.editBody = "";
                          view.editVersion = (view.editVersion ?? 0) + 1;
                        },
                      }),
                    ])
                  : null,
              col({ key: "issue-metadata", w: "full", gap: 4, shrink: false }, [
                property(
                  "Labels",
                  labels.length ? labels.map(chip) : [label("None", "meta")],
                  model.canLabels && model.updateIssue
                    ? iconButton({
                        key: "issue-edit-labels",
                        symbol: "plus",
                        title: "Edit labels",
                        size: 24,
                        iconSize: 12,
                        pressed: view.picker === "labels",
                        disabled: !!model.busy,
                        onPress: () => {
                          view.picker = view.picker === "labels" ? null : "labels";
                          if (view.picker === "labels") model.loadCandidates?.();
                        },
                      })
                    : null,
                ),
                property(
                  "Assignees",
                  assignees.length
                    ? assignees.map((name) =>
                        row({ gap: 6, align: "center", shrink: false }, [
                          avatar(name, "blue", 16),
                          label(name, "control", { color: "text-strong" }),
                        ]),
                      )
                    : [label("None", "meta")],
                  model.canAssignees && model.updateIssue
                    ? iconButton({
                        key: "issue-edit-assignees",
                        symbol: "plus",
                        title: "Edit assignees",
                        size: 24,
                        iconSize: 12,
                        pressed: view.picker === "assignees",
                        disabled: !!model.busy,
                        onPress: () => {
                          view.picker = view.picker === "assignees" ? null : "assignees";
                          if (view.picker === "assignees") model.loadCandidates?.();
                        },
                      })
                    : null,
                ),
              ]),
            ]),
        related.length
          ? col({ key: "issue-links", w: "full", gap: 2, shrink: false }, [
              section("issue-related", "Linked pull requests", !view.hideRelated, () => {
                view.hideRelated = !view.hideRelated;
              }),
              ...(view.hideRelated
                ? []
                : related.map((pull, index) => relatedRow(issue, pull, index, open))),
            ])
          : null,
        timeline.length || (!model.loading && !model.error && model.commentsCursor)
          ? col({ key: "issue-events", w: "full", gap: 8, shrink: false }, [
              section("issue-activity", "Activity", !view.hideActivity, () => {
                view.hideActivity = !view.hideActivity;
              }),
              !view.hideActivity && model.commentsCursor && model.loadEarlierComments
                ? row({ key: "issue-earlier-comments", w: "full", gap: 8, align: "center" }, [
                    button({
                      key: "issue-load-earlier",
                      title: "Load earlier comments",
                      compact: true,
                      quiet: true,
                      disabled: !!model.loadingComments,
                      onPress: model.loadEarlierComments,
                    }),
                  ])
                : !view.hideActivity && issue.commentsTruncated && !model.commentsCursor
                  ? row({ w: "full", gap: 8, align: "center" }, [
                      label("Older comments are on the tracker.", "meta", {
                        grow: 1,
                        minW: 0,
                        truncate: true,
                      }),
                      button({
                        key: "issue-all-comments",
                        title: "Open in browser",
                        compact: true,
                        quiet: true,
                        onPress: () => open({ kind: "browser", url: issue.url }),
                      }),
                    ])
                  : null,
              ...(view.hideActivity ? [] : timeline.map((entry) => entry.node())),
            ])
          : !model.loading && !model.error
            ? label("No activity yet", "meta", {
                key: "issue-activity-empty",
                color: "text-weaker",
              })
            : null,
      ],
    ),
    view.picker === "labels" && model.canLabels && model.updateIssue
      ? anchored(
          {
            anchor: "issue-edit-labels",
            side: "bottom",
            align: "end",
            gap: 4,
            onDismiss: () => {
              view.picker = null;
            },
            focusReturn: "issue-edit-labels",
          },
          [
            menu(
              { key: "issue-labels-menu", width: 220, maxH: 260, label: "Labels" },
              model.candidatesLoading
                ? [loadingSkeleton("issue-labels-sk", "issue")]
                : (model.candidates?.labels ?? []).length
                  ? model.candidates.labels.map((candidate) => {
                      const active = labels.includes(candidate.name);
                      return menuItem({
                        key: "issue-label-opt-" + candidate.name,
                        title: candidate.name,
                        marked: active,
                        disabled: !!model.busy,
                        onPress: () => {
                          const next = active
                            ? labels.filter((entry) => entry !== candidate.name)
                            : [...labels, candidate.name];
                          model.updateIssue({ labels: next });
                        },
                      });
                    })
                  : [label("No labels available", "meta", { pad: 8 })],
            ),
          ],
        )
      : null,
    view.picker === "assignees" && model.canAssignees && model.updateIssue
      ? anchored(
          {
            anchor: "issue-edit-assignees",
            side: "bottom",
            align: "end",
            gap: 4,
            onDismiss: () => {
              view.picker = null;
            },
            focusReturn: "issue-edit-assignees",
          },
          [
            menu(
              { key: "issue-assignees-menu", width: 220, maxH: 260, label: "Assignees" },
              model.candidatesLoading
                ? [loadingSkeleton("issue-assignees-sk", "issue")]
                : (model.candidates?.assignees ?? []).length
                  ? model.candidates.assignees.map((candidate) => {
                      const active = assignees.includes(candidate.login);
                      return menuItem({
                        key: "issue-assignee-opt-" + candidate.login,
                        title: candidate.name
                          ? candidate.login + " · " + candidate.name
                          : candidate.login,
                        marked: active,
                        disabled: !!model.busy,
                        onPress: () => {
                          const next = active
                            ? assignees.filter((entry) => entry !== candidate.login)
                            : [...assignees, candidate.login];
                          model.updateIssue({ assignees: next });
                        },
                      });
                    })
                  : [label("No assignees available", "meta", { pad: 8 })],
            ),
          ],
        )
      : null,
    model.composer ? composer(model) : null,
    actions?.overlay,
  ]);
}

function fixtureIssue(input) {
  const url = input.tab?.url;
  const found = input.review.issues.find((each) => sameUrl(each.url, url));
  if (found) fixtureSeen.set(url, found);
  const issue = found ?? fixtureSeen.get(url);
  if (!issue) return null;
  const key = draftKey(input.threadId, url);
  let view = fixtureStates.get(key);
  if (!view) fixtureStates.set(key, (view = {}));
  const open = (target) => input.open(target);
  return render(input, {
    issue,
    ui: view,
    open,
    activity: issue.events ?? [],
    linked: input.review.issues.includes(issue),
    review: { ...input.review, issue },
    build: Array.isArray(input.projects) && typeof input.buildIssue === "function",
    back: () => input.open("linked"),
    backTitle: "Back to linked items",
  });
}

function session({ threadId, cwd: initialCwd, tab }, call) {
  const url = tab.url;
  const view = {};
  const handlers = new Map();
  let cwd = initialCwd;
  let folder;
  let detached = false;
  let reading = null;
  let readError = null;
  let busy = null;
  let failure = null;
  let detail;
  let earlierComments = [];
  let commentsCursor = null;
  let loadingComments = false;
  let candidates = null;
  let candidatesLoading = false;
  let onIssueUpdated = null;

  function invoke(command, input, done) {
    const id = call("command.invoke", command, input);
    handlers.set(id, done);
    return id;
  }

  function read() {
    if (detached || !folder || !url) return;
    const id = invoke("source-control.issue", { folder, issue: url }, (result, error) => {
      if (reading !== id) return;
      reading = null;
      if (error) {
        readError = rpc.reason(error, "Could not load the issue.");
      } else if (!sameUrl(result?.url, url)) {
        readError = "The tracker answered with a different issue. Open it in the browser instead.";
      } else {
        readError = null;
        detail = result;
        earlierComments = [];
        commentsCursor = result.commentsCursor ?? null;
        remember(folder, result);
        onIssueUpdated?.(result);
      }
    });
    reading = id;
  }

  function loadEarlierComments() {
    if (detached || !folder || !url || !commentsCursor || loadingComments) return;
    loadingComments = true;
    const cursor = commentsCursor;
    invoke("source-control.issueComments", { folder, issue: url, cursor }, (result, error) => {
      loadingComments = false;
      if (error) {
        failure = rpc.reason(error, "Could not load earlier comments.");
        return;
      }
      if (Array.isArray(result?.comments) && result.comments.length) {
        earlierComments = [...result.comments, ...earlierComments];
      }
      commentsCursor = result?.nextCursor ?? null;
    });
  }

  function loadCandidates() {
    if (detached || !folder || candidatesLoading || candidates) return;
    candidatesLoading = true;
    invoke("source-control.issueCandidates", { folder }, (result, error) => {
      candidatesLoading = false;
      if (error) {
        failure = rpc.reason(error, "Could not load labels and assignees.");
        return;
      }
      candidates = {
        labels: Array.isArray(result?.labels) ? result.labels : [],
        assignees: Array.isArray(result?.assignees) ? result.assignees : [],
        truncated: !!result?.truncated,
      };
    });
  }

  function act(kind, command, input, after) {
    if (busy || (kind === "update" && reading) || detached) return;
    busy = kind;
    failure = null;
    invoke(command, input, (_, error) => {
      busy = null;
      if (error) failure = rpc.reason(error, "The issue action failed.");
      else after?.();
    });
  }

  function submit(text) {
    const body = text.trim();
    const draft = draftFor(threadId, url);
    if (draft.posting || !folder || !body || !detail || readError) return;
    draft.text = text;
    draft.error = null;
    draft.posting = true;
    const id = call("command.invoke", "source-control.commentIssue", { folder, issue: url, body });
    posts.set(id, { threadId, url, draft, text });
  }

  const self = {
    threadId,
    cwd,
    id: tab.id,
    url,
    posted() {
      read();
    },
    detach() {
      detached = true;
      handlers.clear();
      reading = null;
    },
    receive(frame) {
      const done = handlers.get(frame.id);
      if (!done) return false;
      handlers.delete(frame.id);
      done(frame.result, frame.error);
      return true;
    },
    render(input, open) {
      cwd = input.cwd ?? cwd;
      onIssueUpdated = input.onIssueUpdated ?? null;
      const threadLink = input.thread?.issues?.find((each) => sameUrl(each.url, url));
      const link = tab.link ?? {};
      const projectId = threadLink?.projectId ?? link.projectId;
      const nextFolder = input.connected !== false && folderFor(projectId, input, cwd);
      if (folder !== nextFolder) {
        folder = nextFolder;
        detail = nextFolder ? detailFor(nextFolder, url) : undefined;
        earlierComments = [];
        commentsCursor = detail?.commentsCursor ?? null;
        loadingComments = false;
        candidates = null;
        candidatesLoading = false;
        reading = null;
        readError = null;
        read();
      }
      const fallbackState =
        typeof link.state === "string"
          ? {
              name: link.state[0].toUpperCase() + link.state.slice(1),
              category: link.state === "closed" ? "closed" : "open",
            }
          : null;
      const issue = {
        tracker: threadLink?.tracker ?? trackerOf(link.host),
        scope: threadLink?.scope ?? link.repository,
        host: threadLink?.host ?? link.host,
        key: threadLink?.key ?? link.key ?? String(link.number ?? ""),
        displayKey: threadLink?.displayKey ?? link.displayKey ?? tab.title,
        title: threadLink?.title ?? link.title ?? tab.title,
        author: link.author ?? null,
        state: fallbackState,
        ...detail,
        projectId,
        url,
      };
      const linked = threadId && input.thread ? !!threadLink : null;
      const draft = draftFor(threadId, url);
      const thread = !!threadId && !input.standalone;
      const reviewIssue = issue;
      const canRead = !!folder && input.connected !== false;
      const canWrite = canRead && !!detail && !readError;
      const perms = detail?.viewerPermissions;
      const canSetState = canWrite && perms?.setState !== false;
      const canComment = canWrite && perms?.comment !== false;
      const canEdit = canWrite && perms?.edit !== false;
      const canLabels = canWrite && perms?.labels !== false;
      const canAssignees = canWrite && perms?.assignees !== false;
      return render(
        { ...input, now: new Date().toISOString() },
        {
          issue,
          ui: view,
          open,
          loading: !!reading && !detail && !readError,
          activity: detail?.activity ?? detail?.events ?? [],
          earlierComments,
          commentsCursor,
          loadingComments,
          loadEarlierComments: canRead && commentsCursor ? loadEarlierComments : null,
          candidates,
          candidatesLoading,
          loadCandidates: canRead ? loadCandidates : null,
          canEdit,
          canLabels,
          canAssignees,
          updateIssue: canWrite
            ? (changes, done) =>
                act(
                  "update",
                  "source-control.updateIssue",
                  { folder, issue: url, ...changes },
                  () => {
                    done?.();
                    read();
                  },
                )
            : null,
          linked,
          error: readError,
          retry: canRead ? read : null,
          refresh: canRead ? read : null,
          busy: busy ?? (reading ? "read" : null),
          failure,
          dismissFailure: () => {
            failure = null;
          },
          setState: canSetState
            ? (state) =>
                act("state", "source-control.setIssueState", { folder, issue: url, state }, read)
            : null,
          toggleLink:
            thread && linked !== null && input.connected !== false
              ? () =>
                  act("link", linked ? "threads.unlinkIssue" : "threads.linkIssue", {
                    threadId,
                    issue: url,
                  })
              : null,
          review:
            thread && linked !== null
              ? {
                  live: true,
                  issue: reviewIssue,
                  issues: linked ? [reviewIssue] : [],
                  primary: false,
                  setIssueLinked: (_, next) =>
                    act("link", next ? "threads.linkIssue" : "threads.unlinkIssue", {
                      threadId,
                      issue: url,
                    }),
                  refreshIssue: read,
                }
              : null,
          build:
            thread &&
            linked !== null &&
            Array.isArray(input.projects) &&
            typeof input.buildIssue === "function",
          composer:
            canComment ||
            (canRead && !readError && detailFor(folder, url) && perms?.comment !== false)
              ? {
                  field: "issue-comment-" + (threadId ?? "page") + "-" + url,
                  name: "Comment on " + issue.displayKey,
                  draft,
                  submit: canComment ? submit : null,
                }
              : null,
          back: thread ? () => open("linked") : input.back,
          backTitle: thread ? "Back to linked items" : "Back",
        },
      );
    },
  };
  return self;
}

module.exports = fixtureIssue;
module.exports.session = session;
module.exports.receiveComment = receiveComment;
module.exports.offline = offline;
module.exports.pullOf = pullOf;
module.exports.sameUrl = sameUrl;
module.exports.issueSymbol = issueSymbol;
module.exports.issueColor = issueColor;
module.exports.pullColor = pullColor;
module.exports.trackerIcon = trackerIcon;
module.exports.ago = ago;
module.exports.nameOf = nameOf;
module.exports.detailFor = detailFor;
module.exports.remember = remember;
