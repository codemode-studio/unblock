const {
  box,
  col,
  row,
  label,
  icon,
  button,
  iconButton,
  item,
  toolbarActions,
  textField,
  feedback,
  radius,
  track,
  tabSize,
  tabRadius,
} = require("./view");
const { note, empty, divider } = require("./review-items");
const reviewActions = require("./review-actions");
const buildIssue = require("./build-issue");
const rpc = require("./rpc");
const selected = new Map();

const KNOWN_TRACKERS = new Set(["github", "gitlab", "linear", "jira"]);

function trackerIcon(tracker) {
  return KNOWN_TRACKERS.has(tracker) ? tracker : "link";
}

function openRequest(input, request) {
  if (input.review.request?.url === request.url) return input.open("pull-request");
  input.open({
    kind: "pull-request",
    id: "request-" + request.url,
    title: "#" + request.number,
    url: request.url,
  });
}

function requestLink(input, request) {
  return item(
    "linked-pr-" + request.number,
    request.title,
    false,
    () => openRequest(input, request),
    [
      col({ w: 18, h: 38, pt: 2 }, [
        icon("pull-request", request.state === "open" ? "status-success" : "text-interactive"),
      ]),
      col({ grow: 1, minW: 0, gap: 4 }, [
        label(request.title, "card", { truncate: true }),
        label(request.repository + "  #" + request.number, "meta", { truncate: true }),
      ]),
      icon("right", "icon-weak", 12),
    ],
    { height: 54 },
  );
}

function detail(input, state) {
  const { issue } = state;
  const { trigger, overlay } = reviewActions(input, state, issue);
  const linked = input.review.issues.includes(issue);
  return col({ key: "issue-" + issue.key, w: "full", grow: 1, minH: 0 }, [
    row({ w: "full", align: "center", h: 48, shrink: false, pl: 12, pr: 18, gap: 7 }, [
      iconButton({
        key: "issue-back",
        symbol: "left",
        title: "Back to linked items",
        onPress: () => selected.delete(input.threadId),
      }),
      icon(trackerIcon(issue.tracker), "icon-base", 15),
      label(issue.displayKey, "card", { minW: 0, truncate: true }),
      box({ grow: 1 }),
      toolbarActions([buildIssue(input, issue, true), trigger]),
    ]),
    col({ w: "full", grow: 1, minH: 0, scrollY: true, px: 18, py: 12, gap: 18 }, [
      col({ w: "full", gap: 8, shrink: false }, [
        label(issue.title, "title", { wrap: true }),
        row({ align: "center", gap: 8 }, [
          label(issue.state.name, "control", {
            color: issue.state.category === "open" ? "status-success" : "text-weak",
          }),
          label(issue.scope, "meta", { minW: 0, truncate: true }),
          !linked
            ? label("Unlinked", "meta")
            : input.review.refreshedIssue === issue.url
              ? label("Checked just now", "meta")
              : null,
        ]),
      ]),
      label(issue.body, "body", { wrap: true, selectable: true, shrink: false }),
      issue.assignees.length
        ? row({ w: "full", align: "center", gap: 8, shrink: false }, [
            label("Assigned to", "control"),
            label(
              issue.assignees.map((person) => person.name || person.login).join(", "),
              "control",
              { color: "text-strong", truncate: true },
            ),
          ])
        : null,
      issue.linkedPullRequests.length
        ? col({ w: "full", shrink: false, gap: 6 }, [
            label("Pull requests", "section"),
            ...issue.linkedPullRequests.map((request) => requestLink(input, request)),
          ])
        : null,
      issue.comments.length ? divider() : null,
      ...issue.comments.map((comment) => note(comment, input.now)),
    ]),
    overlay,
  ]);
}

function fixtureView(input) {
  const { issues, related, request } = input.review;
  const current = selected.get(input.threadId);
  if (current) return detail(input, current);
  if (!issues.length && !related.length)
    return empty(
      "link",
      "No linked items",
      request
        ? button({
            key: "linked-request",
            title: "View pull request",
            onPress: () => input.open("pull-request"),
          })
        : null,
    );
  return col({ key: "linked-view", w: "full", grow: 1, minH: 0, scrollY: true, pad: 10, gap: 2 }, [
    issues.length ? label("Issues", "section", { px: 10, py: 8 }) : null,
    ...issues.map((issue) =>
      item(
        "linked-issue-" + issue.key,
        issue.title,
        false,
        () => selected.set(input.threadId, { issue }),
        [
          col({ w: 18, h: 38, pt: 2 }, [icon(trackerIcon(issue.tracker), "icon-base", 16)]),
          col({ grow: 1, minW: 0, gap: 4 }, [
            label(issue.title, "card", { truncate: true }),
            row({ align: "center", gap: 8 }, [
              label(issue.displayKey, "meta"),
              label(issue.state.name, "meta", {
                color: issue.state.category === "open" ? "text-weak" : "text-weaker",
              }),
              issue.commentCount
                ? row({ align: "center", gap: 4 }, [
                    icon("comment", "icon-weak", 13),
                    label(String(issue.commentCount), "meta"),
                  ])
                : null,
            ]),
          ]),
          buildIssue(input, issue),
        ],
        { height: 54 },
      ),
    ),
    related.length ? label("Pull requests", "section", { px: 10, pt: 20, pb: 8 }) : null,
    ...related.map((ref) => requestLink(input, ref)),
  ]);
}

