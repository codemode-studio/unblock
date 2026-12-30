const {
  afterFrame,
  anchored,
  avatar,
  box,
  button,
  chip: sharedChip,
  col,
  control,
  copyText,
  divider,
  dragHandle,
  feedback,
  hoverActions,
  icon,
  iconButton,
  input: textInput,
  label,
  layer,
  menu,
  menuDivider,
  menuItem,
  menuItems,
  pageHeader,
  radius,
  row,
  rowPace,
  selection,
  splitButton,
  tabRadius,
  tile,
  toolbarActions,
  toolbarLayout,
  tooltip,
  track,
  virtualRows,
  windowDrag,
  emptyState,
} = require("./view");
const onlyPage = require("@unblock/onlyPage");
const { ask: askSnooze, snoozeItems } = require("./snooze");
const { clock } = require("./time");
const avatars = require("./avatars");
const issueView = require("./issue");
const pullRequestSession = require("./pull-request-live");
const { hostOf, itemTab, repositoryOf, sameRepository } = require("./review-items");

const sourceNames = {
  github: "GitHub",
  gitlab: "GitLab",
  linear: "Linear",
  jira: "Jira",
};

const accessDisplay = {
  "approval-required": { title: "Ask for approval", symbol: "ask" },
  "auto-accept-edits": { title: "Accept edits", symbol: "accept-edits" },
  auto: { title: "Approve for me", symbol: "access" },
  "full-access": { title: "Full access", symbol: "full-access", warning: true },
};

const emptyStates = {
  sources: {
    symbol: "inbox",
    title: "No inbox sources",
    detail: "Add an extension that brings in pull requests or issues.",
    key: "inbox-browse-extensions",
    button: "Browse extensions",
    action: (_ctx, openExtensions) => openExtensions,
  },
  projects: {
    symbol: "folder",
    title: "No projects yet",
    detail: "The inbox follows the repositories of your projects.",
    key: "inbox-add-project",
    button: "Add project",
    action: (ctx) => ctx.openAddProject && (() => ctx.openAddProject("inbox-add-project")),
  },
};

const PAGE = 50;
const LIST_WIDTH = 440;
const MIN_LIST_WIDTH = 320;
const MIN_DETAIL_WIDTH = 400;
const STATE_BADGE = 20;
const ROW_GAP = 1;
const ROW_HEIGHT = 56 + 2 * ROW_GAP;
const LIST_TOP = 96;
const SPLIT_HANDLE_WIDTH = 9;

function scopeOf(key) {
  if (key === "all") return {};
  if (key === "github") return { source: "source-control", account: "github.com" };
  if (key === "gitlab") return { source: "source-control", account: "gitlab.com" };
  return { source: key };
}

function viewOf(inbox) {
  return inbox.views[inbox.source] ?? {};
}

function chosenFilters(inbox) {
  const chosen = {};
  for (const filter of inbox.choices?.filters ?? []) {
    const value = viewOf(inbox).filters?.[filter.id];
    if (value !== undefined && value !== filter.default) chosen[filter.id] = value;
  }
  return chosen;
}

function chosenSort(inbox) {
  const sorts = inbox.choices?.sorts ?? [];
  const sort = viewOf(inbox).sort;
  return sorts.some((each) => each.id === sort) ? sort : sorts[0]?.id;
}

function inboxStatus(inbox) {
  return chosenFilters(inbox).status ?? "active";
}

function narrowedBy(inbox) {
  const input = scopeOf(inbox.source);
  const filters = chosenFilters(inbox);
  if (Object.keys(filters).length) input.filters = filters;
  const query = inbox.query?.trim();
  if (query) input.query = query;
  return input;
}

function listInput(inbox) {
  const input = { limit: inbox.most, ...narrowedBy(inbox) };
  const sort = chosenSort(inbox);
  if (sort && sort !== inbox.choices.sorts[0].id) input.sort = sort;
  return input;
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function sourceKey({ source, account }) {
  if (source !== "source-control") return source;
  const host = account?.split("/")[0];
  return host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : source;
}

function sourceGlyph(item) {
  const key = sourceKey(item);
  return Object.hasOwn(sourceNames, key)
    ? key
    : item.kind === "pull_request"
      ? "pull-request"
      : "comment";
}

function sourceTitle(item) {
  const key = sourceKey(item);
  const account =
    key === item.source ? item.account : item.account.slice(item.account.indexOf("/") + 1);
  return (
    (sourceNames[key] ?? (key === "source-control" ? "Source control" : key)) +
    (account ? " · " + account : "")
  );
}

function formatAge(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (minutes < 1) return "Now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  if (minutes < 2880) return "Yesterday";
  return Math.floor(minutes / 1440) + "d";
}

function formatUpdated(iso) {
  const age = formatAge(iso);
  if (!age) return null;
  if (age === "Now") return "Updated just now";
  if (age === "Yesterday") return "Updated yesterday";
  return "Updated " + age + " ago";
}

function formatWake(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const now = new Date();
  const time = clock(date);
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return time;
  }
  return months[date.getMonth()] + " " + date.getDate() + " " + time;
}

function wakeOf(item) {
  return item.snoozedUntil && !item.doneAt ? formatWake(item.snoozedUntil) : "";
}

function stateInfo(item) {
  if (item.kind === "pull_request") {
    if (item.state === "merged") {
      return { symbol: "merge", text: "Merged", color: "text-interactive" };
    }
    if (item.state === "closed") {
      return { symbol: "pull-request", text: "Closed", color: "status-danger" };
    }
    if (item.state === "draft") {
      return { symbol: "pull-request", text: "Draft", color: "text-weak" };
    }
    return { symbol: "pull-request", text: "Open", color: "status-success" };
  }
  if (item.state === "closed") {
    return { symbol: "issue-closed", text: "Closed", color: "text-interactive" };
  }
  if (item.state === "draft") {
    return { symbol: "issue", text: "Draft", color: "text-weak" };
  }
  return { symbol: "issue", text: "Open", color: "status-success" };
}

const kindNames = { pull_request: "pull request", issue: "issue" };

const reasonSymbols = { review_requested: "eye", assigned: "account", mentioned: "at" };

const checkStates = {
  passing: { symbol: "passed", text: "Checks passing", color: "status-success" },
  failing: { symbol: "failed", text: "Checks failing", color: "status-danger" },
  pending: { symbol: "waiting", text: "Checks running", color: "text-weaker" },
};

const lineCount = (count) =>
  count < 10000 ? String(count).replace(/\B(?=(\d{3})+$)/g, ",") : Math.round(count / 1000) + "k";

function chip(text) {
  return sharedChip({ text, tone: "subtle" });
}

const toolbarH = toolbarLayout.size;
const toolbarTabH = toolbarH - 2 * track.pad;

function propertyRow(key, symbol, name, children) {
  return row({ key, w: "full", h: 26, align: "center", gap: 8, shrink: false }, [
    icon(symbol, "icon-weak", 13),
    label(name, "meta", { w: 84, shrink: false }),
    ...children,
  ]);
}

function filterValueTitle(filter, value) {
  if (value === undefined) return "All";
  return filter.values.find((each) => each.value === value)?.title ?? value;
}

function sourceItemTab(item) {
  if (
    !item ||
    item.source !== "source-control" ||
    !item.url ||
    (item.kind !== "pull_request" && item.kind !== "issue")
  ) {
    return null;
  }
  const kind = item.kind === "issue" ? "issue" : "pull-request";
  const repository = item.repository ?? repositoryOf(item.url);
  const host = hostOf(item.url) ?? item.account?.split("/")[0];
  const key = item.number != null ? String(item.number) : undefined;
  return itemTab(kind, {
    url: item.url,
    number: item.number,
    key,
    displayKey: key ? "#" + key : item.ref,
    title: item.title,
    state: item.state,
    repository,
    host,
    projectId: item.project,
    author: item.author?.login,
    updatedAt: item.updatedAt,
    labels: item.labels,
    checks: item.checks,
    review: item.review,
    commentCount: item.commentCount,
  });
}

