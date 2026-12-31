const {
  anchored,
  box,
  button,
  col,
  copyText,
  icon,
  iconButton,
  image,
  keymap,
  label,
  menu,
  menuLayout,
  confirmDialog,
  menuDivider,
  menuItem,
  menuItems,
  meterBar,
  dialogActions,
  popover: sharedPopover,
  progressRing,
  radius,
  row,
  shortcuts,
  searchField,
  textField,
  tile,
  toolbarActions,
  toolbarLayout,
  tooltip,
} = require("./view");
const { snoozeItems } = require("./snooze");
const { turnChanges } = require("./checkpoints");
const {
  formatResetTime,
  percentUsed,
  tokens,
  usageTone,
  usageWindowsFor,
} = require("./usage-limits");
const { git, patch, usage } = require("./thread");
const subagents = require("./subagents");

let open = null;
let sub = null;
let renaming = null;
let target = null;
let ctx = null;
const pinnedFrom = new Map();
const snoozedFrom = new Map();
const neverSettles = new Set();

function toggle(name) {
  open = open === name ? null : name;
  sub = null;
  if (open && ctx) ctx = { ...ctx, open: null, sub: null };
}

function close() {
  open = null;
  sub = null;
}

function headerCtrl(threadId) {
  return {
    get open() {
      return open;
    },
    get sub() {
      return sub;
    },
    setSub(key) {
      sub = key;
    },
    openDialog(kind) {
      open = kind;
      sub = null;
      if (kind === "handoff") target = null;
    },
    close,
    onRename() {
      renaming = threadId;
    },
    onHandoff() {
      patch(threadId, { openHandoff: true });
    },
  };
}

/** The branches of the thread's checkout, and the one the search names when there is none yet. */
function branchMenu({ refs, loading, error, query, search, choose, create }) {
  const typed = query.trim();
  const shown = refs.filter(({ name }) => name.toLowerCase().includes(typed.toLowerCase()));
  const makes = typed && !loading && !refs.some(({ name }) => name === typed);
  const first = shown.length ? "branch-" + shown[0].name : makes ? "branch-create" : undefined;
  return menu(
    {
      key: "details-branch-menu",
      width: 260,
      maxH: 340,
      label: "Branches",
      header: row(
        {
          w: "full",
          h: 38,
          px: menuLayout.pad + menuLayout.rowPad,
          align: "center",
          shrink: false,
        },
        [
          searchField(
            {
              id: "branch-search",
              name: "Find or create a branch",
              placeholder: "Find or create a branch",
              autoFocus: true,
              downTo: first,
              onChange: ({ text }) => search(text),
              onSubmit: () => {
                if (shown.length) act(() => choose(shown[0]))();
                else if (makes) act(() => create(typed))();
              },
            },
            null,
            true,
          ),
        ],
      ),
      footer: makes
        ? menuItem({
            key: "branch-create",
            symbol: "plus",
            title: "Create “" + typed + "”",
            onPress: act(() => create(typed)),
          })
        : null,
    },
    error
      ? [label(error, "control", { color: "status-danger", wrap: true, pad: 6 })]
      : shown.length
        ? shown.map((ref) =>
            menuItem({
              key: "branch-" + ref.name,
              title: ref.name,
              titleStyle: "reference",
              marked: ref.current,
              onPress: act(() => choose(ref)),
            }),
          )
        : [
            row({ h: 32, px: menuLayout.rowPad, align: "center" }, [
              label(loading ? "Loading branches…" : "No branch matches", "meta"),
            ]),
          ],
  );
}

function waitsOnYou(thread) {
  return ["approval", "input", "request"].includes(thread.needsYou);
}

function pullRequest(pr, threadId) {
  const passed = pr.checks === "passed";
  const failed = pr.checks === "failed";
  const merged = pr.state === "merged";
  return menuItem({
    key: "pull-request",
    leading: icon(
      merged ? "merge" : "pull-request",
      merged ? "text-interactive" : "status-success",
      16,
    ),
    title: pr.title,
    detail:
      "#" +
      pr.number +
      "  ·  " +
      (merged
        ? "Merged"
        : passed
          ? "Checks passed"
          : failed
            ? "Checks failed"
            : "Checks in progress"),
    trailing: [
      merged
        ? null
        : passed
          ? icon("passed", "status-success", 14)
          : failed
            ? icon("failed", "status-danger", 14)
            : icon("working", "text-interactive", 14),
    ],
    onPress: act(() => patch(threadId, { openPanel: "pull-request" })),
  });
}

