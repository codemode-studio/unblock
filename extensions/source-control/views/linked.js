const { modal } = require("@rune/ui");
const {
  anchored,
  avatar,
  box,
  button,
  col,
  feedback,
  hideOnHover,
  icon,
  iconButton,
  item,
  label,
  menu,
  menuItem,
  radius,
  row,
  toolbarLayout,
  textField,
} = require("./view");
const { empty, divider, folderFor, itemTab } = require("./review-items");
const issueView = require("./issue");
const rpc = require("./rpc");

const {
  pullOf,
  sameUrl,
  issueSymbol,
  issueColor,
  pullColor,
  trackerIcon,
  ago,
  nameOf,
  detailFor,
  remember,
} = issueView;

const sorts = [
  { id: "updated", title: "Recently updated" },
  { id: "linked", title: "Recently linked" },
  { id: "number", title: "Number" },
];
const fixtureViews = new Map();

const time = (iso) => (iso ? Date.parse(iso) || 0 : 0);
const numberOf = (entry) => entry.number ?? Number(/\d+/.exec(entry.key ?? "")?.[0] ?? 0);

function sorted(list, sort) {
  const by =
    sort === "number"
      ? numberOf
      : sort === "linked"
        ? (entry) => time(entry.linkedAt)
        : (entry) => time(entry.updatedAt ?? entry.linkedAt);
  return list.toSorted((a, b) => by(b) - by(a));
}

function pullIdentity(link) {
  const where = pullOf(link.url);
  const host = link.host ?? where?.host ?? "github.com";
  const repository = link.repository ?? where?.repository ?? "";
  const number = link.number ?? where?.number;
  return (host + "/" + repository + "#" + number).toLowerCase();
}

function rowKeys(list, base, scope) {
  const seen = new Set();
  return list.map((entry) => {
    let key = base(entry);
    if (seen.has(key)) key += "-" + (scope(entry) ?? "").replace(/[^\w.-]+/g, "-");
    seen.add(key);
    return key;
  });
}

function tabOf(entry) {
  return entry.kind === "issue"
    ? itemTab("issue", {
        url: entry.url,
        key: entry.key,
        displayKey: entry.displayKey,
        title: entry.title,
        state: entry.state?.category,
        repository: entry.scope,
        host: entry.host,
        source: entry.source,
        projectId: entry.projectId,
      })
    : itemTab("pull-request", {
        url: entry.url,
        number: entry.number,
        viaIssue: entry.viaIssue,
        title: entry.title,
        state: entry.state,
        repository: entry.repository,
        host: entry.host,
        source: entry.source,
        projectId: entry.projectId,
      });
}

function hover(status, actions) {
  return row(
    { shrink: false, minW: 2 * 24 + toolbarLayout.gap, h: 36, align: "center", justify: "end" },
    [
      hideOnHover([status]),
      row(
        {
          pin: { left: 0, right: 0, top: 0, bottom: 0 },
          align: "center",
          justify: "end",
          gap: toolbarLayout.gap,
          hoverTransition: 0.075,
          revealOnHover: true,
        },
        actions,
      ),
    ],
  );
}

