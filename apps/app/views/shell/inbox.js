const {
  anchored,
  box,
  button,
  col,
  control,
  copyText,
  feedback,
  icon,
  iconButton,
  label,
  layer,
  menu,
  menuDivider,
  menuItem,
  radius,
  row,
  selection,
  tile,
  toolbarActions,
  toolbarLayout,
  track,
  windowDrag,
} = require("./view");
const { snoozeTimes } = require("./time");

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
  const time = date.getHours() + ":" + String(date.getMinutes()).padStart(2, "0");
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return time;
  }
  return months[date.getMonth()] + " " + date.getDate() + " " + time;
}

function itemReference(item) {
  if (item.repository && item.number != null) return item.repository + " #" + item.number;
  return item.ref;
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
    return { symbol: "settled", text: "Closed", color: "text-interactive" };
  }
  if (item.state === "draft") {
    return { symbol: "details", text: "Draft", color: "text-weak" };
  }
  return { dot: true, text: "Open", color: "status-success" };
}

function chip(text, color = "text-weak") {
  return row(
    {
      h: 18,
      px: 6,
      radius: 5,
      fill: "surface-hover",
      shadow: "ring",
      align: "center",
      shrink: false,
    },
    [label(text, "meta", { size: 11, lineHeight: 14, color })],
  );
}

const toolbarH = toolbarLayout.size;
const toolbarTabH = toolbarH - 2 * track.pad;

function iconTextButton({ key, title, symbol, primary = false, disabled = false, onPress }) {
  const ink = disabled ? "text-weaker" : primary ? "text-on-inverse" : "text-strong";
  const interactive = !disabled && onPress;
  return row(
    {
      key,
      role: "button",
      label: title,
      ...(interactive ? { onPress, focusable: true, hoverTransition: 0.1 } : { disabled: true }),
      ...control,
      h: toolbarH,
      px: 10,
      center: true,
      shrink: false,
      shadow: primary ? "primary" : control.shadow,
      fill: primary ? "surface-inverse" : "surface-hover",
      hover: interactive ? (primary ? "surface-inverse-hover" : "surface-2") : undefined,
      press: interactive ? (primary ? "surface-inverse-hover" : "surface-press") : undefined,
    },
    [symbol ? icon(symbol, ink, 13) : null, label(title, "control", { weight: 500, color: ink })],
  );
}

function propertyRow(key, symbol, name, children) {
  return row({ key, w: "full", h: 26, align: "center", gap: 8, shrink: false }, [
    icon(symbol, "icon-weak", 13),
    label(name, "meta", { w: 84, shrink: false }),
    ...children,
  ]);
}