function projectScripts(threadId, scripts, live, browser, addScript) {
  return menu({ key: "details-script-menu", width: 214, label: "Project scripts" }, [
    ...scripts.map((script) =>
      menuItem({
        key: "script-" + script.id,
        symbol: script.icon === "lint" ? "check" : script.icon,
        title: script.name,
        detail: script.command,
        onPress: act(() =>
          patch(threadId, {
            openPanel: live
              ? {
                  kind: "terminal",
                  title: script.name,
                  scriptId: script.id,
                  ...(browser !== false && script.autoOpenPreview && script.previewUrl
                    ? { previewUrl: script.previewUrl }
                    : {}),
                }
              : { kind: "terminal", title: script.name, command: script.command },
          }),
        ),
      }),
    ),
    ...(addScript ? [menuDivider(), addScriptItem(addScript)] : []),
  ]);
}

function addScriptItem(addScript) {
  return menuItem({
    key: "details-add-script",
    symbol: "plus",
    title: "Add script",
    height: 34,
    onPress: act(addScript),
  });
}

function usageItem(window) {
  const used = percentUsed(window);
  const reset = formatResetTime(window.resetsAt);
  const item = menuItem({
    key: "details-usage-" + window.id,
    symbol: window.kind === "session" ? "clock" : "calendar",
    title: window.label,
    readOnly: true,
    height: 34,
    trailing: [
      row({ gap: 4, align: "center", shrink: false }, [
        label(100 - used + "%", "control", {
          color: usageTone(used) ?? "text-strong",
          tabular: true,
        }),
        label("left", "control", { color: "text-weaker" }),
      ]),
    ],
  });
  return reset ? tooltip({ text: "Resets " + reset, side: "left" }, [item]) : item;
}

function contextItem(use, compactContext) {
  const item = tooltip({ text: use.text, side: "left" }, [
    menuItem({
      key: "details-context",
      symbol: "context",
      title: "Context",
      titleNode: row({ grow: 1, minW: 0, gap: 12, align: "center" }, [
        label("Context", "control", { color: "text-strong", shrink: false }),
        meterBar({ percent: use.percent, fill: "text-weak", grow: 1 }),
      ]),
      readOnly: true,
      height: 34,
      trailing: [
        label(use.percent + "%", "control", {
          color: "text-weaker",
          tabular: true,
          shrink: false,
        }),
      ],
    }),
  ]);
  if (!compactContext) return item;
  return row({ w: "full", align: "center", pr: menuLayout.rowPad, shrink: false }, [
    col({ grow: 1, minW: 0 }, [item]),
    iconButton({
      key: "details-compact",
      title: "Compact context",
      symbol: "restore",
      iconSize: 14,
      onPress: compactContext.run && act(compactContext.run),
    }),
  ]);
}

function usageSection(provider, model, context, compactContext) {
  const use = contextUse(context);
  const items = usageWindowsFor(provider, model).map(usageItem);
  if (use) items.push(contextItem(use, compactContext));
  return items.length ? col({ key: "details-usage", w: "full" }, items) : null;
}

function sideChatItem(threadId, chat) {
  const { threadId: id, title, needsYou, working } = chat;
  return menuItem({
    key: "side-chat-" + id,
    symbol: "comment",
    title,
    height: 34,
    trailing: [
      waitsOnYou(chat)
        ? icon("attention", "status-warning", 14)
        : needsYou === "failed"
          ? icon("failed", "status-danger", 14)
          : working
            ? icon("working", "text-interactive", 14)
            : null,
    ],
    onPress: act(() =>
      patch(threadId, { openPanel: { kind: "side-chat", title, side: { chat: id } } }),
    ),
  });
}

function appIcon(app, size) {
  const symbol = app.id === "file-manager" ? "folder" : "code";
  return app.icon
    ? image({ src: app.icon, size, radius: 0 }, [icon(symbol, "icon-base", size)])
    : icon(symbol, "icon-base", size);
}

function openInButton({ apps, preferred }) {
  const app = apps.find(({ id }) => id === preferred) ?? apps[0];
  const pressed = sub === "open-in";
  return tooltip({ text: "Open in" }, [
    row(
      {
        key: "details-open-in",
        role: "button",
        label: "Open in",
        focusable: true,
        onPress: () => (sub = pressed ? null : "open-in"),
        h: toolbarLayout.size,
        px: 6,
        gap: 6,
        align: "center",
        shrink: false,
        radius: radius.lg,
        fill: pressed ? "surface-press" : undefined,
        hover: "surface-hover",
        press: "surface-press",
        hoverTransition: 0.1,
      },
      [appIcon(app, 18), row({ w: 12, h: 12, center: true }, [icon("down", "icon-weak", 12)])],
    ),
  ]);
}