function visiblePullRequests(thread) {
  const list = [];
  const seen = new Set();
  for (const link of thread?.pullRequests ?? []) {
    if (link.source === "stack-dismissed") continue;
    const key = link.url || `${link.repository}#${link.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(link);
  }
  const legacy = thread?.linkedPullRequest;
  if (legacy) {
    const key = legacy.url || `${legacy.repository}#${legacy.number}`;
    if (!seen.has(key)) {
      list.push({
        host: "github.com",
        repository: legacy.repository,
        number: legacy.number,
        url: legacy.url,
        source: "manual",
        snapshot: null,
      });
    }
  }
  return list;
}

function prStateColor(state, isDraft) {
  if (isDraft) return "text-weak";
  if (state === "open") return "status-success";
  if (state === "merged") return "text-interactive";
  return "text-weaker";
}

function prStateLabel(state, isDraft) {
  if (isDraft && state === "open") return "Draft";
  if (state === "open") return "Open";
  if (state === "merged") return "Merged";
  if (state === "closed") return "Closed";
  return null;
}

function detectLinkKind(value, currentKind) {
  if (/\/(?:pull|merge_requests)\/\d+/i.test(value)) return "pr";
  if (/\/issues\/\d+/i.test(value)) return "issue";
  return currentKind;
}