function entryRow(entry, rowKey, context) {
  const pull = entry.kind === "pull-request";
  const prefix = pull ? "pr" : "issue";
  const narrow = context.width < 420;
  const symbol = pull
    ? entry.state === "merged"
      ? "merge"
      : "pull-request"
    : issueSymbol(entry.state);
  const color = pull ? pullColor(entry.state, entry.isDraft) : issueColor(entry.state);
  const reference = pull ? "#" + entry.number : entry.displayKey;
  const changes = pull && entry.additions != null && entry.deletions != null;
  const status = col({ align: "end", gap: 2 }, [
    changes
      ? row({ gap: 4, align: "center" }, [
          label("+" + entry.additions, "reference", { color: "status-success" }),
          label("−" + entry.deletions, "reference", { color: "status-danger" }),
        ])
      : null,
    entry.updatedAt ? label(ago(entry.updatedAt, context.now), "meta") : null,
  ]);
  const actions = [
    iconButton({
      key: "linked-open-" + prefix + "-" + rowKey,
      symbol: "open-file",
      title: "Open in browser",
      size: 24,
      onPress: () => context.open({ kind: "browser", url: entry.url }),
    }),
    context.unlink && entry.linked
      ? iconButton({
          key: "linked-unlink-" + prefix + "-" + rowKey,
          symbol: "close",
          title: pull ? "Unlink pull request" : "Unlink issue",
          size: 24,
          onPress: () => context.unlink(entry),
        })
      : null,
  ];
  return item(
    "linked-" + prefix + "-" + rowKey,
    entry.title,
    false,
    () => context.open(context.target?.(entry) ?? tabOf(entry)),
    [
      col({ w: 16, h: 36, pt: 2, shrink: false }, [icon(symbol, color, 15, "info")]),
      col({ grow: 1, minW: 0, gap: 3 }, [
        row({ w: "full", gap: 6, align: "center", minW: 0 }, [
          label(reference, "reference", { shrink: false }),
          label(entry.title, "control", { color: "text-strong", minW: 0, truncate: true }),
        ]),
        row({ w: "full", gap: 6, align: "center", minW: 0 }, [
          entry.author ? avatar(entry.author, "violet", 14) : null,
          entry.author ? label(entry.author, "meta", { color: "text-weak", shrink: false }) : null,
          pull ? null : icon(trackerIcon(entry.tracker), "icon-weak", 12),
          label(pull ? entry.repository : entry.scope, pull ? "reference" : "meta", {
            minW: 0,
            truncate: true,
          }),
          pull && !narrow && entry.head
            ? label(entry.head + " → " + entry.base, "reference", { minW: 0, truncate: true })
            : null,
        ]),
      ]),
      hover(status, actions),
    ],
    { height: 40 },
  );
}

function sortControl(state) {
  const trigger = button({
    key: "linked-sort",
    title: "Sort",
    symbol: "sort",
    showTitle: true,
    compact: true,
    quiet: true,
    selected: state.sortOpen,
    onPress: () => {
      state.sortOpen = true;
    },
  });
  if (!state.sortOpen) return trigger;
  const dismiss = () => {
    state.sortOpen = false;
  };
  return row({ shrink: false }, [
    trigger,
    anchored({ anchor: "linked-sort", side: "bottom", align: "end", gap: 4, onDismiss: dismiss }, [
      menu(
        { key: "linked-sort-menu", label: "Sort linked items", width: 200 },
        sorts.map((each) =>
          menuItem({
            key: "linked-sort-" + each.id,
            title: each.title,
            marked: state.sort === each.id,
            onPress: () => {
              dismiss();
              state.sort = each.id;
            },
          }),
        ),
      ),
    ]),
  ]);
}

function groups(issues, pulls, state, context) {
  const sortedIssues = sorted(issues, state.sort);
  const sortedPulls = sorted(pulls, state.sort);
  const issueKeys = rowKeys(
    sortedIssues,
    (entry) => entry.key,
    (entry) => entry.scope,
  );
  const pullKeys = rowKeys(
    sortedPulls,
    (entry) => String(entry.number),
    (entry) => entry.repository,
  );
  const header = (title, sortable) =>
    row({ w: "full", h: 28, pl: 10, pr: 2, align: "center", shrink: false }, [
      label(title, "section", { grow: 1 }),
      sortable ? sortControl(state) : null,
    ]);
  return col(
    { key: "linked-list", w: "full", grow: 1, minH: 0, scrollY: true, px: 6, py: 6, gap: 2 },
    [
      sortedIssues.length ? header("Issues", !sortedPulls.length) : null,
      ...sortedIssues.map((entry, index) => entryRow(entry, issueKeys[index], context)),
      sortedIssues.length && sortedPulls.length
        ? box({ w: "full", pt: 6, pb: 2, px: 4, shrink: false }, [divider()])
        : null,
      sortedPulls.length ? header("Pull requests", true) : null,
      ...sortedPulls.map((entry, index) => entryRow(entry, pullKeys[index], context)),
    ],
  );
}