function openInMenu({ apps, preferred }, openIn) {
  return menu(
    { key: "details-open-menu", width: 214, label: "Open in" },
    apps.map((app) =>
      menuItem({
        key: "open-in-" + app.id,
        leading: appIcon(app, 16),
        title: app.name,
        marked: app.id === preferred,
        autoFocus: app.id === preferred,
        onPress: () => {
          sub = null;
          openIn(app.id);
        },
      }),
    ),
  );
}

function changeCount(sign, count, color) {
  return label(sign + (count ?? 0), "reference", { color: count ? color : "text-weaker" });
}

function subagentsSection({ records, providers, open: show, openList }) {
  if (!records.size) return [];
  return [
    menuDivider(),
    row({ h: 26, px: menuLayout.rowPad, align: "center", shrink: false }, [
      label("Subagents", "section"),
    ]),
    ...subagents.menuItems(records, {
      providers,
      open: (subagent) => act(() => show(subagent))(),
      openList: act(openList),
    }),
  ];
}

function detailsMenu({
  machine,
  thread,
  live,
  hasScripts,
  addScript,
  sideChats,
  tasks,
  provider,
  context,
  folderApps,
  compactContext,
  switches,
}) {
  const { threadId } = thread;
  const repo = live ? live.repo : git(threadId);
  const changes = repo?.base && (repo.additions || repo.deletions);
  const option = menuItems(sub, (key) => (sub = key));
  const named = machine?.name || machine?.error;
  const checkout = !live || live.folder;
  const footer = usageSection(
    provider,
    thread.modelSelection?.model,
    context,
    provider?.compactsContext ? { run: compactContext } : null,
  );
  return menu({ key: "thread-details-menu", width: 300, label: "Thread details", footer }, [
    named
      ? row({ w: "full", align: "center", pr: menuLayout.rowPad, shrink: false }, [
          col({ grow: 1, minW: 0 }, [
            menuItem({
              key: "details-machine",
              symbol: thread.machineIcon ?? "machines",
              title: named,
              readOnly: true,
              height: 34,
            }),
          ]),
          folderApps?.apps?.length ? openInButton(folderApps) : null,
        ])
      : null,
    live?.openError
      ? label(live.openError, "control", {
          key: "details-open-error",
          color: "status-danger",
          wrap: true,
          pad: 10,
        })
      : null,
    named && (checkout || hasScripts || addScript || repo) ? menuDivider() : null,
    checkout
      ? menuItem({
          key: "details-folder",
          symbol: "folder",
          height: 34,
          ...(thread.noProject
            ? { title: "Files", onPress: act(() => patch(threadId, { openPanel: "files" })) }
            : { title: thread.worktreePath ? "Worktree" : "Current checkout", readOnly: true }),
        })
      : null,
    live?.gitError
      ? label(live.gitError, "control", {
          key: "details-error",
          color: "status-danger",
          wrap: true,
          pad: 10,
        })
      : null,
    repo?.branch
      ? option({
          key: "details-branch",
          symbol: "branch",
          title: repo.branch,
          titleStyle: "reference",
          height: 34,
          ...(switches ? { submenu: "branch" } : { readOnly: true }),
        })
      : null,
    repo?.pullRequest ? pullRequest(repo.pullRequest, threadId) : null,
    repo
      ? menuItem({
          key: "details-commit",
          symbol: "commit",
          title: "Commit",
          height: 34,
          disabled: !repo.uncommitted,
          onPress: act(() => patch(threadId, { openPanel: { kind: "diff", uncommitted: true } })),
          trailing: [
            label(
              repo.uncommitted
                ? repo.uncommitted + (repo.uncommitted === 1 ? " file" : " files")
                : "Nothing to commit",
              "meta",
            ),
          ],
        })
      : null,
    changes
      ? menuItem({
          key: "details-changes",
          onPress: act(() =>
            patch(threadId, {
              openPanel: live ? { kind: "diff", branchRange: true, baseRef: repo.base } : "diff",
            }),
          ),
          symbol: "diff",
          title: "Changes",
          height: 34,
          trailing: [
            changeCount("+", repo.additions, "status-success"),
            changeCount("−", repo.deletions, "status-danger"),
          ],
        })
      : null,
    hasScripts
      ? option({
          key: "details-script",
          symbol: "terminal",
          title: "Run project script",
          height: 34,
          submenu: "script",
        })
      : addScript
        ? addScriptItem(addScript)
        : null,
    ...(tasks ? subagentsSection(tasks) : []),
    ...(sideChats?.length
      ? [
          menuDivider(),
          row({ h: 26, px: menuLayout.rowPad, align: "center", shrink: false }, [
            label("Side chats", "section"),
          ]),
          ...sideChats.toReversed().map((chat) => sideChatItem(threadId, chat)),
        ]
      : []),
  ]);
}