function createView({
  inbox,
  ctx,
  invoke,
  call,
  interrupt,
  enabled,
  openExternal,
  fetchInbox,
  listInbox,
  loadMoreInbox,
  runInboxAction,
  pickModel,
  defaultWorkspace,
  defaultAccessMode,
  accessOptions,
  reasonLabels,
  activateThread,
  openExtensions,
  openSourceControl,
}) {
  let openMenu = null;
  let filterSub = null;
  let hideId = null;
  let menuItemId = null;
  let dragStart;
  let visible = false;
  const pace = rowPace({ first: 3, next: 10, height: ROW_HEIGHT });
  let listDrawn = false;
  let onePane = false;
  let reading = false;
  let detailSession = null;
  let detailAnswers = 0;
  let detailItemId = null;
  let detached = 0;
  let detailStack = [];
  let cachedProjectsKey = null;
  let cachedProjects = [];
  let rowVersionSeq = 0;
  let versioned = { items: null, versions: new Map() };

  function versionsFor(items) {
    if (versioned.items === items) return versioned.versions;
    const versions = new Map();
    for (const entry of items) {
      const last = versioned.versions.get(entry.id);
      const same =
        last?.entry === entry ||
        (last?.drawn && JSON.stringify(last.entry) === JSON.stringify(entry));
      versions.set(entry.id, same ? last : { entry, drawn: false, version: ++rowVersionSeq * 8 });
    }
    versioned = { items, versions };
    return versions;
  }

  function act(command, input, meta = null) {
    if (runInboxAction) runInboxAction(command, input, meta);
    else inbox.actionKey = invoke(command, input);
  }

  function updateRow({ url, title, updatedAt, additions, deletions }, state) {
    inbox.items = inbox.items.map((entry) =>
      issueView.sameUrl(entry.url, url)
        ? {
            ...entry,
            title,
            state,
            updatedAt,
            ...(additions == null || deletions == null ? {} : { additions, deletions }),
          }
        : entry,
    );
  }

  function detachSession() {
    if (!detailSession) return;
    detailSession.session.detach();
    detailSession = null;
    detached++;
  }

  function activeIssueSession() {
    return visible && detailSession?.kind === "issue" ? detailSession.session : null;
  }

  function projectList() {
    const a = ctx.projectById;
    const b = ctx.projects;
    const key = (a?.size ?? 0) + ":" + (b?.size ?? 0) + ":" + [...(b?.keys?.() ?? [])].join(",");
    if (cachedProjectsKey === key) return cachedProjects;
    const map = new Map();
    for (const project of a?.values?.() ?? []) {
      if (project?.id) map.set(project.id, project);
    }
    for (const project of b?.values?.() ?? []) {
      if (project?.id) map.set(project.id, project);
    }
    cachedProjectsKey = key;
    cachedProjects = [...map.values()];
    return cachedProjects;
  }

  function resolveFolder(projectId) {
    if (!projectId || ctx.projectsReady === false) return null;
    const project = ctx.projects.get(projectId) ?? ctx.projectById?.get(projectId);
    return project?.workspaceRoot ?? null;
  }

  function folderForUrl(url) {
    const repository = repositoryOf(url)?.toLowerCase();
    const host = hostOf(url);
    if (!repository) return null;
    for (const item of inbox.items ?? []) {
      if (item.source !== "source-control" || !item.project) continue;
      const itemRepo = (item.repository ?? repositoryOf(item.url))?.toLowerCase();
      const itemHost = hostOf(item.url) ?? item.account?.split("/")[0]?.toLowerCase();
      if (itemRepo === repository && (!itemHost || !host || itemHost === host)) {
        const folder = resolveFolder(item.project);
        if (folder) return { cwd: folder, projectId: item.project };
      }
    }
    return null;
  }

  function rootDetail(selected) {
    const tab = sourceItemTab(selected);
    if (!tab) return null;
    const cwd = resolveFolder(selected.project);
    if (!cwd) return null;
    return { tab, cwd };
  }

  function canShowLiveDetail() {
    return !!ctx.connected && !!call && (!enabled || enabled("source-control"));
  }

  function ensureDetailSession(entry) {
    if (!entry || !visible || !canShowLiveDetail()) {
      detachSession();
      return null;
    }
    const key = entry.tab.id + "\n" + entry.cwd;
    if (detailSession?.key === key) return detailSession;
    detachSession();
    const factory = entry.tab.kind === "issue" ? issueView.session : pullRequestSession;
    detailSession = {
      key,
      id: entry.tab.id,
      kind: entry.tab.kind,
      cwd: entry.cwd,
      session: factory({ threadId: null, cwd: entry.cwd, tab: entry.tab }, call, interrupt),
    };
    return detailSession;
  }

  function popDetail() {
    if (!detailStack.length) return;
    detailStack = detailStack.slice(0, -1);
    detachSession();
  }

  function openFrom(origin, root) {
    return (target) => {
      if (!target || typeof target !== "object") return;
      if (target.kind === "browser") {
        if (target.url) openExternal?.(target.url);
        return;
      }
      if ((target.kind === "issue" || target.kind === "pull-request") && target.url) {
        if (root && target.kind === root.tab.kind && issueView.sameUrl(target.url, root.tab.url)) {
          detailStack = [];
          detachSession();
          return;
        }
        const sameRepo = sameRepository(target.url, origin.tab.url);
        const match = !sameRepo ? folderForUrl(target.url) : null;
        let cwd = null;
        if (sameRepo && !origin.tab.link?.viaIssue) {
          cwd = origin.cwd;
          if (target.link) target.link.projectId = origin.tab.link?.projectId;
        } else if (match) {
          cwd = match.cwd;
          if (target.link?.viaIssue) delete target.link.viaIssue;
          if (target.link) target.link.projectId = match.projectId;
        } else if (target.link?.viaIssue) {
          cwd = origin.cwd;
          if (target.link) target.link.projectId = origin.tab.link?.projectId;
        } else {
          openExternal?.(target.url);
          return;
        }
        if (
          detailStack.length &&
          detailStack.at(-1).tab.id === target.id &&
          detailStack.at(-1).cwd === cwd
        ) {
          return;
        }
        detailStack = [...detailStack.slice(-11), { tab: target, cwd }];
        detachSession();
      }
    };
  }

  function receive(frame) {
    if (
      avatars.receive(frame) ||
      issueView.receiveComment(frame, activeIssueSession()) ||
      pullRequestSession.receivePost(frame)
    ) {
      detailAnswers++;
      return true;
    }
    if (!detailSession?.session.receive(frame)) return false;
    detailAnswers++;
    return true;
  }

  function disconnect() {
    openMenu = null;
    filterSub = null;
    detachSession();
    avatars.offline();
    issueView.offline();
    pullRequestSession.offline();
  }

  function hide() {
    visible = false;
    pace.reset();
    listDrawn = false;
    reading = false;
    openMenu = null;
    filterSub = null;
    detachSession();
  }

  function choose(change) {
    const view = viewOf(inbox);
    inbox.views = { ...inbox.views, [inbox.source]: change(view) };
    inbox.pendingLink = null;
    openMenu = null;
    filterSub = null;
    listInbox();
    onlyPage();
  }

  function workspaceFor(item) {
    return inbox.workspace ?? defaultWorkspace?.(item?.project) ?? "folder";
  }

  function accessFor(item) {
    return inbox.accessMode ?? defaultAccessMode?.(item?.project) ?? "approval-required";
  }

  function startThread(item, model) {
    if (!ctx.connected || !model) return;
    openMenu = null;
    inbox.error = null;
    inbox.pendingLink = null;
    inbox.startItem = item;
    inbox.follow = true;
    inbox.startKey = invoke("inbox.startThread", {
      id: item.id,
      ...(item.project ? { project: item.project } : {}),
      modelSelection: model,
      accessMode: accessFor(item),
      workspace: workspaceFor(item),
    });
  }

  function sourceChoices() {
    const seen = new Map();
    const register = (entry) => {
      const id = sourceKey(entry);
      if (!id || seen.has(id)) return;
      seen.set(id, {
        key: id,
        title: sourceNames[id] ?? (id === "source-control" ? "Source control" : id),
        symbol: Object.hasOwn(sourceNames, id) ? id : "inbox",
      });
    };
    for (const source of inbox.sources ?? []) register(source);
    let last;
    for (const entry of inbox.items ?? []) {
      if (entry.source !== last?.source || entry.account !== last.account) register(entry);
      last = entry;
    }
    return [...seen.values()];
  }

  function sourceTabs(sources) {
    const tabs = [{ key: "all", title: "All" }, ...sources];
    return row(
      {
        ...track,
        key: "inbox-filter",
        role: "radiogroup",
        label: "Inbox sources",
        h: toolbarH,
        gap: 2,
        align: "center",
        shrink: false,
      },
      [
        ...tabs.map((tab) => {
          const selected = inbox.source === tab.key;
          const count = tab.key === "all" ? inbox.allCount : null;
          const node = row(
            {
              key: "inbox-source-" + tab.key,
              role: "radio",
              label: tab.title,
              selected,
              focusable: true,
              h: toolbarTabH,
              px: 10,
              gap: 5,
              center: true,
              shrink: false,
              radius: tabRadius(),
              hover: selected ? undefined : "surface-hover",
              press: "surface-press",
              hoverTransition: 0.075,
              onPress: () => {
                if (inbox.source === tab.key) return;
                openMenu = null;
                inbox.source = tab.key;
                inbox.pendingLink = null;
                fetchInbox();
              },
            },
            [
              selection("inbox-filter", selected),
              tab.symbol
                ? icon(
                    tab.symbol,
                    selected ? "icon-strong" : "icon-base",
                    12,
                    "grid",
                    undefined,
                    selected,
                  )
                : null,
              label(tab.title, "control", {
                color: selected ? "text-strong" : "text-weak",
                weight: 500,
              }),
              count !== null
                ? label(String(count), "meta", {
                    size: 11,
                    lineHeight: 14,
                    color: "text-weaker",
                    tabular: true,
                  })
                : null,
            ],
          );
          return selected ? layer(-1, node) : node;
        }),
        openExtensions
          ? iconButton({
              key: "inbox-add-source",
              title: "Add inbox source",
              symbol: "plus",
              size: toolbarTabH,
              iconSize: 12,
              color: "text-weaker",
              corner: tabRadius(),
              onPress: () => {
                openMenu = null;
                openExtensions();
              },
            })
          : null,
      ],
    );
  }

  function headerButton({ key, title, symbol, menu: name, count }) {
    return tooltip({ text: title, side: "bottom" }, [
      row(
        {
          key,
          role: "button",
          label: title,
          focusable: true,
          onPress: () => {
            filterSub = null;
            openMenu = openMenu === name ? null : name;
            onlyPage();
          },
          ...control,
          h: toolbarH,
          px: onePane ? 7 : 10,
          gap: 6,
          shrink: false,
          fill: openMenu === name ? "surface-press" : "surface-hover",
          hover: "surface-2",
          press: "surface-press",
        },
        [
          icon(symbol, "icon-base", 13),
          onePane ? null : label(title, "control", { color: "text-strong", weight: 500 }),
          count
            ? label(String(count), "meta", {
                key: key + "-count",
                size: 11,
                lineHeight: 14,
                color: "text-weaker",
                tabular: true,
              })
            : null,
        ],
      ),
    ]);
  }

  function sortMenu() {
    if (openMenu !== "sort") return null;
    const current = chosenSort(inbox);
    return anchored(
      {
        anchor: "inbox-sort",
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openMenu = null;
        },
        focusReturn: "inbox-sort",
      },
      [
        menu(
          { key: "inbox-sort-menu", width: 220, label: "Sort" },
          (inbox.choices?.sorts ?? []).map((sort, index) =>
            menuItem({
              key: "inbox-sort-" + sort.id,
              symbol: sort.icon ?? "sort",
              title: sort.title,
              marked: sort.id === current,
              autoFocus: index === 0,
              onPress: () => {
                if (sort.id === current) {
                  openMenu = null;
                  return;
                }
                choose((view) => ({ ...view, sort: sort.id }));
              },
            }),
          ),
        ),
      ],
    );
  }

  function filtersMenu() {
    if (openMenu !== "filters") return null;
    const filters = inbox.choices?.filters ?? [];
    const chosen = chosenFilters(inbox);
    const option = menuItems(filterSub, (next) => {
      filterSub = next;
      onlyPage();
    });
    const rows = [];
    filters.forEach((filter, index) => {
      if (index > 0 && filter.default === undefined && filters[index - 1].default !== undefined) {
        rows.push(menuDivider());
      }
      rows.push(
        option({
          key: "inbox-filter-" + filter.id,
          symbol: filter.icon ?? "filter",
          title: filter.title,
          submenu: filter.id,
          trailing: [
            label(filterValueTitle(filter, chosen[filter.id] ?? filter.default), "meta", {
              shrink: false,
            }),
          ],
        }),
      );
    });
    return anchored(
      {
        anchor: "inbox-filters",
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openMenu = null;
          filterSub = null;
        },
        focusReturn: "inbox-filters",
      },
      [menu({ key: "inbox-filters-menu", width: 240, label: "Filters" }, rows)],
    );
  }

  function filterSubmenu() {
    if (openMenu !== "filters" || !filterSub) return null;
    const filter = inbox.choices?.filters.find((each) => each.id === filterSub);
    if (!filter) return null;
    const current = chosenFilters(inbox)[filter.id] ?? filter.default;
    const counts = filter.id === "status" && inbox.loaded ? inbox.counts : null;
    const values = [
      ...(filter.default === undefined ? [{ value: undefined, title: "All" }] : []),
      ...filter.values,
    ];
    return anchored(
      {
        anchor: "inbox-filter-" + filter.id,
        side: "right",
        align: "start",
        gap: 4,
        onClose: () => (filterSub = null),
      },
      [
        menu(
          { key: "inbox-filter-" + filter.id + "-menu", width: 220, label: filter.title },
          values.map((entry, index) =>
            menuItem({
              key: "inbox-filter-" + filter.id + "-" + (entry.value ?? "all"),
              title: entry.title,
              marked: entry.value === current,
              autoFocus: index === 0,
              trailing:
                typeof counts?.[entry.value] === "number"
                  ? [label(String(counts[entry.value]), "meta", { color: "text-weaker" })]
                  : [],
              onPress: () => {
                if (entry.value === current) {
                  openMenu = null;
                  filterSub = null;
                  return;
                }
                choose((view) => {
                  const next = { ...view.filters };
                  if (entry.value === undefined) delete next[filter.id];
                  else next[filter.id] = entry.value;
                  return { ...view, filters: next };
                });
              },
            }),
          ),
        ),
      ],
    );
  }

  const pictureOf = (item) =>
    ctx.connected ? avatars.pictureAt(call, item.author?.avatarUrl) : undefined;

  function rowLead(item, selected) {
    const state = stateInfo(item);
    const glyph = (size) =>
      tooltip({ text: state.text + " " + kindNames[item.kind] }, [
        icon(state.symbol, state.color, size),
      ]);
    if (!item.author) return row({ w: 32, h: 32, center: true, shrink: false }, [glyph(20)]);
    return box({ w: 32, h: 32, shrink: false }, [
      avatar(item.author.login, "violet", 32, { src: pictureOf(item) }),
      row(
        {
          key: "inbox-item-state-" + item.id,
          pin: { right: -6, bottom: -5 },
          w: STATE_BADGE,
          h: STATE_BADGE,
          center: true,
          radius: STATE_BADGE / 2,
          fill: selected ? "surface-1" : "bg-base",
        },
        [
          selected
            ? null
            : box({
                pin: { left: 0, right: 0, top: 0, bottom: 0 },
                radius: STATE_BADGE / 2,
                fill: "surface-hover",
                revealOnHover: true,
                hoverTransition: 0.075,
              }),
          glyph(14),
        ],
      ),
    ]);
  }

  function rowFacts(item) {
    const wake = wakeOf(item);
    const reason = reasonSymbols[item.reason];
    const checks = checkStates[item.checks];
    return row({ gap: 8, align: "center", shrink: false }, [
      wake
        ? row({ align: "center", gap: 4, shrink: false }, [
            icon("snoozed", "icon-weak", 11),
            label(wake, "meta", { size: 11, lineHeight: 14 }),
          ])
        : null,
      item.threadId
        ? tooltip({ text: "In a thread" }, [icon("comment", "text-interactive", 13)])
        : null,
      reason ? tooltip({ text: reasonLabels[item.reason] }, [icon(reason, "text-weak", 14)]) : null,
      item.additions != null && item.deletions != null
        ? row({ gap: 4, align: "center", shrink: false }, [
            label("+" + lineCount(item.additions), "reference", { color: "status-success" }),
            label("−" + lineCount(item.deletions), "reference", { color: "status-danger" }),
          ])
        : null,
      checks ? tooltip({ text: checks.text }, [icon(checks.symbol, checks.color, 14)]) : null,
    ]);
  }

  function inboxRow(item, selected) {
    const numbered = item.repository && item.number != null;
    const unseen = !item.seenAt && !item.doneAt;
    const muted = !unseen && !selected;
    const age = formatAge(item.updatedAt);

    return row(
      {
        role: "button",
        label: item.ref + " " + item.title,
        selected,
        focusable: true,
        w: "full",
        h: ROW_HEIGHT - 2 * ROW_GAP,
        px: 12,
        gap: 12,
        align: "center",
        shrink: false,
        radius: radius.lg,
        fill: selected ? "surface-1" : undefined,
        shadow: selected ? "raised" : undefined,
        hover: selected ? undefined : "surface-hover",
        press: "surface-press",
        hoverGroup: true,
        hoverTransition: 0.075,
        onPress: () => {
          openMenu = null;
          if (inbox.selectedId !== item.id || detailStack.length) {
            detailStack = [];
            detachSession();
          }
          inbox.selectedId = item.id;
          if (!item.seenAt && ctx.connected) invoke("inbox.markSeen", { ids: [item.id] });
          reading = true;
          inbox.pendingLink = null;
          inbox.error = null;
        },
      },
      [
        rowLead(item, selected),
        col({ grow: 1, minW: 0, gap: 4 }, [
          row({ w: "full", h: 18, align: "center", gap: 8 }, [
            label(item.title, "control", {
              size: 13,
              lineHeight: 18,
              weight: 500,
              color: muted ? "text-weak" : "text-strong",
              truncate: true,
              grow: 1,
              minW: 0,
            }),
            hoverActions(
              [
                unseen
                  ? tooltip({ text: "Unread" }, [
                      box({
                        key: "inbox-item-unread-" + item.id,
                        w: 6,
                        h: 6,
                        radius: 3,
                        fill: "text-interactive",
                        shrink: false,
                      }),
                    ])
                  : null,
                age
                  ? label(age, "meta", { size: 11, lineHeight: 14, shrink: false, tabular: true })
                  : null,
              ],
              (held) => rowActions(item, held),
              hideMenuOpen(item),
              item.doneAt || item.snoozedUntil ? 22 : 48,
            ),
          ]),
          row({ w: "full", h: 16, align: "center", gap: 8 }, [
            row({ grow: 1, minW: 0, gap: 6, align: "center" }, [
              item.author
                ? label(item.author.login, "meta", { color: "text-weak", minW: 0, truncate: true })
                : null,
              tooltip({ text: [item.repository, sourceTitle(item)].filter(Boolean).join(" · ") }, [
                label(numbered ? item.repository.split("/").at(-1) : item.ref, "meta", {
                  minW: 0,
                  truncate: true,
                }),
              ]),
              numbered ? label("#" + item.number, "reference", { shrink: false }) : null,
            ]),
            rowFacts(item),
          ]),
        ]),
      ],
    );
  }

  const working = () => !!inbox.actionKey || !!inbox.startKey || !!inbox.linkRetryKey;

  const hideMenuOpen = (item) => openMenu === "hide" && hideId === item.id;

  function rowActions(item, held) {
    const rowButton = ({ key, title, symbol, pressed, run }) =>
      iconButton({
        key: key + "-" + item.id,
        title,
        symbol,
        pressed,
        size: 22,
        iconSize: 14,
        onPress: () => {
          if (ctx.connected && !working()) run();
        },
      });
    const ids = [item.id];
    if (item.doneAt || item.snoozedUntil)
      return [
        rowButton({
          key: "inbox-show",
          title: "Show in inbox",
          symbol: "eye",
          run: () => act("inbox.reopen", { ids }, { clearUndo: true }),
        }),
      ];
    return [
      item.seenAt
        ? rowButton({
            key: "inbox-mark-unread",
            title: "Mark as unread",
            symbol: "unread",
            run: () => act("inbox.markUnread", { ids }),
          })
        : rowButton({
            key: "inbox-mark-seen",
            title: "Mark as read",
            symbol: "check",
            run: () => act("inbox.markSeen", { ids }),
          }),
      rowButton({
        key: "inbox-hide",
        title: "Hide",
        symbol: "eye-off",
        pressed: held,
        run: () => {
          hideId = item.id;
          openMenu = held ? null : "hide";
        },
      }),
    ];
  }

  function hideMenu(busy) {
    const item = openMenu === "hide" && inbox.items.find(({ id }) => id === hideId);
    if (!item) return null;
    const anchor = "inbox-hide-" + item.id;
    const hideItem = (command, input) => {
      openMenu = null;
      act(command, { ids: [item.id], ...input }, { undoLabel: "Hid " + item.ref });
    };
    const hideUntil = (until) => hideItem("inbox.snooze", { until });
    return anchored(
      {
        anchor,
        side: "bottom",
        align: "end",
        gap: 4,
        focusReturn: anchor,
        onDismiss: () => {
          openMenu = null;
        },
      },
      [
        menu({ key: "inbox-hide-menu", label: "Hide", width: 230 }, [
          menuItem({
            key: "inbox-hide-until-changed",
            title: "Until it changes",
            height: 30,
            autoFocus: true,
            disabled: !ctx.connected || busy,
            onPress: () => hideItem("inbox.markDone"),
          }),
          menuDivider(),
          ...snoozeItems("inbox-hide-until-", {
            now: Date.now,
            options: ctx.preferences["threads.snoozePresets"],
            height: 30,
            disabled: !ctx.connected || busy,
            snooze: hideUntil,
            custom() {
              openMenu = null;
              askSnooze({ focusReturn: anchor, snooze: hideUntil });
            },
          }),
        ]),
      ],
    );
  }

  function openThreadAction(item) {
    return {
      key: "inbox-open-thread",
      title: "Open thread",
      symbol: "comment",
      onPress: () => activateThread(item.threadId),
    };
  }

  function startThreadAction(item, model, busy) {
    return {
      key: "inbox-start-thread",
      title: "Start thread",
      symbol: "comment",
      disabled: !ctx.connected || busy || !model,
      detail: model ? undefined : "No available agent model.",
      onPress: () => startThread(item, model),
    };
  }

  function detailActions(item, model, busy) {
    const start = startThreadAction(item, model, busy);
    const open = item.threadId ? openThreadAction(item) : null;
    if (item.kind === "pull_request") return { items: open ? [open, start] : [start] };
    if (open)
      return {
        primary: button({ ...open, showTitle: true, compact: true, primary: true }),
        items: [start],
      };
    const { detail: reason, ...face } = start;
    return {
      primary: splitButton({
        ...face,
        primary: true,
        reason,
        options: "Start thread options",
        open: openMenu === "start",
        onOptions: () => {
          openMenu = openMenu === "start" ? null : "start";
        },
      }),
    };
  }

  function renderMenus(selected, actions) {
    if (!selected || !openMenu) return null;

    if (openMenu === "start") {
      const currentWorkspace = workspaceFor(selected);
      const currentAccess = accessFor(selected);
      return anchored(
        {
          anchor: "inbox-start-thread-split",
          side: "bottom",
          align: "end",
          gap: 4,
          focusReturn: "inbox-start-thread-options",
          onDismiss: () => {
            openMenu = null;
          },
        },
        [
          menu({ key: "inbox-start-menu", label: "Start thread options", width: 230 }, [
            menuItem({
              key: "inbox-workspace-folder",
              symbol: "folder",
              title: "Current checkout",
              marked: currentWorkspace === "folder",
              height: 30,
              autoFocus: true,
              onPress: () => {
                inbox.workspace = "folder";
                openMenu = null;
              },
            }),
            menuItem({
              key: "inbox-workspace-worktree",
              symbol: "branch",
              title: "New worktree",
              marked: currentWorkspace === "worktree",
              height: 30,
              onPress: () => {
                inbox.workspace = "worktree";
                openMenu = null;
              },
            }),
            menuDivider(),
            ...accessOptions.map((option) => {
              const meta = accessDisplay[option.key] ?? { title: option.title, symbol: "access" };
              return menuItem({
                key: "inbox-access-" + option.key,
                symbol: meta.symbol,
                title: meta.title,
                warning: !!meta.warning,
                marked: currentAccess === option.key,
                height: 30,
                onPress: () => {
                  inbox.accessMode = option.key;
                  openMenu = null;
                },
              });
            }),
          ]),
        ],
      );
    }

    if (openMenu === "more") {
      const copyActions = [
        selected.url
          ? copyText({ text: selected.url }, [
              menuItem({
                key: "inbox-menu-copy-url",
                symbol: "link",
                title: "Copy link",
                height: 30,
                onPress: () => {
                  openMenu = null;
                },
              }),
            ])
          : null,
        selected.ref
          ? copyText({ text: selected.ref }, [
              menuItem({
                key: "inbox-menu-copy-ref",
                symbol: "copy",
                title: "Copy reference",
                height: 30,
                onPress: () => {
                  openMenu = null;
                },
              }),
            ])
          : null,
      ].filter(Boolean);

      return anchored(
        {
          anchor: "inbox-more",
          side: "bottom",
          align: "end",
          gap: 4,
          focusReturn: "inbox-more",
          onDismiss: () => {
            openMenu = null;
          },
        },
        [
          menu({ key: "inbox-more-menu", label: "More actions", width: 210 }, [
            ...(actions.items ?? []).map((item) =>
              menuItem({
                ...item,
                height: item.detail ? undefined : 30,
                onPress: () => {
                  openMenu = null;
                  item.onPress();
                },
              }),
            ),
            actions.items && copyActions.length ? menuDivider() : null,
            ...copyActions,
          ]),
        ],
      );
    }

    return null;
  }

  function renderLinkRecovery(selected) {
    if (inbox.pendingLink?.itemId !== selected.id) return null;
    return box({ w: "full", px: 24, pt: 12, pb: 4, shrink: false }, [
      col(
        {
          key: "inbox-link-recovery",
          w: "full",
          pad: 12,
          gap: 8,
          radius: radius.panel,
          fill: "surface-1",
          shadow: "raised",
        },
        [
          label("Thread created, but linking failed.", "control", {
            color: "status-warning",
            weight: 500,
          }),
          label(inbox.pendingLink.error, "meta", { color: "text-weak", wrap: true }),
          row({ w: "full", gap: toolbarLayout.gap }, [
            button({
              key: "inbox-retry-link",
              title: "Retry link",
              compact: true,
              primary: true,
              disabled: !ctx.connected || !!inbox.linkRetryKey,
              onPress: () => {
                const pending = inbox.pendingLink;
                const command =
                  pending.kind === "issue" ? "threads.linkIssue" : "threads.linkPullRequest";
                const payload =
                  pending.kind === "issue"
                    ? { threadId: pending.threadId, issue: pending.url }
                    : { threadId: pending.threadId, pullRequest: pending.url };
                inbox.follow = true;
                inbox.linkRetryKey = invoke(command, payload);
              },
            }),
            button({
              key: "inbox-open-linked",
              title: "Open thread",
              compact: true,
              onPress: () => {
                const targetId = inbox.pendingLink.threadId;
                inbox.pendingLink = null;
                activateThread(targetId);
              },
            }),
          ]),
        ],
      ),
    ]);
  }

  function renderDetail(selected, model, busy, detailWidth, detailHeight) {
    if (!selected) {
      detachSession();
      return row({ key: "inbox-detail", grow: 1, minW: 0, h: "full" }, []);
    }

    const state = stateInfo(selected);
    const reason = reasonLabels[selected.reason] ?? selected.reason;
    const updated = formatUpdated(selected.updatedAt);
    const project = selected.project ? ctx.projects.get(selected.project) : null;
    const linkedThread = selected.threadId ? ctx.threads.get(selected.threadId) : null;
    const currentAccess = accessFor(selected);
    const currentWorkspace = workspaceFor(selected);
    const accessMeta = accessDisplay[currentAccess] ?? { title: currentAccess };
    const workspaceTitle = currentWorkspace === "worktree" ? "New worktree" : "Current checkout";
    const unseen = !selected.seenAt && !selected.doneAt;
    const actions = detailActions(selected, model, busy);
    const backToList = onePane
      ? () => {
          openMenu = null;
          reading = false;
        }
      : undefined;
    const wake = wakeOf(selected);

    const detailToolbar = () =>
      row(
        {
          key: "inbox-detail-toolbar",
          w: "full",
          align: "center",
          gap: 8,
          pl: onePane ? 12 : 24,
          pr: 16,
          pt: 14,
          shrink: false,
        },
        [
          onePane
            ? iconButton({
                key: "inbox-back",
                title: "Back to the list",
                symbol: "left",
                onPress: backToList,
              })
            : null,
          tooltip({ text: sourceTitle(selected), side: "bottom" }, [
            icon(sourceGlyph(selected), "icon-strong", 14),
          ]),
          row({ align: "center", gap: 4, minW: 0, shrink: true }, [
            onePane && selected.number != null
              ? null
              : label(selected.repository || selected.ref, "reference", {
                  color: "text-weak",
                  truncate: true,
                  minW: 0,
                }),
            selected.repository && selected.number != null
              ? label("#" + selected.number, "reference", {
                  color: "text-interactive",
                  shrink: false,
                })
              : null,
          ]),
          box({ grow: 1, minW: 8 }),
          toolbarActions([
            actions.primary,
            iconButton({
              key: "inbox-more",
              title: "More actions",
              symbol: "more",
              size: 28,
              iconSize: 15,
              pressed: openMenu === "more",
              onPress: () => {
                openMenu = openMenu === "more" ? null : "more";
              },
            }),
          ]),
        ],
      );

    const linkRecovery = renderLinkRecovery(selected);

    if (detailStack.length && ctx.projectsReady !== false) {
      const roots = new Set(
        projectList()
          .map((each) => each.workspaceRoot)
          .filter(Boolean),
      );
      detailStack = detailStack.filter((entry) => roots.has(entry.cwd));
    }

    const root = rootDetail(selected);
    if (root && canShowLiveDetail()) {
      const current = detailStack.length ? detailStack.at(-1) : root;
      const live = ensureDetailSession(current);
      if (live) {
        const liveNode = live.session.render(
          {
            threadId: null,
            cwd: current.cwd,
            tab: current.tab,
            connected: ctx.connected,
            width: detailWidth,
            height: detailHeight,
            projects: projectList(),
            standalone: true,
            onIssueUpdated: (issue) =>
              updateRow(issue, issue.state?.category === "closed" ? "closed" : "open"),
            onPullRequestUpdated: (pull) =>
              updateRow(pull, pull.state === "open" && pull.isDraft ? "draft" : pull.state),
            back: detailStack.length ? popDetail : backToList,
            actions: detailStack.length ? undefined : actions,
          },
          openFrom(current, root),
        );
        return col({ key: "inbox-detail", grow: 1, minW: 0, h: "full", minH: 0 }, [
          linkRecovery,
          col({ key: "inbox-detail-live-" + current.tab.id, w: "full", grow: 1, minH: 0 }, [
            liveNode,
          ]),
        ]);
      }
    }

    detachSession();

    if (!ctx.connected && detailStack.length) {
      const current = detailStack.at(-1);
      return col({ key: "inbox-detail", grow: 1, minW: 0, h: "full", minH: 0 }, [
        detailToolbar(),
        linkRecovery,
        divider(),
        col({ key: "inbox-detail-offline", w: "full", grow: 1, center: true, gap: 10, px: 24 }, [
          icon(current.tab.kind === "issue" ? "issue" : "pull-request", "icon-weak", 22),
          label(current.tab.link?.title ?? current.tab.title, "body", {
            maxW: Math.max(200, detailWidth - 48),
            truncate: true,
          }),
          label("Offline", "meta"),
          row({ align: "center", gap: 8 }, [
            button({
              key: "inbox-detail-back",
              title: "Back",
              symbol: "left",
              showTitle: true,
              compact: true,
              onPress: popDetail,
            }),
            openExternal && current.tab.url
              ? button({
                  key: "inbox-detail-external",
                  title: "Open in browser",
                  symbol: "open-file",
                  showTitle: true,
                  compact: true,
                  onPress: () => openExternal(current.tab.url),
                })
              : null,
          ]),
        ]),
      ]);
    }

    return col({ key: "inbox-detail", grow: 1, minW: 0, h: "full", minH: 0 }, [
      detailToolbar(),
      col({ w: "full", grow: 1, minH: 0, scrollY: true, pb: 24 }, [
        col({ key: "inbox-detail-head", w: "full", gap: 10, px: 24, pt: 14, shrink: false }, [
          label(selected.title, "title", { wrap: true, selectable: true }),
          row({ w: "full", align: "center", gap: 8 }, [
            row({ align: "center", gap: 5, shrink: false }, [
              icon(state.symbol, state.color, 13),
              label(state.text, "meta", { color: state.color, weight: 500 }),
            ]),
            updated ? label(updated, "meta", { color: "text-weak", shrink: false }) : null,
            !ctx.connected
              ? label("Offline", "meta", { color: "text-weaker", shrink: false })
              : null,
            wake
              ? label("Hidden until " + wake, "meta", { color: "text-weak", shrink: false })
              : null,
            selected.doneAt ? label("Hidden", "meta", { color: "text-weak", shrink: false }) : null,
            selected.goneAt
              ? label("No longer active upstream", "meta", {
                  color: "status-warning",
                  shrink: false,
                })
              : null,
          ]),
        ]),
        col({ key: "inbox-detail-properties", w: "full", gap: 2, px: 24, pt: 14, shrink: false }, [
          propertyRow("inbox-prop-source", sourceGlyph(selected), "Source", [
            label(sourceTitle(selected), "meta", { color: "text-strong", truncate: true, minW: 0 }),
          ]),
          project
            ? propertyRow("inbox-prop-project", "folder", "Project", [
                tile(project, 16),
                label(project.title, "meta", { color: "text-strong", truncate: true, minW: 0 }),
              ])
            : propertyRow("inbox-prop-repository", "folder", "Repository", [
                label(selected.repository, "reference", {
                  color: "text-weak",
                  truncate: true,
                  minW: 0,
                }),
              ]),
          propertyRow("inbox-prop-reason", "details", "Reason", [
            chip(reason),
            label(unseen ? "Unread" : "Read", "meta", {
              color: unseen ? "text-interactive" : "text-weaker",
              shrink: false,
            }),
          ]),
          propertyRow("inbox-prop-threads", "comment", "Threads", [
            selected.threadId
              ? row(
                  {
                    key: "inbox-prop-open-thread",
                    role: "button",
                    label: linkedThread?.title ?? "Open thread",
                    focusable: true,
                    h: 22,
                    px: 6,
                    gap: 5,
                    align: "center",
                    radius: radius.lg,
                    hover: "surface-hover",
                    press: "surface-press",
                    onPress: () => activateThread(selected.threadId),
                  },
                  [
                    icon("comment", "text-interactive", 12),
                    label(linkedThread?.title ?? "Open linked thread", "meta", {
                      color: "text-interactive",
                      weight: 500,
                      truncate: true,
                      minW: 0,
                    }),
                  ],
                )
              : label("None", "meta"),
          ]),
          propertyRow("inbox-prop-start", "branch", "New thread", [
            label(workspaceTitle, "meta", { color: "text-weak", shrink: false }),
            label("·", "meta", { shrink: false }),
            row({ align: "center", gap: 4, shrink: false }, [
              accessMeta.symbol
                ? icon(accessMeta.symbol, accessMeta.warning ? "status-warning" : "icon-weak", 12)
                : null,
              label(accessMeta.title, "meta", {
                color: accessMeta.warning ? "status-warning" : "text-weak",
                shrink: false,
              }),
            ]),
            !model
              ? label("No available agent model.", "meta", {
                  color: "status-warning",
                  truncate: true,
                  minW: 0,
                })
              : null,
          ]),
        ]),
        selected.source === "source-control" && selected.url && openExternal
          ? row({ w: "full", px: 24, pt: 14, shrink: false }, [
              button({
                key: "inbox-detail-external",
                title: "Open in browser",
                symbol: "open-file",
                showTitle: true,
                compact: true,
                onPress: () => openExternal(selected.url),
              }),
            ])
          : null,
        linkRecovery,
      ]),
    ]);
  }

  function renderInbox(chrome) {
    visible = true;
    const sources = sourceChoices();
    const visibleItems = inbox.items;
    const canLoadMore = ctx.connected && !inbox.listKey;
    const selected =
      visibleItems.find((entry) => entry.id === inbox.selectedId) ?? visibleItems[0] ?? null;
    if (!selected || selected.id !== menuItemId) {
      if (openMenu !== "sort" && openMenu !== "filters" && openMenu !== "hide") openMenu = null;
      menuItemId = selected?.id ?? null;
    }
    if ((selected?.id ?? null) !== detailItemId) {
      detailItemId = selected?.id ?? null;
      detailStack = [];
      detachSession();
    }
    pace.begin(listDrawn);
    const model = selected ? pickModel(selected.project) : null;
    const sourceErrors = [];
    for (const source of inbox.sources) {
      if (source.error) {
        sourceErrors.push({
          key: "inbox-source-error-" + source.id,
          text: sourceTitle(source) + " · " + source.error,
        });
      }
      if (Array.isArray(source.unread)) {
        for (const issue of source.unread) {
          sourceErrors.push({
            key: "inbox-source-unread-" + source.id + "-" + issue.repository,
            text: sourceTitle(source) + " · " + issue.repository + " · " + (issue.error ?? ""),
          });
        }
      }
    }
    const lastReadAt = inbox.sources
      .map((s) => s.readAt)
      .filter(Boolean)
      .toSorted()
      .at(-1);
    const lastSyncText = lastReadAt ? formatAge(lastReadAt) : null;
    const busy = working();
    const filterCount = Object.keys(chosenFilters(inbox)).length;
    const hasQuery = !!inbox.query?.trim();
    const versions = versionsFor(visibleItems);
    const pictures = new Set(visibleItems.filter(pictureOf).map(({ id }) => id));
    const itemVersion = (id) =>
      versions.get(id).version +
      (id === selected?.id ? 1 : 0) +
      (hideMenuOpen({ id }) ? 2 : 0) +
      (pictures.has(id) ? 4 : 0);
    const registered = inbox.choices?.sources;
    let empty =
      !inbox.loaded || visibleItems.length || filterCount > 0 || hasQuery
        ? null
        : registered?.length === 0
          ? emptyStates.sources
          : ctx.projects.size === 0
            ? emptyStates.projects
            : null;
    const unreadable =
      !visibleItems.length && inbox.sources.length > 0 && inbox.sources.every(({ error }) => error)
        ? inbox.sources[0]
        : null;
    if (!empty && unreadable && filterCount === 0 && !hasQuery)
      empty = {
        symbol: "inbox",
        title: "Can’t read " + (sourceNames[sourceKey(unreadable)] ?? sourceTitle(unreadable)),
        detail: unreadable.error,
        key: "inbox-read-again",
        button: "Try again",
        action: () => (canLoadMore ? fetchInbox : undefined),
        settings: unreadable.source === "source-control",
      };
    const narrowed = filterCount > 0 || hasQuery;
    const listedNone =
      !empty && inbox.loaded && !visibleItems.length && inbox.listedNarrowed === narrowed;
    const caughtUp = listedNone && !narrowed;
    const noneMatch = listedNone && narrowed;
    const emptyAction = empty?.action(ctx, openExtensions);
    if (empty) detachSession();

    const sidebarHidden = (chrome?.headerInset ?? 20) > 20;
    const paneWidth = Math.max(
      MIN_LIST_WIDTH,
      chrome?.pageWidth ?? (chrome?.width || 1440) - (sidebarHidden ? 16 : 288),
    );
    onePane = paneWidth < MIN_LIST_WIDTH + SPLIT_HANDLE_WIDTH + MIN_DETAIL_WIDTH;
    const showDetail = listDrawn && (!onePane || (reading && !!selected));
    if (!showDetail) detachSession();
    const maxListWidth = Math.max(
      MIN_LIST_WIDTH,
      paneWidth - SPLIT_HANDLE_WIDTH - MIN_DETAIL_WIDTH,
    );
    const clampList = (width) => Math.min(maxListWidth, Math.max(MIN_LIST_WIDTH, width));
    const listWidth = onePane ? paneWidth : clampList(inbox.listWidth ?? LIST_WIDTH);
    const detailWidth = onePane ? paneWidth : paneWidth - listWidth - SPLIT_HANDLE_WIDTH;
    const detailHeight = Math.max(240, (chrome?.height || 900) - 64);
    const minute = Math.floor(Date.now() / 60_000);

    const header = windowDrag([
      pageHeader(
        {
          key: "page-inbox-header",
          inset: chrome?.headerInset ?? 20,
          pr: 12,
          gap: 8,
        },
        [
          row({ key: "inbox-header-title", align: "center", gap: 8, shrink: false }, [
            icon("inbox", "icon-base", 16),
            label("Inbox", "card", { shrink: false }),
          ]),
          empty ? null : sourceTabs(sources),
          box({ grow: 1, minW: 8 }),
          !empty && lastSyncText && !onePane
            ? label(
                lastSyncText === "Now" ? "Synced just now" : "Synced " + lastSyncText + " ago",
                "meta",
                { key: "inbox-last-sync", color: "text-weaker", shrink: false },
              )
            : null,
          empty
            ? null
            : toolbarActions([
                headerButton({ key: "inbox-sort", title: "Sort", symbol: "sort", menu: "sort" }),
                headerButton({
                  key: "inbox-filters",
                  title: "Filters",
                  symbol: "filter",
                  menu: "filters",
                  count: filterCount,
                }),
                iconButton({
                  key: "inbox-refresh",
                  title: "Refresh",
                  symbol: "reload",
                  size: toolbarH,
                  iconSize: 14,
                  color: !ctx.connected || !!inbox.refreshKey ? "icon-weaker" : undefined,
                  onPress:
                    !ctx.connected || !!inbox.refreshKey
                      ? undefined
                      : () => {
                          inbox.error = null;
                          inbox.refreshKey = invoke("inbox.refresh", {});
                        },
                }),
              ]),
        ],
      ),
    ]);

    const body = col({ key: "inbox-body", w: "full", grow: 1, minH: 0 }, [
      inbox.error
        ? box({ key: "inbox-error-wrap", w: "full", px: 20, pt: 12, shrink: false }, [
            feedback("inbox-error", inbox.error, {
              action: button({
                key: "inbox-retry",
                title: "Retry",
                compact: true,
                disabled: !ctx.connected || !!inbox.listKey,
                onPress: fetchInbox,
              }),
              dismiss: () => {
                inbox.error = null;
              },
            }),
          ])
        : null,
      sourceErrors.length && !(empty && sourceErrors.length === 1)
        ? col(
            { key: "inbox-source-errors", w: "full", px: 20, pt: 8, gap: 4, shrink: false },
            sourceErrors.map((source) =>
              label(source.text, "meta", {
                key: source.key,
                color: "status-warning",
                wrap: true,
              }),
            ),
          )
        : null,
      inbox.undo
        ? row(
            {
              key: "inbox-undo-banner",
              w: "full",
              px: 20,
              py: 6,
              gap: 8,
              align: "center",
              fill: "surface-1",
              shrink: false,
            },
            [
              label(inbox.undo.label, "meta", { grow: 1, minW: 0, truncate: true }),
              button({
                key: "inbox-undo-action",
                title: "Undo",
                compact: true,
                disabled: !ctx.connected || busy,
                onPress: () => {
                  const ids = inbox.undo?.ids ?? [];
                  inbox.undo = null;
                  if (ids.length) act("inbox.reopen", { ids }, { clearUndo: true });
                },
              }),
              iconButton({
                key: "inbox-undo-dismiss",
                symbol: "close",
                title: "Dismiss",
                onPress: () => {
                  inbox.undo = null;
                },
              }),
            ],
          )
        : null,
      empty
        ? emptyState({
            key: "inbox-empty",
            symbol: empty.symbol,
            title: empty.title,
            detail: empty.detail,
            action: empty.settings
              ? row({ gap: 8 }, [
                  button({
                    key: "inbox-source-control",
                    title: "Source control settings",
                    onPress: openSourceControl,
                  }),
                  button({
                    key: empty.key,
                    title: empty.button,
                    disabled: !emptyAction,
                    onPress: emptyAction,
                  }),
                ])
              : emptyAction
                ? button({ key: empty.key, title: empty.button, onPress: emptyAction })
                : null,
          })
        : caughtUp
          ? emptyState({ key: "inbox-all-clear", symbol: "inbox", title: "All clear" })
          : row({ key: "inbox-split", w: "full", grow: 1, minH: 0 }, [
              onePane && reading && selected
                ? null
                : col(
                    {
                      key: "inbox-list",
                      w: listWidth,
                      h: "full",
                      shrink: false,
                    },
                    [
                      row(
                        {
                          key: "inbox-search-bar",
                          w: "full",
                          px: 10,
                          pt: 10,
                          pb: 4,
                          gap: 6,
                          align: "center",
                          shrink: false,
                        },
                        [
                          box({ grow: 1, minW: 0 }, [
                            textInput({
                              id: "inbox-search",
                              name: "Search inbox",
                              placeholder: "Search inbox",
                              value: inbox.query ?? "",
                              valueVersion: inbox.queryVersion ?? 0,
                              transient: true,
                              quiet: true,
                              onChange: ({ text }) => {
                                inbox.query = text;
                                listInbox();
                              },
                              trailing: hasQuery
                                ? iconButton({
                                    key: "inbox-search-clear",
                                    symbol: "close",
                                    title: "Clear search",
                                    size: 24,
                                    iconSize: 12,
                                    onPress: () => {
                                      inbox.query = "";
                                      inbox.queryVersion = (inbox.queryVersion ?? 0) + 1;
                                      listInbox();
                                    },
                                  })
                                : null,
                            }),
                          ]),
                          inbox.matchingUnread > 1
                            ? button({
                                key: "inbox-mark-all-read",
                                title: "Mark all read",
                                quiet: true,
                                disabled: !ctx.connected || busy,
                                onPress: () => act("inbox.markAllSeen", narrowedBy(inbox)),
                              })
                            : null,
                        ],
                      ),
                      visibleItems.length
                        ? virtualRows(
                            {
                              instantHeight: true,
                              navigate: "adjacentRow",
                            },
                            {
                              key: "inbox-rows",
                              scrollY: false,
                              shrink: false,
                              count: visibleItems.length + (inbox.more ? 1 : 0),
                              estimatedRowHeight: ROW_HEIGHT,
                              version: [minute, ...visibleItems.map(({ id }) => id)],
                              rowKey: (index) => visibleItems[index]?.id ?? "load-more",
                              rowVersions: [
                                ...visibleItems.map(({ id }) => pace.version(id, itemVersion(id))),
                                ...(inbox.more ? [canLoadMore ? 1 : 0] : []),
                              ],
                              renderRow: (index) =>
                                index < visibleItems.length
                                  ? pace.row(visibleItems[index].id, () =>
                                      box({ w: "full", px: 10, py: ROW_GAP, shrink: false }, [
                                        row({ key: "inbox-item-" + index, w: "full" }, [
                                          chrome.memo(
                                            "inbox-row-" + visibleItems[index].id,
                                            [
                                              minute,
                                              chrome.mediaRevision,
                                              itemVersion(visibleItems[index].id),
                                            ],
                                            () => {
                                              const item = visibleItems[index];
                                              versions.get(item.id).drawn = true;
                                              return inboxRow(item, item.id === selected?.id);
                                            },
                                          ),
                                        ]),
                                      ]),
                                    )
                                  : row({ w: "full", py: 8, justify: "center", shrink: false }, [
                                      button({
                                        key: "inbox-load-more",
                                        title: "Load more",
                                        compact: true,
                                        quiet: true,
                                        disabled: !canLoadMore,
                                        onPress: loadMoreInbox,
                                      }),
                                    ]),
                            },
                          )
                        : col(
                            {
                              key: "inbox-list-empty",
                              w: "full",
                              grow: 1,
                              minH: 0,
                            },
                            noneMatch
                              ? [
                                  emptyState({
                                    symbol: "find",
                                    title: "No matching items",
                                    action: button({
                                      key: "inbox-clear-filters",
                                      title: "Clear filters",
                                      onPress: () => {
                                        inbox.query = "";
                                        inbox.queryVersion = (inbox.queryVersion ?? 0) + 1;
                                        inbox.views = {
                                          ...inbox.views,
                                          [inbox.source]: { ...viewOf(inbox), filters: {} },
                                        };
                                        listInbox();
                                      },
                                    }),
                                  }),
                                ]
                              : [],
                          ),
                    ],
                  ),
              onePane
                ? null
                : dragHandle(
                    {
                      horizontal: true,
                      pitch: 1,
                      onMove({ phase, steps, keyboard }) {
                        dragStart ??= listWidth;
                        inbox.listWidth = clampList(dragStart + steps * (keyboard ? 16 : 1));
                        if (phase !== "move") dragStart = undefined;
                      },
                    },
                    [
                      row(
                        {
                          key: "inbox-split-resize",
                          label: "Resize inbox list",
                          focusable: true,
                          w: SPLIT_HANDLE_WIDTH,
                          h: "full",
                          justify: "center",
                          shrink: false,
                        },
                        [divider({ key: "inbox-split-divider", vertical: true })],
                      ),
                    ],
                  ),
              showDetail
                ? chrome.memo(
                    "inbox-detail-around-list",
                    [
                      chrome.aroundPage,
                      detailAnswers,
                      minute,
                      JSON.stringify(selected),
                      openMenu ?? "",
                      !!inbox.pendingLink,
                      detached,
                      detailWidth,
                      detailHeight,
                    ],
                    () =>
                      row({ grow: 1, minW: 0, h: "full" }, [
                        renderDetail(selected, model, busy, detailWidth, detailHeight),
                      ]),
                  )
                : null,
              pace.finished()
                ? null
                : afterFrame({
                    key: listDrawn ? "inbox-rows-below" : "inbox-rows-" + pace.step(),
                    next: true,
                    onFrame: () => {
                      if (listDrawn) pace.finish();
                      else if (pace.covers(chrome.height - LIST_TOP)) {
                        listDrawn = true;
                        if (inbox.listDue) listInbox();
                      }
                      onlyPage();
                    },
                  }),
            ]),
    ]);

    return col(
      {
        key: "page-inbox",
        w: "full",
        h: "full",
        grow: 1,
        minW: 0,
        minH: 0,
        radius: radius.panel,
        clip: true,
        exit: "none",
      },
      [
        header,
        box({
          key: "page-inbox-header-rule",
          w: "full",
          h: 1,
          shrink: false,
          fill: "border-weak",
        }),
        body,
        sortMenu(),
        filtersMenu(),
        filterSubmenu(),
        hideMenu(busy),
        renderMenus(selected, selected && detailActions(selected, model, busy)),
      ],
    );
  }

  return { render: renderInbox, receive, disconnect, hide };
}

module.exports = Object.assign(createView, { PAGE, scopeOf, sourceKey, listInput, inboxStatus });
