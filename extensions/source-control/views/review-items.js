const {
  box,
  button,
  col,
  icon,
  label,
  radius,
  avatar,
  markdown: richText,
  row,
} = require("./view");

function attach(input, key, item) {
  const existing = input.comments.findIndex((comment) => comment.url === item.url);
  const added = existing >= 0;
  return button({
    key,
    title: added ? "Remove from composer" : "Add to composer",
    symbol: input.width < 448 ? "attach" : undefined,
    selected: added,
    compact: true,
    onPress: () => {
      if (added) input.comments.splice(existing, 1);
      else input.comments.push(item);
    },
  });
}

function age(iso, nowIso) {
  const elapsed = (nowIso ? Date.parse(nowIso) : Date.now()) - Date.parse(iso);
  if (!Number.isFinite(elapsed)) return "";
  if (elapsed < 60000) return "Now";
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function folderFor(projectId, input, cwd) {
  if (!projectId) return cwd;
  const project = input.projects?.find((each) => each.id === projectId);
  return project?.workspaceRoot ?? (input.thread?.projectId === projectId ? cwd : undefined);
}

function repositoryOf(url) {
  const found = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:pull|pulls|merge_requests|issues)\/\d+/.exec(
    url ?? "",
  );
  return found ? found[1] : null;
}

function hostOf(url) {
  const found = /^https?:\/\/([^/]+)\//.exec(url ?? "");
  return found ? found[1].toLowerCase() : null;
}

function sameRepository(a, b) {
  const repo = repositoryOf(a);
  return !!repo && hostOf(a) === hostOf(b) && repo.toLowerCase() === repositoryOf(b)?.toLowerCase();
}

function itemTab(kind, item) {
  const { url, key, displayKey, title, repository, host, state, source, viaIssue, projectId } =
    item;
  const number =
    item.number ??
    (Number(/\/(?:pull|pulls|merge_requests|issues)\/(\d+)/.exec(url)?.[1]) || undefined);
  return {
    kind,
    id: (kind === "issue" ? "issue-" : "request-") + url,
    title: displayKey || (number ? "#" + number : key || title),
    url,
    link: { title, number, key, displayKey, repository, host, state, source, viaIssue, projectId },
  };
}

function linkTarget(href) {
  const found =
    /^(https?:\/\/([a-z0-9.-]+(?::\d+)?)\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*))\/?(?:[?#].*)?$/i.exec(
      href,
    );
  if (!found) return { kind: "browser", url: href };
  const [, url, host, repository, kind, number] = found;
  return itemTab(kind === "issues" ? "issue" : "pull-request", {
    url,
    host,
    repository,
    number: Number(number),
    key: number,
    displayKey: "#" + number,
  });
}

function markdown(key, text, width, open) {
  if (!text) return null;
  return richText({
    id: "review-" + key,
    text,
    selectable: true,
    webOnly: true,
    onLink: open ? ({ href }) => open(linkTarget(href)) : undefined,
    maxWidth: width == null ? undefined : Math.max(1, width),
  });
}

function note(comment, now, width, open) {
  const author =
    typeof comment.author === "string"
      ? comment.author
      : comment.author?.login || comment.author?.name || "Unknown";
  const key = comment.id || comment.url || author + "-" + comment.createdAt;
  const verdict =
    comment.reviewState === "APPROVED"
      ? label("Approved", "meta", { color: "status-success", shrink: false })
      : comment.reviewState === "CHANGES_REQUESTED"
        ? label("Changes requested", "meta", { color: "status-danger", shrink: false })
        : null;
  return col(
    {
      key,
      w: "full",
      shrink: false,
      clip: true,
      radius: radius.lg,
      border: "border-base",
      borderWidth: 0.5,
    },
    [
      row({ w: "full", h: 34, px: 12, gap: 7, align: "center", fill: "bg-weak" }, [
        avatar(author, "violet", 16),
        label(author, "control", { color: "text-strong", weight: 500, minW: 0, truncate: true }),
        label(age(comment.createdAt, now), "meta", { shrink: false }),
        verdict,
      ]),
      comment.body
        ? col({ w: "full", pad: 12 }, [
            markdown(key, comment.body, width == null ? undefined : width - 26, open),
          ])
        : null,
    ],
  );
}

function empty(symbol, title, action) {
  return col({ w: "full", grow: 1, minH: 0, gap: 12, center: true }, [
    icon(symbol, "icon-weak", 22),
    label(title, "body"),
    action,
  ]);
}

function divider() {
  return box({ w: "full", h: 1, shrink: false, fill: "border-weak" });
}

module.exports = {
  age,
  attach,
  divider,
  empty,
  folderFor,
  hostOf,
  repositoryOf,
  sameRepository,
  itemTab,
  markdown,
  note,
};