function actWith(closeMenu, run) {
  return () => {
    run();
    closeMenu();
  };
}

function act(run) {
  return actWith(close, run);
}

function options(thread, groups, invoke, find, panelSearch, autoSettle, canDelete, deletion, ctrl) {
  const run = (fn) => actWith(ctrl.close, fn);
  const action = (command, fixture) => run(invoke ? () => invoke(command) : fixture);
  const settled = thread.section === "settled";
  const threadId = thread.threadId;
  const departed = thread.move?.state === "departed";
  const pinned = thread.section === "pinned";
  const option = menuItems(ctrl.sub, (key) => {
    ctrl.setSub(key);
  });
  const item = (key, symbol, title, onPress) =>
    option({ key: "options-" + key, symbol, title, onPress });
  const more = (key, symbol, title, disabled) =>
    option({ key: "options-" + key, symbol, title, submenu: key, disabled });
  return menu({ key: "thread-options-menu", width: 280, label: "Thread options" }, [
    option({
      key: "options-find",
      onPress: find ? run(find) : undefined,
      symbol: "find",
      title: "Find in thread",
      trailing: panelSearch ? undefined : [label(keymap.label("chat.find"), "shortcut")],
    }),
    item(
      "pin",
      "pin",
      pinned ? "Unpin thread" : "Pin thread",
      action(pinned ? "threads.unpin" : "threads.pin", () => {
        if (pinned) patch(threadId, { section: pinnedFrom.get(threadId) ?? "active" });
        else {
          pinnedFrom.set(threadId, thread.section);
          patch(threadId, { section: "pinned" });
        }
      }),
    ),
    item(
      "settle",
      "settled",
      settled ? "Unsettle thread" : "Settle thread",
      !settled && (thread.working || waitsOnYou(thread))
        ? undefined
        : action(settled ? "threads.unsettle" : "threads.settle", () =>
            patch(threadId, { section: settled ? "active" : "settled" }),
          ),
    ),
    thread.section === "snoozed"
      ? item(
          "wake",
          "snoozed",
          "Wake thread",
          action("threads.unsnooze", () =>
            patch(threadId, { section: snoozedFrom.get(threadId) ?? "active", wakesAt: null }),
          ),
        )
      : more("snooze", "snoozed", "Snooze", waitsOnYou(thread)),
    item(
      "unread",
      "unread",
      thread.unread ? "Mark as read" : "Mark as unread",
      action(thread.unread ? "threads.visit" : "threads.markUnread", () =>
        patch(threadId, { unread: !thread.unread }),
      ),
    ),
    menuDivider(),
    item("rename", "rename", "Rename thread", departed ? undefined : run(() => ctrl.onRename())),
    item(
      "regenerate",
      "regenerate",
      "Regenerate title",
      departed || !invoke
        ? undefined
        : run(() => {
            patch(threadId, { titleAsked: true });
            invoke("threads.rename", { regenerate: true });
          }),
    ),
    invoke ? null : more("move", "move", "Move to project", thread.working || departed),
    groups ? more("group", "group", "Move to group", departed) : null,
    item(
      "handoff",
      "handoff",
      "Continue on another machine",
      thread.working || waitsOnYou(thread) || thread.machine || (!invoke && thread.move)
        ? undefined
        : invoke
          ? run(() => ctrl.onHandoff())
          : () => ctrl.openDialog("handoff"),
    ),
    more("auto-settle", "clock", "Auto-settle behavior", autoSettle == null),
    menuDivider(),
    more("copy", "copy", "Copy"),
    menuDivider(),
    option({
      key: "options-delete",
      symbol: "delete",
      title: "Delete",
      danger: true,
      onPress: canDelete
        ? () => {
            if (ctrl.open !== "options") return;
            if (!deletion || (!deletion.key && Date.now() - deletion.checkedAt > 10000))
              invoke?.("threads.checkDelete");
            ctrl.openDialog("delete");
          }
        : undefined,
    }),
  ]);
}

function groupMenu(key, thread, groups, invoke, run) {
  const { threadId } = thread;
  const current = thread.group?.id;
  const move = (group) =>
    run(() => {
      if (group?.id === current) return;
      if (invoke) invoke("threads.group", { group: group && { id: group.id } });
      else patch(threadId, { group });
    });
  return menu({ key, width: 220, maxH: 340, label: "Move to group" }, [
    ...groups.map((group) =>
      menuItem({
        key: "group-" + group.id,
        symbol: "group",
        title: group.name,
        marked: group.id === current,
        onPress: move(group),
      }),
    ),
    menuItem({
      key: "group-none",
      leading: box({}),
      title: "No group",
      marked: !current,
      onPress: move(null),
    }),
    menuDivider(),
    menuItem({
      key: "group-new",
      symbol: "plus",
      title: "New group",
      onPress: run(() => {
        const name = "New group";
        if (invoke)
          invoke("threads.group", { group: { name } }, ({ group }) =>
            patch(threadId, { renameGroup: group.id }),
          );
        else {
          const id = "group-of-" + threadId;
          patch(threadId, { group: { id, name }, renameGroup: id });
        }
      }),
    }),
  ]);
}

