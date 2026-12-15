const { box, col, row, label, icon, button, iconButton, item, toolbarActions } = require("./view");
const { note, empty, divider } = require("./review-items");
const reviewActions = require("./review-actions");
const buildIssue = require("./build-issue");
const selected = new Map();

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
      icon(issue.tracker, "icon-base", 15),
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

module.exports = (input) => {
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
          col({ w: 18, h: 38, pt: 2 }, [icon(issue.tracker, "icon-base", 16)]),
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
};