function liveSession({ threadId, cwd: initialCwd }, call, open) {
  let cwd = initialCwd;
  const issueDetails = new Map();
  const prDetails = new Map();
  const issueReads = new Map();
  const prReads = new Map();
  const unlinks = new Map();
  let selectedIssueUrl = null;
  let linking = false;
  let linkKind = "issue";
  let linkDraft = "";
  let linkKey = null;
  let actionError = null;
  let formRevision = 0;

  function fetchIssue(link, force = false) {
    if (!cwd) return;
    const existing = issueDetails.get(link.url);
    if (!force && (existing?.pending || existing?.detail || existing?.error)) return;
    const key = call("command.invoke", "source-control.issue", {
      folder: cwd,
      issue: link.url || link.key,
    });
    issueDetails.set(link.url, { ...existing, pending: true, error: null });
    issueReads.set(key, link.url);
  }

  function fetchPr(link, force = false) {
    if (!cwd || !link.number) return;
    const existing = prDetails.get(link.url);
    if (
      !force &&
      (existing?.pending || existing?.detail || existing?.error || link.snapshot?.title)
    )
      return;
    const key = call("command.invoke", "source-control.read", {
      folder: cwd,
      number: link.number,
    });
    prDetails.set(link.url, { ...existing, pending: true, error: null });
    prReads.set(key, link.url);
  }

  function startLink(kind) {
    linking = true;
    linkKind = kind;
    actionError = null;
    formRevision++;
  }

  function cancelLink() {
    linking = false;
    linkDraft = "";
    actionError = null;
  }

  function submitLink(raw) {
    if (linkKey) return;
    const value = (raw ?? linkDraft).trim();
    if (!value) return;
    linkDraft = value;
    actionError = null;
    const kind = detectLinkKind(value, linkKind);
    linkKind = kind;
    linkKey =
      kind === "pr"
        ? call("command.invoke", "threads.linkPullRequest", { threadId, pullRequest: value })
        : call("command.invoke", "threads.linkIssue", { threadId, issue: value });
  }

  function unlinkIssue(link) {
    if (unlinks.has(link.url)) return;
    actionError = null;
    const key = call("command.invoke", "threads.unlinkIssue", {
      threadId,
      issue: link.url || link.key,
    });
    unlinks.set(key, { kind: "issue", url: link.url });
  }

  function unlinkPr(link) {
    if (unlinks.has(link.url)) return;
    actionError = null;
    const key = call("command.invoke", "threads.unlinkPullRequest", {
      threadId,
      pullRequest: link.url || String(link.number),
    });
    unlinks.set(key, { kind: "pr", url: link.url });
  }

  function openInBrowser(url) {
    if (!url) return;
    open({ kind: "browser", url });
  }

  function receive(frame) {
    if (linkKey && frame.id === linkKey) {
      linkKey = null;
      if (frame.error) {
        actionError = rpc.reason(
          frame.error,
          "Could not link item. Check the reference and try again.",
        );
      } else {
        linking = false;
        linkDraft = "";
        actionError = null;
      }
      return true;
    }

    if (unlinks.has(frame.id)) {
      const entry = unlinks.get(frame.id);
      unlinks.delete(frame.id);
      if (frame.error) {
        actionError = rpc.reason(frame.error, "Could not unlink item.");
      } else if (entry.kind === "issue" && selectedIssueUrl === entry.url) {
        selectedIssueUrl = null;
      }
      return true;
    }

    if (issueReads.has(frame.id)) {
      const url = issueReads.get(frame.id);
      issueReads.delete(frame.id);
      const prev = issueDetails.get(url);
      if (frame.error) {
        issueDetails.set(url, {
          ...prev,
          pending: false,
          error: rpc.reason(frame.error, "Could not load issue details."),
        });
      } else {
        issueDetails.set(url, {
          pending: false,
          error: null,
          detail: frame.result,
          refreshed: true,
        });
      }
      return true;
    }

    if (prReads.has(frame.id)) {
      const url = prReads.get(frame.id);
      prReads.delete(frame.id);
      const prev = prDetails.get(url);
      if (frame.error) {
        prDetails.set(url, {
          ...prev,
          pending: false,
          error: rpc.reason(frame.error, "Could not load pull request details."),
        });
      } else {
        prDetails.set(url, {
          pending: false,
          error: null,
          detail: frame.result,
        });
      }
      return true;
    }

    return false;
  }

  function linkForm() {
    const seg = (kind, title) => {
      const active = linkKind === kind;
      return row(
        {
          key: "linked-kind-" + kind,
          role: "button",
          label: title,
          selected: active,
          focusable: true,
          h: tabSize,
          px: 10,
          align: "center",
          radius: tabRadius,
          fill: active ? "surface-2" : undefined,
          shadow: active ? "raised" : undefined,
          hover: active ? undefined : "surface-hover",
          onPress: () => {
            linkKind = kind;
            formRevision++;
          },
        },
        [label(title, "control", { color: active ? "text-strong" : "text-weak" })],
      );
    };
    return col(
      {
        key: "linked-form-" + formRevision,
        w: "full",
        shrink: false,
        px: 12,
        py: 10,
        gap: 8,
        fill: "surface-1",
      },
      [
        row({ ...track, align: "center", gap: 2, h: 32 }, [
          seg("issue", "Issue"),
          seg("pr", "Pull request"),
        ]),
        row(
          {
            w: "full",
            h: 32,
            px: 10,
            align: "center",
            fill: "bg-base",
            shadow: "input",
            radius: radius.lg,
          },
          [
            textField({
              id: "linked-input",
              name: linkKind === "pr" ? "Pull request number or URL" : "Issue number or URL",
              mono: true,
              placeholder: linkKind === "pr" ? "#12 or pull request URL" : "#12 or issue URL",
              autoFocus: true,
              initial: linkDraft,
              onChange: ({ text }) => {
                linkDraft = text;
              },
              onSubmit: ({ text }) => submitLink(text),
              onEscape: cancelLink,
            }),
          ],
        ),
        row({ w: "full", align: "center", gap: 6 }, [
          box({ grow: 1 }),
          button({
            key: "linked-cancel",
            title: "Cancel",
            compact: true,
            disabled: !!linkKey,
            onPress: cancelLink,
          }),
          button({
            key: "linked-submit",
            title: "Link",
            compact: true,
            primary: true,
            disabled: !!linkKey || !linkDraft.trim(),
            onPress: () => submitLink(linkDraft),
          }),
        ]),
      ],
    );
  }

  function renderIssueDetail(link, now) {
    const cached = issueDetails.get(link.url);
    const live = cached?.detail;
    const title = live?.title ?? link.title;
    const state = live?.state ?? null;
    const body = live?.body ?? "";
    const assignees = live?.assignees ?? [];
    const comments = live?.comments ?? [];
    const linkedPrs = live?.linkedPullRequests ?? [];

    return col({ key: "issue-" + link.key, w: "full", grow: 1, minH: 0 }, [
      row({ w: "full", align: "center", h: 48, shrink: false, pl: 12, pr: 12, gap: 7 }, [
        iconButton({
          key: "issue-back",
          symbol: "left",
          title: "Back to linked items",
          onPress: () => {
            selectedIssueUrl = null;
          },
        }),
        icon(trackerIcon(link.tracker), "icon-base", 15),
        label(link.displayKey, "card", { minW: 0, truncate: true }),
        box({ grow: 1 }),
        toolbarActions([
          iconButton({
            key: "issue-refresh",
            symbol: "reload",
            title: "Refresh issue",
            onPress: cwd ? () => fetchIssue(link, true) : undefined,
          }),
          iconButton({
            key: "issue-open-browser",
            symbol: "open-file",
            title: "Open in browser",
            onPress: () => openInBrowser(link.url),
          }),
          iconButton({
            key: "issue-unlink",
            symbol: "close",
            title: "Unlink issue",
            onPress: () => unlinkIssue(link),
          }),
        ]),
      ]),
      divider(),
      actionError
        ? feedback("linked-error", actionError, {
            inline: true,
            dismiss: () => {
              actionError = null;
            },
          })
        : null,
      cached?.error
        ? feedback("linked-issue-error", cached.error, {
            inline: true,
            action: cwd
              ? button({
                  key: "linked-issue-retry",
                  title: "Retry",
                  compact: true,
                  onPress: () => fetchIssue(link, true),
                })
              : null,
          })
        : null,
      col({ w: "full", grow: 1, minH: 0, scrollY: true, px: 18, py: 12, gap: 18 }, [
        col({ w: "full", gap: 8, shrink: false }, [
          label(title, "title", { wrap: true }),
          row({ align: "center", gap: 8 }, [
            state
              ? label(state.name, "control", {
                  color: state.category === "open" ? "status-success" : "text-weak",
                })
              : null,
            label(link.scope, "meta", { minW: 0, truncate: true }),
          ]),
        ]),
        body ? label(body, "body", { wrap: true, selectable: true, shrink: false }) : null,
        assignees.length
          ? row({ w: "full", align: "center", gap: 8, shrink: false }, [
              label("Assigned to", "control"),
              label(assignees.join(", "), "control", {
                color: "text-strong",
                truncate: true,
              }),
            ])
          : null,
        linkedPrs.length
          ? col({ w: "full", shrink: false, gap: 6 }, [
              label("Pull requests", "section"),
              ...linkedPrs.map((pr, index) =>
                item(
                  "issue-pr-" + index,
                  pr.title,
                  false,
                  () => openInBrowser(pr.url),
                  [
                    col({ w: 18, h: 38, pt: 2 }, [
                      icon(
                        "pull-request",
                        pr.state === "open" ? "status-success" : "text-interactive",
                      ),
                    ]),
                    col({ grow: 1, minW: 0, gap: 4 }, [
                      label(pr.title, "card", { truncate: true }),
                      label(pr.state, "meta", { truncate: true }),
                    ]),
                    icon("open-file", "icon-weak", 12),
                  ],
                  { height: 54 },
                ),
              ),
            ])
          : null,
        comments.length ? divider() : null,
        ...comments.map((comment) =>
          note(
            {
              ...comment,
              author:
                typeof comment.author === "string"
                  ? { login: comment.author, name: comment.author }
                  : comment.author,
            },
            now,
          ),
        ),
      ]),
    ]);
  }

  return {
    threadId,
    receive,
    render({ thread, cwd: nextCwd }) {
      cwd = nextCwd ?? cwd;
      const now = new Date().toISOString();
      const issues = thread?.issues ?? [];
      const pullRequests = visiblePullRequests(thread);

      for (const link of issues) fetchIssue(link, false);
      for (const link of pullRequests) fetchPr(link, false);

      if (selectedIssueUrl) {
        const current = issues.find((entry) => entry.url === selectedIssueUrl);
        if (current) return renderIssueDetail(current, now);
        selectedIssueUrl = null;
      }

      const summary = [
        issues.length ? `${issues.length} ${issues.length === 1 ? "issue" : "issues"}` : null,
        pullRequests.length
          ? `${pullRequests.length} ${pullRequests.length === 1 ? "PR" : "PRs"}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

      const footer = col({ w: "full", shrink: false }, [
        divider(),
        linking
          ? linkForm()
          : row({ w: "full", h: 44, px: 12, align: "center", gap: 8 }, [
              label(summary || "No linked items", "meta", { grow: 1, truncate: true }),
              button({
                key: "linked-add",
                title: "Link item",
                symbol: "plus",
                compact: true,
                onPress: () => startLink("issue"),
              }),
            ]),
      ]);

      if (!issues.length && !pullRequests.length) {
        return col({ key: "linked-view", w: "full", grow: 1, minH: 0 }, [
          actionError
            ? feedback("linked-error", actionError, {
                inline: true,
                dismiss: () => {
                  actionError = null;
                },
              })
            : null,
          empty(
            "link",
            "No linked items",
            linking
              ? null
              : row({ gap: 8, center: true }, [
                  button({
                    key: "linked-empty-issue",
                    title: "Link issue",
                    symbol: "plus",
                    compact: true,
                    onPress: () => startLink("issue"),
                  }),
                  button({
                    key: "linked-empty-pr",
                    title: "Link pull request",
                    symbol: "pull-request",
                    compact: true,
                    onPress: () => startLink("pr"),
                  }),
                ]),
          ),
          linking ? col({ w: "full", shrink: false }, [divider(), linkForm()]) : null,
        ]);
      }

      return col({ key: "linked-view", w: "full", grow: 1, minH: 0 }, [
        actionError
          ? feedback("linked-error", actionError, {
              inline: true,
              dismiss: () => {
                actionError = null;
              },
            })
          : null,
        col({ w: "full", grow: 1, minH: 0, scrollY: true, pad: 10, gap: 2 }, [
          issues.length ? label("Issues", "section", { px: 10, py: 8 }) : null,
          ...issues.map((link) => {
            const fetched = issueDetails.get(link.url)?.detail;
            const title = fetched?.title ?? link.title;
            const state = fetched?.state ?? null;
            const commentCount = fetched?.commentCount ?? 0;
            return item(
              "linked-issue-" + link.key,
              title,
              false,
              () => {
                selectedIssueUrl = link.url;
                fetchIssue(link, false);
              },
              [
                col({ w: 18, h: 38, pt: 2 }, [icon(trackerIcon(link.tracker), "icon-base", 16)]),
                col({ grow: 1, minW: 0, gap: 4 }, [
                  label(title, "card", { truncate: true }),
                  row({ align: "center", gap: 8 }, [
                    label(link.displayKey, "meta"),
                    state
                      ? label(state.name, "meta", {
                          color: state.category === "open" ? "status-success" : "text-weaker",
                        })
                      : null,
                    commentCount > 0
                      ? row({ align: "center", gap: 4 }, [
                          icon("comment", "icon-weak", 13),
                          label(String(commentCount), "meta"),
                        ])
                      : null,
                  ]),
                ]),
                toolbarActions([
                  iconButton({
                    key: "linked-open-issue-" + link.key,
                    symbol: "open-file",
                    title: "Open in browser",
                    onPress: () => openInBrowser(link.url),
                  }),
                  iconButton({
                    key: "linked-unlink-issue-" + link.key,
                    symbol: "close",
                    title: "Unlink issue",
                    onPress: () => unlinkIssue(link),
                  }),
                ]),
              ],
              { height: 54 },
            );
          }),
          pullRequests.length
            ? label("Pull requests", "section", {
                px: 10,
                pt: issues.length ? 20 : 8,
                pb: 8,
              })
            : null,
          ...pullRequests.map((link) => {
            const fetched = prDetails.get(link.url)?.detail;
            const title = fetched?.title ?? link.snapshot?.title ?? "Pull request #" + link.number;
            const state = fetched?.state ?? link.snapshot?.state ?? "open";
            const isDraft = fetched?.isDraft ?? link.snapshot?.isDraft ?? false;
            const stateText = prStateLabel(state, isDraft);
            return item(
              "linked-pr-" + link.number,
              title,
              false,
              () => openInBrowser(link.url),
              [
                col({ w: 18, h: 38, pt: 2 }, [icon("pull-request", prStateColor(state, isDraft))]),
                col({ grow: 1, minW: 0, gap: 4 }, [
                  label(title, "card", { truncate: true }),
                  row({ align: "center", gap: 8 }, [
                    label(link.repository + "  #" + link.number, "meta", { truncate: true }),
                    stateText
                      ? label(stateText, "meta", { color: prStateColor(state, isDraft) })
                      : null,
                  ]),
                ]),
                toolbarActions([
                  iconButton({
                    key: "linked-unlink-pr-" + link.number,
                    symbol: "close",
                    title: "Unlink pull request",
                    onPress: () => unlinkPr(link),
                  }),
                ]),
              ],
              { height: 54 },
            );
          }),
        ]),
        footer,
      ]);
    },
  };
}

module.exports = fixtureView;
module.exports.session = liveSession;