function summary(issues, pulls, syncedAt, now) {
  const entries = [...issues, ...pulls];
  const linked = entries.filter((entry) => entry.linked).length;
  const open = entries.filter(
    (entry) =>
      entry.linked &&
      (entry.kind === "issue" ? entry.state?.category === "open" : entry.state === "open"),
  ).length;
  return [linked + " linked", open + " open", syncedAt ? "synced " + ago(syncedAt, now) : null]
    .filter(Boolean)
    .join(" · ");
}

function pullEntry(pull, linked) {
  return {
    kind: "pull-request",
    url: pull.url,
    number: pull.number,
    repository: pull.repository ?? pullOf(pull.url)?.repository,
    host: pullOf(pull.url)?.host,
    title: pull.title,
    state: pull.state,
    isDraft: pull.isDraft,
    author: nameOf(pull.author),
    head: pull.headBranch,
    base: pull.baseBranch,
    additions: pull.additions,
    deletions: pull.deletions,
    updatedAt: pull.updatedAt,
    linked,
  };
}

function fixtureView(input) {
  const { issues, related, request, primary } = input.review;
  const now = input.now ?? new Date().toISOString();
  let state = fixtureViews.get(input.threadId);
  if (!state) fixtureViews.set(input.threadId, (state = { sort: "updated", sortOpen: false }));
  const issueEntries = issues.map((issue) => ({
    kind: "issue",
    url: issue.url,
    key: issue.key,
    displayKey: issue.displayKey,
    title: issue.title,
    state: issue.state,
    author: nameOf(issue.author),
    tracker: issue.tracker,
    scope: issue.scope,
    host: issue.host,
    updatedAt: issue.updatedAt,
    linked: true,
    issue,
  }));
  const pullEntries = [
    ...(primary && request ? [pullEntry(request, true)] : []),
    ...related.map((pull) => pullEntry(pull, false)),
  ];
  if (!issueEntries.length && !pullEntries.length) return empty("link", "No linked items");
  const context = {
    now,
    width: input.width ?? 520,
    open: (target) => input.open(target),
    target: (entry) =>
      entry.kind === "pull-request" && primary && sameUrl(entry.url, request?.url)
        ? "pull-request"
        : null,
    unlink: (entry) =>
      entry.kind === "issue"
        ? input.review.setIssueLinked(entry.issue, false)
        : input.review.unlink(),
  };
  return col({ key: "linked-view", w: "full", grow: 1, minH: 0 }, [
    groups(issueEntries, pullEntries, state, context),
    divider(),
    row({ w: "full", h: 40, px: 12, align: "center", shrink: false }, [
      label(summary(issueEntries, pullEntries, null, now), "meta", { grow: 1, truncate: true }),
    ]),
  ]);
}