module.exports = function createView({
  inbox,
  ctx,
  invoke,
  fetchInbox,
  pickModel,
  defaultWorkspace,
  defaultAccessMode,
  accessOptions,
  reasonLabels,
  activateThread,
  openSettings,
}) {
  let openMenu = null;
  let menuItemId = null;
  let selectedSource = "all";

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
    for (const entry of inbox.items ?? []) register(entry);
    return [...seen.values()];
  }

  function sourceTabs(sources, totalCount) {
    if (selectedSource !== "all" && !sources.some((s) => s.key === selectedSource)) {
      selectedSource = "all";
    }
    const tabs = [
      {
        key: "all",
        title: "All",
        count: inbox.loaded ? totalCount : null,
      },
      ...sources,
    ];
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
          const selected = selectedSource === tab.key;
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
              radius: radius.md,
              hover: selected ? undefined : "surface-hover",
              press: "surface-press",
              hoverTransition: 0.075,
              onPress: () => {
                if (selectedSource === tab.key) return;
                openMenu = null;
                selectedSource = tab.key;
              },
            },
            [
              selection("inbox-filter", selected),
              tab.symbol ? icon(tab.symbol, selected ? "icon-strong" : "icon-base", 12) : null,
              label(tab.title, "control", {
                color: selected ? "text-strong" : "text-weak",
                weight: 500,
              }),
              tab.count !== null && tab.count !== undefined
                ? label(String(tab.count), "meta", {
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
        openSettings
          ? iconButton({
              key: "inbox-add-source",
              title: "Add inbox source",
              symbol: "plus",
              size: toolbarTabH,
              iconSize: 12,
              color: "text-weaker",
              corner: radius.md,
              onPress: () => {
                openMenu = null;
                openSettings("source-control");
              },
            })
          : null,
      ],
    );
  }

  function statusFilterButton() {
    const meta =
      inbox.filter === "snoozed"
        ? { title: "Snoozed", symbol: "snoozed" }
        : inbox.filter === "done"
          ? { title: "Done", symbol: "done" }
          : { title: "Active", symbol: "inbox" };
    return row(
      {
        key: "inbox-status-filter",
        role: "button",
        label: "Filter: " + meta.title,
        focusable: true,
        onPress: () => {
          openMenu = openMenu === "status" ? null : "status";
        },
        ...control,
        h: toolbarH,
        px: 10,
        gap: 6,
        shrink: false,
        fill: openMenu === "status" ? "surface-press" : "surface-hover",
        hover: "surface-2",
        press: "surface-press",
      },
      [
        icon(meta.symbol, "icon-base", 13),
        label(meta.title, "control", { color: "text-strong", weight: 500 }),
        icon("down", "icon-base", 12),
      ],
    );
  }

  function statusFilterMenu() {
    if (openMenu !== "status") return null;
    const options = [
      { key: "active", title: "Active", symbol: "inbox", count: inbox.counts?.active },
      { key: "snoozed", title: "Snoozed", symbol: "snoozed", count: inbox.counts?.snoozed },
      { key: "done", title: "Done", symbol: "done", count: inbox.counts?.done },
    ];
    return anchored(
      {
        anchor: "inbox-status-filter",
        side: "bottom",
        align: "end",
        gap: 4,
        onDismiss: () => {
          openMenu = null;
        },
        focusReturn: "inbox-status-filter",
      },
      [
        menu(
          { key: "inbox-status-menu", width: 176, label: "Inbox status" },
          options.map((opt) =>
            menuItem({
              key: "inbox-filter-" + opt.key,
              symbol: opt.symbol,
              title: opt.title,
              marked: inbox.filter === opt.key,
              trailing:
                inbox.loaded && typeof opt.count === "number"
                  ? [label(String(opt.count), "meta", { color: "text-weaker", shrink: false })]
                  : [],
              onPress: () => {
                openMenu = null;
                if (inbox.filter === opt.key) return;
                inbox.filter = opt.key;
                inbox.pendingLink = null;
                fetchInbox();
              },
            }),
          ),
        ),
      ],
    );
  }

  function inboxRow(item, index, selected) {
    const kindLabel = item.kind === "pull_request" ? "Pull request" : "Issue";
    const sourceLine = kindLabel + " · " + itemReference(item);
    const reason = reasonLabels[item.reason] ?? item.reason;
    const unseen = !item.seenAt && !item.doneAt;
    const muted = !unseen && !selected;
    const age = formatAge(item.updatedAt);
    const state = item.state && item.state !== "open" ? stateInfo(item) : null;
    const wake = item.snoozedUntil ? formatWake(item.snoozedUntil) : "";

    return row(
      {
        key: "inbox-item-" + index,
        role: "button",
        label: item.ref + " " + item.title,
        selected,
        focusable: true,
        w: "full",
        px: 12,
        py: 10,
        gap: 12,
        align: "start",
        shrink: false,
        radius: radius.lg,
        fill: selected ? "surface-1" : undefined,
        shadow: selected ? "raised" : undefined,
        hover: selected ? undefined : "surface-hover",
        press: "surface-press",
        hoverTransition: 0.075,
        onPress: () => {
          openMenu = null;
          inbox.selectedId = item.id;
          inbox.pendingLink = null;
          inbox.error = null;
        },
      },
      [
        box({ pt: 1, shrink: false }, [icon(sourceGlyph(item), "icon-strong", 16)]),
        col({ grow: 1, minW: 0, gap: 3 }, [
          row({ w: "full", align: "center", gap: 8 }, [
            label(sourceLine, "reference", {
              grow: 1,
              minW: 0,
              truncate: true,
            }),
            age
              ? label(age, "meta", {
                  size: 11,
                  lineHeight: 14,
                  shrink: false,
                  tabular: true,
                })
              : null,
          ]),
          label(item.title, "control", {
            size: 13,
            lineHeight: 18,
            weight: 500,
            color: muted ? "text-weak" : "text-strong",
            truncate: true,
            minW: 0,
          }),
          row({ w: "full", align: "center", gap: 6, pt: 2 }, [
            chip(reason),
            state
              ? label(state.text, "meta", {
                  size: 11,
                  lineHeight: 14,
                  color: state.color,
                  shrink: false,
                })
              : null,
            wake
              ? row({ align: "center", gap: 4, shrink: false }, [
                  icon("snoozed", "icon-weak", 11),
                  label(wake, "meta", { size: 11, lineHeight: 14 }),
                ])
              : null,
            box({ grow: 1 }),
            item.threadId
              ? row({ align: "center", gap: 4, shrink: false }, [
                  icon("comment", "text-interactive", 11),
                  label("In a thread", "meta", {
                    size: 11,
                    lineHeight: 14,
                    color: "text-interactive",
                  }),
                ])
              : null,
          ]),
        ]),
        box({
          key: "inbox-item-unread-" + index,
          w: 6,
          h: 6,
          mt: 6,
          radius: 3,
          fill: unseen ? "text-interactive" : undefined,
          shrink: false,
        }),
      ],
    );
  }

  function startSplitButton(selected, model, busy) {
    const primary = !selected.threadId;
    const canStart = ctx.connected && !busy && !!model;
    const mainInk = !canStart ? "text-weaker" : primary ? "text-on-inverse" : "text-strong";
    const menuInk = primary ? "text-on-inverse" : "icon-base";
    const hoverFill = primary ? "surface-inverse-hover" : "surface-2";
    const pressFill = primary ? "surface-inverse-hover" : "surface-press";
    const splitMenuOpen = openMenu === "start";

    return row(
      {
        key: "inbox-start-split",
        h: toolbarH,
        align: "center",
        shrink: false,
        radius: control.radius,
        fill: primary ? "surface-inverse" : "surface-hover",
        shadow: primary ? "primary" : control.shadow,
      },
      [
        row(
          {
            key: "inbox-start-thread",
            role: "button",
            label: "Start thread",
            ...(canStart
              ? {
                  onPress: () => startThread(selected, model),
                  focusable: true,
                  hoverTransition: 0.1,
                }
              : { disabled: true }),
            h: toolbarH,
            px: 10,
            gap: 6,
            align: "center",
            radius: control.radius,
            hover: canStart ? hoverFill : undefined,
            press: canStart ? pressFill : undefined,
          },
          [
            icon("comment", mainInk, 13),
            label("Start thread", "control", { weight: 500, color: mainInk }),
          ],
        ),
        box({
          w: 1,
          h: 14,
          shrink: false,
          fill: primary ? "surface-inverse-hover" : "border-base",
        }),
        row(
          {
            key: "inbox-start-thread-menu",
            role: "button",
            label: "Start thread options",
            selected: splitMenuOpen,
            focusable: true,
            w: 22,
            h: toolbarH,
            center: true,
            shrink: false,
            radius: control.radius,
            fill: splitMenuOpen ? pressFill : undefined,
            hover: hoverFill,
            press: pressFill,
            hoverTransition: 0.1,
            onPress: () => {
              openMenu = splitMenuOpen ? null : "start";
            },
          },
          [icon("down", menuInk, 12)],
        ),
      ],
    );
  }

  function renderMenus(selected, model, busy) {
    if (!selected || !openMenu) return null;

    if (openMenu === "start") {
      const currentWorkspace = workspaceFor(selected);
      const currentAccess = accessFor(selected);
      return anchored(
        {
          anchor: "inbox-start-split",
          side: "bottom",
          align: "end",
          gap: 4,
          focusReturn: "inbox-start-thread-menu",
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

    if (openMenu === "snooze") {
      const options = snoozeTimes(Date.now());
      return anchored(
        {
          anchor: "inbox-snooze",
          side: "bottom",
          align: "end",
          gap: 4,
          focusReturn: "inbox-snooze",
          onDismiss: () => {
            openMenu = null;
          },
        },
        [
          menu(
            { key: "inbox-snooze-menu", label: "Snooze", width: 220 },
            options.map((option, idx) =>
              menuItem({
                key: "inbox-snooze-" + option.id,
                symbol: "snoozed",
                title: option.title,
                trailing: [label(option.when, "meta")],
                height: 30,
                autoFocus: idx === 0,
                disabled: !ctx.connected || busy,
                onPress: () => {
                  openMenu = null;
                  inbox.actionKey = invoke("inbox.snooze", {
                    ids: [selected.id],
                    until: option.until.toISOString(),
                  });
                },
              }),
            ),
          ),
        ],
      );
    }

    if (openMenu === "more") {
      const unseen = !selected.seenAt && !selected.doneAt;
      const canReopen = !!selected.doneAt || !!selected.snoozedUntil;
      const stateActions = [
        unseen
          ? menuItem({
              key: "inbox-mark-seen",
              symbol: "unread",
              title: "Mark as read",
              height: 30,
              autoFocus: true,
              disabled: !ctx.connected || busy,
              onPress: () => {
                openMenu = null;
                inbox.actionKey = invoke("inbox.markSeen", { ids: [selected.id] });
              },
            })
          : null,
        !selected.doneAt
          ? menuItem({
              key: "inbox-menu-mark-done",
              symbol: "done",
              title: "Mark done",
              height: 30,
              autoFocus: !unseen,
              disabled: !ctx.connected || busy,
              onPress: () => {
                openMenu = null;
                inbox.actionKey = invoke("inbox.markDone", { ids: [selected.id] });
              },
            })
          : null,
        canReopen
          ? menuItem({
              key: "inbox-menu-reopen",
              symbol: "revert",
              title: "Reopen",
              height: 30,
              autoFocus: !unseen && !!selected.doneAt,
              disabled: !ctx.connected || busy,
              onPress: () => {
                openMenu = null;
                inbox.actionKey = invoke("inbox.reopen", { ids: [selected.id] });
              },
            })
          : null,
      ].filter(Boolean);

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
            ...stateActions,
            stateActions.length && copyActions.length ? menuDivider() : null,
            ...copyActions,
          ]),
        ],
      );
    }

    return null;
  }

  function renderDetail(selected, model, busy, compactDetail) {
    if (!selected) {
      return row({ key: "inbox-detail", grow: 1, minW: 0, h: "full", center: true }, [
        inbox.loaded ? label("No inbox items.", "meta") : null,
      ]);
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
    const canSnooze = !selected.doneAt && !selected.snoozedUntil;
    const canReopen = !!selected.doneAt || !!selected.snoozedUntil;
    const wake = selected.snoozedUntil ? formatWake(selected.snoozedUntil) : "";

    const detailToolbar = row(
      {
        key: "inbox-detail-toolbar",
        w: "full",
        align: "center",
        gap: 8,
        pl: 24,
        pr: 16,
        pt: 14,
        shrink: false,
      },
      [
        icon(sourceGlyph(selected), "icon-strong", 14),
        row({ align: "center", gap: 4, minW: 0, shrink: true }, [
          label(selected.repository || selected.ref, "reference", {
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
        selected.url
          ? copyText({ text: selected.url }, [
              iconButton({
                key: "inbox-copy-url",
                title: "Copy link",
                symbol: "copy",
                size: 22,
                iconSize: 12,
                color: "icon-weak",
                onPress: () => {},
              }),
            ])
          : null,
        box({ grow: 1, minW: 8 }),
        selected.threadId && !compactDetail
          ? iconTextButton({
              key: "inbox-open-thread",
              title: "Open thread",
              symbol: "comment",
              primary: true,
              onPress: () => activateThread(selected.threadId),
            })
          : null,
        startSplitButton(selected, model, busy),
        toolbarActions([
          canSnooze
            ? iconButton({
                key: "inbox-snooze",
                title: "Snooze",
                symbol: "snoozed",
                size: 28,
                iconSize: 15,
                pressed: openMenu === "snooze",
                color: !ctx.connected || busy ? "icon-weaker" : undefined,
                onPress:
                  !ctx.connected || busy
                    ? undefined
                    : () => {
                        openMenu = openMenu === "snooze" ? null : "snooze";
                      },
              })
            : null,
          !selected.doneAt
            ? iconButton({
                key: "inbox-mark-done",
                title: "Mark done",
                symbol: "done",
                size: 28,
                iconSize: 15,
                color: !ctx.connected || busy ? "icon-weaker" : undefined,
                onPress:
                  !ctx.connected || busy
                    ? undefined
                    : () => {
                        openMenu = null;
                        inbox.actionKey = invoke("inbox.markDone", { ids: [selected.id] });
                      },
              })
            : null,
          canReopen
            ? iconButton({
                key: "inbox-reopen",
                title: "Reopen",
                symbol: "revert",
                size: 28,
                iconSize: 15,
                color: !ctx.connected || busy ? "icon-weaker" : undefined,
                onPress:
                  !ctx.connected || busy
                    ? undefined
                    : () => {
                        openMenu = null;
                        inbox.actionKey = invoke("inbox.reopen", { ids: [selected.id] });
                      },
              })
            : null,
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

    return col({ key: "inbox-detail", grow: 1, minW: 0, h: "full", minH: 0 }, [
      detailToolbar,
      col({ w: "full", grow: 1, minH: 0, scrollY: true, pb: 24 }, [
        col({ key: "inbox-detail-head", w: "full", gap: 10, px: 24, pt: 14, shrink: false }, [
          label(selected.title, "title", { wrap: true, selectable: true }),
          row({ w: "full", align: "center", gap: 8 }, [
            row({ align: "center", gap: 5, shrink: false }, [
              state.dot
                ? box({ w: 7, h: 7, radius: 4, fill: state.color, shrink: false })
                : icon(state.symbol, state.color, 13),
              label(state.text, "meta", { color: state.color, weight: 500 }),
            ]),
            updated ? label(updated, "meta", { color: "text-weak", shrink: false }) : null,
            wake
              ? label("Snoozed until " + wake, "meta", { color: "text-weak", shrink: false })
              : null,
            selected.doneAt ? label("Done", "meta", { color: "text-weak", shrink: false }) : null,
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
                    radius: radius.md,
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
        inbox.pendingLink?.itemId === selected.id
          ? box({ w: "full", px: 24, pt: 16, shrink: false }, [
              col(
                {
                  key: "inbox-link-recovery",
                  w: "full",
                  pad: 12,
                  gap: 8,
                  radius: radius.xl,
                  fill: "surface-1",
                  shadow: "raised",
                },
                [
                  label("Thread created, but linking failed.", "control", {
                    color: "status-warning",
                    weight: 500,
                  }),
                  label(inbox.pendingLink.error, "meta", { color: "text-weak", wrap: true }),
                  row({ w: "full", gap: 6 }, [
                    button({
                      key: "inbox-retry-link",
                      title: "Retry link",
                      compact: true,
                      primary: true,
                      disabled: !ctx.connected || !!inbox.linkRetryKey,
                      onPress: () => {
                        const pending = inbox.pendingLink;
                        const command =
                          pending.kind === "issue"
                            ? "threads.linkIssue"
                            : "threads.linkPullRequest";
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
            ])
          : null,
      ]),
    ]);
  }

  function renderInbox(chrome) {
    const sources = sourceChoices();
    const visibleItems =
      selectedSource === "all"
        ? inbox.items
        : inbox.items.filter((entry) => sourceKey(entry) === selectedSource);
    const selected =
      visibleItems.find((entry) => entry.id === inbox.selectedId) ?? visibleItems[0] ?? null;
    if (!selected || selected.id !== menuItemId) {
      if (openMenu !== "status") openMenu = null;
      menuItemId = selected?.id ?? null;
    }
    const model = selected ? pickModel(selected.project) : null;
    const sourceErrors = inbox.sources.filter((s) => s.error);
    const busy = !!inbox.actionKey || !!inbox.startKey || !!inbox.linkRetryKey;
    const unreadIds = visibleItems
      .filter((entry) => !entry.seenAt && !entry.doneAt)
      .map((entry) => entry.id);
    const totalCount =
      inbox.filter === "snoozed"
        ? (inbox.counts?.snoozed ?? inbox.items.length)
        : inbox.filter === "done"
          ? (inbox.counts?.done ?? inbox.items.length)
          : (inbox.counts?.active ?? inbox.items.length);

    const sidebarHidden = (chrome?.headerInset ?? 20) > 20;
    const paneWidth = Math.max(400, (chrome?.width || 1440) - (sidebarHidden ? 16 : 288));
    const listWidth = Math.min(440, Math.max(240, Math.floor(paneWidth * 0.44)));
    const compactDetail = paneWidth - listWidth - 1 < 460;

    const header = windowDrag([
      row(
        {
          key: "page-inbox-header",
          w: "full",
          h: 48,
          pl: chrome?.headerInset ?? 20,
          pr: 12,
          gap: 8,
          align: "center",
          shrink: false,
        },
        [
          row({ key: "inbox-header-title", align: "center", gap: 8, shrink: false }, [
            icon("inbox", "icon-base", 16),
            label("Inbox", "card", { shrink: false }),
          ]),
          sourceTabs(sources, totalCount),
          box({ grow: 1, minW: 8 }),
          row({ align: "center", gap: 6, shrink: false }, [
            statusFilterButton(),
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
            iconTextButton({
              key: "inbox-mark-all-read",
              title: "Mark all as read",
              symbol: "check",
              disabled: !ctx.connected || busy || unreadIds.length === 0,
              onPress: () => {
                openMenu = null;
                inbox.error = null;
                inbox.actionKey = invoke("inbox.markSeen", { ids: unreadIds.slice(0, 100) });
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
      sourceErrors.length
        ? col(
            { key: "inbox-source-errors", w: "full", px: 20, pt: 8, gap: 4, shrink: false },
            sourceErrors.map((source) =>
              label(sourceTitle(source) + " · " + source.error, "meta", {
                key: "inbox-source-error-" + source.id,
                color: "status-warning",
                wrap: true,
              }),
            ),
          )
        : null,
      row({ key: "inbox-split", w: "full", grow: 1, minH: 0 }, [
        col(
          {
            key: "inbox-list",
            w: listWidth,
            h: "full",
            pad: 10,
            gap: 2,
            scrollY: true,
            shrink: false,
          },
          visibleItems.length
            ? visibleItems.map((entry, index) => inboxRow(entry, index, entry.id === selected?.id))
            : inbox.loaded
              ? [label("All clear.", "meta", { pad: 8 })]
              : [],
        ),
        box({ key: "inbox-split-divider", w: 1, h: "full", fill: "border-weak", shrink: false }),
        renderDetail(selected, model, busy, compactDetail),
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
        statusFilterMenu(),
        renderMenus(selected, model, busy),
      ],
    );
  }

  return renderInbox;
};