function submenu(thread, projects, groups, now, invoke, autoSettle, snoozePresets, ctrl) {
  const run = (fn) => actWith(ctrl.close, fn);
  const threadId = thread.threadId;
  const key = "options-" + ctrl.sub + "-menu";
  if (ctrl.sub === "snooze")
    return menu(
      { key, width: 220, label: "Snooze" },
      snoozeItems("snooze-", {
        now: () => (invoke ? Date.now() : Date.parse(now)),
        options: snoozePresets,
        snooze(until) {
          ctrl.close();
          if (invoke) return invoke("threads.snooze", { until });
          snoozedFrom.set(threadId, thread.section);
          patch(threadId, { section: "snoozed", wakesAt: until });
        },
        custom: run(() =>
          patch(threadId, { customSnooze: { focusReturn: ctrl.focusReturn ?? "thread-options" } }),
        ),
      }),
    );
  if (ctrl.sub === "auto-settle") {
    const choose = (enabled) =>
      run(() => {
        if (enabled === autoSettle) return;
        if (invoke) return invoke("threads.setAutoSettle", { enabled });
        if (enabled) neverSettles.delete(threadId);
        else neverSettles.add(threadId);
      });
    return menu({ key, width: 200, label: "Auto-settle behavior" }, [
      menuItem({
        key: "auto-settle-follow",
        title: "Follow settings",
        marked: autoSettle,
        onPress: choose(true),
      }),
      menuItem({
        key: "auto-settle-never",
        title: "Never",
        marked: !autoSettle,
        onPress: choose(false),
      }),
    ]);
  }
  if (ctrl.sub === "group" && groups) return groupMenu(key, thread, groups, invoke, run);
  if (ctrl.sub === "move")
    return menu(
      { key, width: 220, label: "Move to project" },
      projects.map((project) =>
        menuItem({
          key: "move-" + project.id,
          leading: tile(project, 16),
          title: project.title,
          marked: project.id === thread.projectId,
          onPress: run(() => {
            if (project.id !== thread.projectId) patch(threadId, { projectId: project.id });
          }),
        }),
      ),
    );
  if (ctrl.sub === "copy") {
    const copy = (id, symbol, title, text) =>
      text
        ? copyText({ text }, [
            menuItem({ key: "copy-" + id, symbol, title, onPress: run(() => {}) }),
          ])
        : null;
    return menu({ key, width: 200, label: "Copy" }, [
      copy("path", "folder", "Path", thread.worktreePath),
      copy("branch", "branch", "Branch", thread.branch),
      copy("thread-id", "hash", "Thread ID", threadId),
    ]);
  }
  return null;
}

function confirmDelete(thread, invoke, deletion, busy, dismiss, ctrl) {
  const warning = deletion?.warning;
  const checking = !!deletion?.key;
  const discardWorktree = deletion?.discardWorktree;
  const blocked = warning && !discardWorktree;
  const title =
    thread.move?.state === "departed"
      ? "Delete the local copy of “" + thread.title + "”?"
      : "Delete “" + thread.title + "”?";
  return confirmDialog({
    key: "delete-confirm",
    title,
    messageKey: warning ? "delete-warning" : "delete-description",
    message:
      warning ??
      "This permanently deletes the thread, " +
        (deletion?.sideChats === 1
          ? "its side chat, "
          : deletion?.sideChats
            ? "its " + deletion.sideChats + " side chats, "
            : "") +
        "its subagents and unshared Unblock worktrees.",
    focusReturn: ctrl.focusReturn ?? "thread-options",
    cancelKey: "delete-cancel",
    cancelTitle: blocked || busy ? "Close" : "Cancel",
    confirmKey: discardWorktree ? "delete-anyway" : "delete-confirmed",
    confirmTitle: discardWorktree ? "Delete anyway" : "Delete",
    confirmDisabled: busy || checking || (!!invoke && !deletion?.allowed && !discardWorktree),
    onCancel: dismiss,
    onConfirm: blocked
      ? undefined
      : () => {
          if (ctrl.open !== "delete") return;
          if (invoke) return invoke("threads.delete", { discardWorktree });
          patch(thread.threadId, { deleted: true });
          ctrl.close();
        },
  });
}