function linkPlan(value) {
  if (/\/(?:pull|pulls|merge_requests)\/\d+/i.test(value)) return ["pr"];
  if (/^#?\d+$/.test(value)) return ["issue", "pr"];
  return ["issue"];
}

function liveSession({ threadId, cwd: initialCwd }, call, open) {
  let cwd = initialCwd;
  const handlers = new Map();
  const issueReads = new Map();
  const pullReads = new Map();
  const unlinks = new Set();
  const state = { sort: "updated", sortOpen: false };
  let linking = false;
  let linkDraft = "";
  let linkKey = null;
  let linkError = null;
  let actionError = null;
  let formRevision = 0;
  let syncedAt = null;

  function invoke(command, input, done) {
    const id = call("command.invoke", command, input);
    handlers.set(id, done);
    return id;
  }

  function readIssue(link, folder, force) {
    const existing = issueReads.get(link.url);
    if (!folder || (!force && existing?.folder === folder)) return;
    const id = invoke(
      "source-control.issue",
      { folder, issue: link.url || link.key },
      (result, error) => {
        if (issueReads.get(link.url)?.pending !== id) return;
        if (error || !sameUrl(result?.url, link.url)) {
          issueReads.set(link.url, {
            folder,
            pending: null,
            error: error ? rpc.reason(error, "Could not load the issue.") : "Mismatched issue.",
          });
          return;
        }
        remember(folder, result);
        issueReads.set(link.url, { folder, pending: null, error: null });
        syncedAt = new Date().toISOString();
      },
    );
    issueReads.set(link.url, { folder, pending: id });
  }

  function readPull(entry, folder, force) {
    const cached = pullReads.get(entry.identity);
    const existing = cached?.folder === folder ? cached : null;
    if (!folder || !entry.number || (!force && existing)) return;
    const id = invoke(
      "source-control.read",
      { folder, number: entry.number, url: entry.url, viaIssue: entry.viaIssue },
      (result, error) => {
        if (pullReads.get(entry.identity)?.pending !== id) return;
        const matches = !error && (!entry.url || sameUrl(result?.url, entry.url));
        pullReads.set(entry.identity, {
          folder,
          pending: null,
          detail: matches ? result : existing?.detail,
          error: matches ? null : rpc.reason(error, "Mismatched pull request."),
        });
        if (matches) syncedAt = new Date().toISOString();
      },
    );
    pullReads.set(entry.identity, { detail: existing?.detail, folder, pending: id });
  }

  function collect(thread, projects) {
    const folderOf = (link) => folderFor(link.projectId, { projects, thread }, cwd);
    const issues = [];
    const seenIssues = new Set();
    for (const link of thread?.issues ?? []) {
      const identity = (link.url ?? link.host + "/" + link.scope + "#" + link.key).toLowerCase();
      if (seenIssues.has(identity)) continue;
      seenIssues.add(identity);
      const folder = folderOf(link);
      const detail = detailFor(folder, link.url);
      issues.push({
        kind: "issue",
        identity,
        link,
        folder,
        projectId: link.projectId,
        url: link.url,
        key: link.key,
        displayKey: link.displayKey,
        title: detail?.title ?? link.title,
        state: detail?.state ?? null,
        author: nameOf(detail?.author),
        tracker: link.tracker,
        scope: link.scope,
        host: link.host,
        updatedAt: detail?.updatedAt,
        linkedAt: link.linkedAt,
        source: link.source,
        linked: true,
        detail,
      });
    }

    const pulls = [];
    const seen = new Set();
    for (const link of thread?.pullRequests ?? []) {
      if (link.source === "stack-dismissed") seen.add(pullIdentity(link));
    }
    const add = (link, extra) => {
      const identity = pullIdentity(link);
      if (seen.has(identity)) return;
      seen.add(identity);
      const where = pullOf(link.url);
      const cached = pullReads.get(identity);
      const read = cached?.folder === extra.folder ? cached?.detail : undefined;
      const snapshot = link.snapshot;
      const source = read ?? snapshot ?? link;
      pulls.push({
        kind: "pull-request",
        identity,
        projectId: link.projectId,
        url: link.url,
        number: link.number ?? where?.number,
        repository: link.repository ?? where?.repository,
        host: link.host ?? where?.host,
        title: source.title ?? link.title ?? "Pull request #" + (link.number ?? where?.number),
        state: source.state ?? link.state,
        isDraft: source.isDraft ?? link.isDraft ?? false,
        author: nameOf(source.author),
        head: source.headBranch,
        base: source.baseBranch,
        additions: source.additions,
        deletions: source.deletions,
        updatedAt: source.updatedAt ?? undefined,
        linkedAt: link.linkedAt,
        source: link.source,
        syncedAt: snapshot?.syncedAt,
        needsRead: snapshot?.additions == null || snapshot?.author === undefined,
        ...extra,
      });
    };
    for (const link of thread?.pullRequests ?? []) {
      if (link.source !== "stack-dismissed") add(link, { linked: true, folder: folderOf(link) });
    }
    const legacy = thread?.linkedPullRequest;
    if (legacy) add({ ...legacy, source: "manual" }, { linked: true, folder: cwd });
    for (const entry of issues) {
      for (const pull of entry.detail?.linkedPullRequests ?? []) {
        const where = pullOf(pull.url);
        const repository = pull.repository ?? where?.repository;
        const own = repository && repository.toLowerCase() === entry.scope?.toLowerCase();
        add(
          { ...pull, repository, number: pull.number ?? where?.number, host: where?.host },
          {
            linked: false,
            source: "issue",
            projectId: entry.projectId,
            folder: entry.folder,
            viaIssue: own ? undefined : entry.url,
          },
        );
      }
    }
    return { issues, pulls };
  }

  function refresh(issues, pulls) {
    for (const entry of issues) readIssue(entry.link, entry.folder, true);
    for (const entry of pulls) readPull(entry, entry.folder, true);
  }

  function startLink() {
    linking = true;
    linkError = null;
    formRevision++;
  }

  function cancelLink() {
    if (linkKey) return;
    linking = false;
    linkDraft = "";
    linkError = null;
  }

  function submitLink(raw) {
    if (linkKey) return;
    const value = (raw ?? linkDraft).trim();
    if (!value) return;
    linkDraft = value;
    linkError = null;
    const steps = linkPlan(value);
    const attempt = (index, firstError) => {
      const kind = steps[index];
      const id = invoke(
        kind === "pr" ? "threads.linkPullRequest" : "threads.linkIssue",
        kind === "pr" ? { threadId, pullRequest: value } : { threadId, issue: value },
        (_, error) => {
          if (linkKey !== id) return;
          if (!error) {
            linkKey = null;
            linking = false;
            linkDraft = "";
            linkError = null;
            return;
          }
          if (index + 1 < steps.length) {
            attempt(index + 1, firstError ?? error);
            return;
          }
          linkKey = null;
          linkError = rpc.reason(
            firstError ?? error,
            "Could not link item. Check the reference and try again.",
          );
        },
      );
      linkKey = id;
    };
    attempt(0, null);
  }

  function unlink(entry) {
    const identity = entry.identity;
    if (unlinks.has(identity)) return;
    unlinks.add(identity);
    actionError = null;
    const issue = entry.kind === "issue";
    invoke(
      issue ? "threads.unlinkIssue" : "threads.unlinkPullRequest",
      issue
        ? { threadId, issue: entry.url || entry.key }
        : { threadId, pullRequest: entry.url || String(entry.number) },
      (_, error) => {
        unlinks.delete(identity);
        if (error) actionError = rpc.reason(error, "Could not unlink item.");
      },
    );
  }

  function linkModal() {
    return modal(
      {
        key: "linked-modal",
        focusReturn: "linked-add",
        onDismiss: linkKey ? undefined : cancelLink,
      },
      [
        box(
          {
            key: "linked-form-" + formRevision,
            role: "dialog",
            label: "Link item",
            w: 440,
            fill: "surface-floating",
            radius: radius.panel,
            shadow: "overlay",
          },
          [
            col({ w: "full", radius: radius.panel, clip: true }, [
              col({ w: "full", px: 20, pt: 18, pb: 20, gap: 14 }, [
                row({ w: "full", align: "start", gap: 12 }, [
                  col({ grow: 1, minW: 0, gap: 4 }, [
                    label("Link item", "title", { size: 17, lineHeight: 22 }),
                    label("Paste a URL or reference from any connected tracker.", "control", {
                      color: "text-weak",
                    }),
                  ]),
                  iconButton({
                    key: "linked-close",
                    title: "Close",
                    symbol: "close",
                    size: 26,
                    color: "icon-weak",
                    onPress: linkKey ? undefined : cancelLink,
                  }),
                ]),
                col({ w: "full", gap: 6 }, [
                  row(
                    {
                      w: "full",
                      h: 36,
                      px: 10,
                      gap: 8,
                      align: "center",
                      fill: "bg-base",
                      shadow: "input",
                      border: linkError ? "status-danger" : "border-base",
                      borderWidth: 1,
                      radius: radius.lg,
                      clip: true,
                    },
                    [
                      icon("link", linkError ? "status-danger" : "icon-weak", 14),
                      col({ grow: 1, minW: 0 }, [
                        textField({
                          id: "linked-input",
                          name: "Item URL or reference",
                          mono: true,
                          placeholder: "URL, #42, or MON-42",
                          autoFocus: true,
                          transient: true,
                          keepText: true,
                          maxLines: 1,
                          initial: linkDraft,
                          onChange: ({ text }) => {
                            linkDraft = text;
                            linkError = null;
                          },
                          onSubmit: ({ text }) => submitLink(text),
                          onEscape: linkKey ? undefined : cancelLink,
                        }),
                      ]),
                    ],
                  ),
                  linkError
                    ? row(
                        {
                          key: "linked-error",
                          role: "alert",
                          label: linkError,
                          w: "full",
                          align: "center",
                          gap: 6,
                          pt: 2,
                        },
                        [
                          icon("failed", "status-danger", 13),
                          label(linkError, "meta", {
                            color: "status-danger",
                            grow: 1,
                            minW: 0,
                            wrap: true,
                          }),
                        ],
                      )
                    : null,
                ]),
              ]),
              divider(),
              row(
                {
                  w: "full",
                  px: 20,
                  py: 12,
                  fill: "bg-base",
                  align: "center",
                  justify: "end",
                  gap: 8,
                },
                [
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
                ],
              ),
            ]),
          ],
        ),
      ],
    );
  }

  function errorRow() {
    return actionError
      ? box({ w: "full", px: 12, py: 8, shrink: false }, [
          feedback("linked-error", actionError, {
            dismiss: () => {
              actionError = null;
            },
          }),
        ])
      : null;
  }

  return {
    threadId,
    receive(frame) {
      const done = handlers.get(frame.id);
      if (!done) return false;
      handlers.delete(frame.id);
      done(frame.result, frame.error);
      return true;
    },
    render(input) {
      cwd = input.cwd ?? cwd;
      const now = new Date().toISOString();
      const { issues, pulls } = collect(input.thread, input.projects);
      for (const entry of issues) readIssue(entry.link, entry.folder, false);
      for (const entry of pulls) if (entry.needsRead) readPull(entry, entry.folder, false);

      if (!issues.length && !pulls.length) {
        return col({ key: "linked-view", w: "full", grow: 1, minH: 0 }, [
          errorRow(),
          empty(
            "link",
            "No linked items",
            button({
              key: "linked-empty-add",
              title: "Link item",
              symbol: "plus",
              showTitle: true,
              compact: true,
              onPress: () => startLink(),
            }),
          ),
          linking ? linkModal() : null,
        ]);
      }

      const failedIssue = issues.find(
        (entry) =>
          issueReads.get(entry.url)?.error && issueReads.get(entry.url)?.folder === entry.folder,
      );
      const failedPull = pulls.find(
        (entry) =>
          pullReads.get(entry.identity)?.error &&
          pullReads.get(entry.identity)?.folder === entry.folder,
      );
      const problem = failedIssue
        ? issueReads.get(failedIssue.url).error
        : failedPull
          ? pullReads.get(failedPull.identity).error
          : null;
      const latest = pulls
        .map((entry) => entry.syncedAt)
        .concat(syncedAt)
        .filter(Boolean)
        .toSorted()
        .at(-1);
      const context = {
        now,
        width: input.width ?? 520,
        open,
        unlink: (entry) => unlink(entry),
      };
      return col({ key: "linked-view", w: "full", grow: 1, minH: 0 }, [
        errorRow(),
        problem && !actionError
          ? box({ w: "full", px: 12, py: 8, shrink: false }, [
              feedback("linked-read-error", problem, {
                action: button({
                  key: "linked-read-retry",
                  title: "Retry",
                  compact: true,
                  onPress: () =>
                    failedIssue
                      ? readIssue(failedIssue.link, failedIssue.folder, true)
                      : readPull(failedPull, failedPull.folder, true),
                }),
              }),
            ])
          : null,
        groups(issues, pulls, state, context),
        divider(),
        row(
          {
            key: "linked-footer",
            w: "full",
            h: 40,
            pl: 12,
            pr: 8,
            align: "center",
            gap: 4,
            shrink: false,
          },
          [
            label(summary(issues, pulls, latest, now), "meta", {
              grow: 1,
              minW: 0,
              truncate: true,
            }),
            iconButton({
              key: "linked-refresh",
              symbol: "reload",
              title: "Refresh linked items",
              size: 28,
              onPress: () => refresh(issues, pulls),
            }),
            button({
              key: "linked-add",
              title: "Link item",
              symbol: "plus",
              showTitle: true,
              compact: true,
              quiet: true,
              onPress: () => startLink(),
            }),
          ],
        ),
        linking ? linkModal() : null,
      ]);
    },
  };
}

module.exports = fixtureView;
module.exports.session = liveSession;
module.exports.receiveComment = issueView.receiveComment;
module.exports.offline = issueView.offline;