function handoff(thread, project, machines, ctrl) {
  const chosen =
    machines.find((link) => link.usable && link.name === target) ??
    machines.find((link) => link.usable);
  return sharedPopover(
    {
      key: "handoff",
      role: "dialog",
      label: "Continue on another machine",
      width: 320,
    },
    [
      col({ w: "full", px: menuLayout.rowPad }, [
        label("Continue on another machine", "control", { color: "text-strong", weight: 500 }),
      ]),
      col(
        { w: "full", gap: 2 },
        machines.map((link) =>
          menuItem({
            key: "handoff-" + link.name,
            symbol: link.symbol,
            title: link.name,
            detail: link.usable
              ? undefined
              : link.name + " has no checkout of " + project.title + ".",
            wrapDetail: true,
            marked: link === chosen,
            onPress: link.usable
              ? () => {
                  target = link.name;
                }
              : undefined,
          }),
        ),
      ),
      chosen
        ? col({ w: "full", px: menuLayout.rowPad }, [
            label(
              "Moving sends " +
                chosen.name +
                " this thread's conversation and its work, committed or not, and " +
                chosen.name +
                "'s owner can read all of it. This copy becomes read-only.",
              "meta",
              { wrap: true },
            ),
          ])
        : null,
      dialogActions([
        button({ key: "handoff-cancel", compact: true, title: "Cancel", onPress: ctrl.close }),
        button({
          key: "handoff-move",
          compact: true,
          title: "Move thread",
          disabled: !chosen,
          primary: true,
          onPress: chosen
            ? actWith(ctrl.close, () =>
                patch(thread.threadId, { move: { state: "departed", machine: chosen.name } }),
              )
            : undefined,
        }),
      ]),
    ],
  );
}

function threadTitle(thread, invoke) {
  const threadId = thread.threadId;
  if (renaming !== threadId)
    return label(thread.title, "card", {
      key: "header-title",
      minW: 0,
      shrink: true,
      truncate: true,
    });
  const stop = () => {
    renaming = null;
  };
  return col({ key: "rename-" + threadId + "-frame", grow: 1, minW: 0, maxW: 420 }, [
    textField({
      id: "rename-" + threadId,
      maxLines: 1,
      placeholder: thread.title,
      initial: thread.title,
      selectAll: true,
      transient: true,
      autoFocus: true,
      onSubmit: ({ text }) => {
        const title = text.trim();
        if (title && title !== thread.title) {
          if (invoke) invoke("threads.rename", { title });
          else patch(threadId, { title });
        }
        stop();
      },
      onSubmitBlank: stop,
      onEscape: stop,
    }),
  ]);
}

function optionsPopover(child, onDismiss = close) {
  return anchored(
    {
      key: "popover-thread-options",
      anchor: "options-anchor",
      focusReturn: "thread-options",
      side: "bottom",
      align: "start",
      gap: 6,
      onDismiss,
    },
    [child],
  );
}

function heading(id, project, compact, children) {
  return row(
    {
      key: "header-" + id,
      enter: "none",
      exit: "none",
      grow: 1,
      minW: 0,
      align: "center",
      gap: 8,
    },
    [
      !project
        ? null
        : compact
          ? tooltip({ text: project.title, side: "bottom" }, [
              row({ key: "header-project-tile", label: project.title, shrink: false }, [
                tile(project, 16),
              ]),
            ])
          : tooltip({ text: project.title, side: "bottom" }, [tile(project, 16)]),
      !project || compact
        ? null
        : label(project.title, "body", {
            key: "header-project",
            color: "text-weaker",
            maxW: 160,
            truncate: true,
          }),
      !project || compact
        ? null
        : label("/", "body", { key: "header-slash", color: "icon-weaker", shrink: false }),
      ...children,
    ],
  );
}

/** The thread a subagent works for, which leads back to it. */
function parentCrumb(threadId, parent) {
  if (!parent?.title) return [];
  return [
    tooltip({ text: "Open parent thread", side: "bottom" }, [
      row(
        {
          key: "header-parent",
          role: "button",
          label: "Open parent thread · " + parent.title,
          focusable: true,
          h: 26,
          px: 6,
          mx: -6,
          minW: 40,
          maxW: 220,
          align: "center",
          radius: radius.md,
          hover: "surface-hover",
          press: "surface-press",
          hoverTransition: 0.1,
          onPress: () => patch(threadId, { openThread: parent.threadId }),
        },
        [label(parent.title, "body", { color: "text-weak", minW: 0, truncate: true })],
      ),
    ]),
    label("/", "body", { key: "header-parent-slash", color: "icon-weaker", shrink: false }),
  ];
}

function contextUse(context) {
  const { usedTokens, maxTokens } = context ?? {};
  if (
    !Number.isSafeInteger(usedTokens) ||
    usedTokens < 0 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0
  )
    return null;
  const fraction = Math.min(1, usedTokens / maxTokens);
  return {
    usedTokens,
    maxTokens,
    fraction,
    percent: Math.round(fraction * 100),
    text: "Context used: " + tokens(usedTokens) + " / " + tokens(maxTokens) + " tokens",
  };
}

function contextMeter(context) {
  const use = contextUse(context);
  if (!use) return null;
  return tooltip({ text: use.text, side: "bottom" }, [
    row(
      {
        key: "context",
        role: "meter",
        label: "Context used: " + use.usedTokens + " of " + use.maxTokens + " tokens",
        h: 28,
        px: 6,
        gap: 6,
        align: "center",
        shrink: false,
        enter: "none",
        exit: "none",
      },
      [
        progressRing({
          key: "context-ring",
          fraction: use.fraction,
          w: 14,
          h: 14,
          shrink: false,
        }),
        label(tokens(use.usedTokens), "reference"),
      ],
    ),
  ]);
}

module.exports = function header(
  view,
  { thread, project, projects, groups, compact, panel, connected, browser, snoozePresets },
  machine,
  {
    now,
    machines,
    scripts,
    invoke,
    busy,
    details,
    subagents: tasks,
    notice,
    loadDetails,
    addScript,
    providers,
    folderApps,
    branches,
    openIn = close,
    compactContext,
    find,
    changes,
    onOpenDiff,
    context,
    autoSettle,
    canDelete = !thread.working,
    deletion,
  },
) {
  if (renaming !== thread.threadId) renaming = null;
  if (!invoke) autoSettle = !neverSettles.has(thread.threadId);
  if (sub === "auto-settle" && autoSettle == null) sub = null;
  if (open === "delete" && (!canDelete || (invoke && !deletion))) close();
  const branching = open === "details" && sub === "branch" && !!branches && !!details?.repo;
  if (!branching) branches?.forget();
  function dismissDelete() {
    if (deletion?.warning && !busy) patch(thread.threadId, { deleteError: null });
    close();
  }
  const contextUsage = invoke ? context : usage(thread.threadId);
  const panelSearch = panel === "code" || panel === "terminal";
  const optionsButton = iconButton({
    key: "thread-options",
    title: busy && connected ? "Saving thread changes" : "Thread options",
    symbol: "more",
    iconSize: 14,
    pressed: open === "options" || open === "delete" || open === "handoff",
    color: "text-weak",
    onPress: busy
      ? undefined
      : () => {
          toggle("options");
          if (open === "options" && canDelete) invoke?.("threads.checkDelete");
        },
  });
  const ctrl = headerCtrl(thread.threadId);
  return heading(thread.threadId, project, compact, [
    ...parentCrumb(thread.threadId, thread.parent),
    threadTitle(thread, invoke),
    row({ key: "options-anchor", ml: -15, pl: 15, shrink: false }, [
      find
        ? shortcuts(
            {
              key: "thread-find-shortcut",
              commands: panelSearch ? [] : ["chat.find"],
              onPress: act(find),
            },
            [optionsButton],
          )
        : optionsButton,
    ]),
    notice ?? box({ grow: 1 }),
    toolbarActions([
      compact ? null : contextMeter(contextUsage),
      turnChanges({ checkpoint: changes, onOpenDiff }),
      row({ key: "details-anchor", shrink: false }, [
        iconButton({
          key: "thread-details",
          title: "Thread details",
          symbol: "details",
          pressed: open === "details",
          onPress: busy
            ? undefined
            : () => {
                toggle("details");
                if (open === "details") loadDetails?.();
              },
        }),
      ]),
    ]),
    open === "options"
      ? optionsPopover(
          options(thread, groups, invoke, find, panelSearch, autoSettle, canDelete, deletion, ctrl),
        )
      : null,
    open === "options" && sub
      ? anchored(
          {
            anchor: "options-" + sub,
            onClose: () => (sub = null),
            side: "right",
            align: "start",
            gap: 4,
          },
          [submenu(thread, projects, groups, now, invoke, autoSettle, snoozePresets, ctrl)],
        )
      : null,
    open === "delete" ? confirmDelete(thread, invoke, deletion, busy, dismissDelete, ctrl) : null,
    open === "handoff" ? optionsPopover(handoff(thread, project, machines, ctrl)) : null,
    open === "details" && (machine || details)
      ? anchored(
          {
            key: "popover-thread-details",
            anchor: panel ? "thread-details" : "right-panel",
            focusReturn: "thread-details",
            side: "bottom",
            align: "end",
            gap: 6,
            onDismiss: close,
          },
          [
            detailsMenu({
              machine,
              thread,
              live: details,
              hasScripts: Boolean(scripts?.length),
              addScript,
              sideChats: thread.sideChats ?? details?.sideChats,
              tasks,
              provider: providers?.find((each) => each.id === thread.modelSelection?.instanceId),
              context: contextUsage,
              folderApps,
              compactContext,
              switches: !!branches,
            }),
          ],
        )
      : null,
    open === "details" && sub === "open-in" && folderApps?.apps?.length
      ? anchored(
          {
            key: "popover-open-in",
            anchor: "details-open-in",
            onClose: () => (sub = null),
            side: "bottom",
            align: "end",
            gap: 4,
          },
          [openInMenu(folderApps, openIn)],
        )
      : null,
    branching
      ? anchored(
          {
            key: "popover-branches",
            anchor: "details-branch",
            onClose: () => (sub = null),
            side: "right",
            align: "start",
            gap: 4,
          },
          [branchMenu(branches.look())],
        )
      : null,
    open === "details" && sub === "script" && scripts?.length
      ? anchored(
          {
            key: "project-scripts",
            anchor: "details-script",
            onClose: () => {
              sub = null;
            },
            side: "right",
            align: "start",
            gap: 4,
          },
          [projectScripts(thread.threadId, scripts, Boolean(invoke), browser, addScript)],
        )
      : null,
  ]);
};

module.exports.reset = function reset() {
  close();
  renaming = null;
};

module.exports.closeDetails = function closeDetails() {
  if (open === "details") close();
};

module.exports.confirmingDelete = function confirmingDelete() {
  return open === "delete";
};

module.exports.closeContext = function closeContext() {
  if (ctx) ctx = { ...ctx, open: null, sub: null };
};

module.exports.contextMenu = function contextMenu(
  view,
  { thread, project, projects, groups, token, panel, snoozePresets },
  { now, machines, invoke, busy, find, autoSettle, canDelete = !thread.working, deletion },
) {
  const threadId = thread.threadId;
  if (!ctx || ctx.token !== token) {
    close();
    ctx = { token, threadId, open: "options", sub: null };
  }
  if (!ctx.open) return null;
  if (!invoke) autoSettle = !neverSettles.has(threadId);
  if (ctx.sub === "auto-settle" && autoSettle == null) ctx.sub = null;
  const closeCtx = () => {
    ctx = { token, threadId, open: null, sub: null };
    patch(threadId, { closeThreadMenu: token });
  };
  if (ctx.open === "delete" && (!canDelete || (invoke && !deletion))) {
    closeCtx();
    return null;
  }
  const dismissDelete = () => {
    if (deletion?.warning && !busy) patch(threadId, { deleteError: null });
    closeCtx();
  };
  const ctrl = {
    get open() {
      return ctx?.open ?? null;
    },
    get sub() {
      return ctx?.sub ?? null;
    },
    setSub(key) {
      if (ctx) ctx.sub = key;
    },
    openDialog(kind) {
      if (!ctx) return;
      ctx.open = kind;
      ctx.sub = null;
      if (kind === "handoff") target = null;
    },
    close: closeCtx,
    focusReturn: threadId,
    onRename() {
      patch(threadId, { renameThread: true });
    },
    onHandoff() {
      patch(threadId, { selectThread: true, openHandoff: true });
    },
  };
  const panelSearch = panel === "code" || panel === "terminal";
  const popover = (child, onDismiss = closeCtx) =>
    anchored(
      {
        key: "popover-sidebar-thread-options",
        anchor: threadId,
        focusReturn: threadId,
        side: "right",
        align: "start",
        gap: 4,
        onDismiss,
      },
      [child],
    );
  return box({ key: "sidebar-thread-menu-" + threadId }, [
    ctx.open === "options"
      ? popover(
          options(thread, groups, invoke, find, panelSearch, autoSettle, canDelete, deletion, ctrl),
        )
      : null,
    ctx.open === "options" && ctx.sub
      ? anchored(
          {
            anchor: "options-" + ctx.sub,
            onClose: () => {
              if (ctx) ctx.sub = null;
            },
            side: "right",
            align: "start",
            gap: 4,
          },
          [submenu(thread, projects ?? [], groups, now, invoke, autoSettle, snoozePresets, ctrl)],
        )
      : null,
    ctx.open === "delete"
      ? confirmDelete(thread, invoke, deletion, busy, dismissDelete, ctrl)
      : null,
    ctx.open === "handoff" ? popover(handoff(thread, project, machines, ctrl)) : null,
  ]);
};

module.exports.draft = (project, compact) =>
  heading("new", project, compact, [
    label("New thread", "card", { key: "header-title", minW: 0, truncate: true }),
  ]);
