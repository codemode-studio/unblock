const {
  anchored,
  box,
  button,
  chord,
  col,
  copyText,
  icon,
  iconButton,
  label,
  menu,
  menuLayout,
  menuRow,
  menuDivider,
  menuItem,
  menuItems,
  progressRing,
  radius,
  row,
  shortcuts,
  textField,
  tile,
} = require("./view");
const { snoozeTimes } = require("./time");
const { git, patch, usage } = require("./thread");

let open = null;
let sub = null;
let renaming = null;
let target = null;
const pinnedFrom = new Map();
const snoozedFrom = new Map();
const neverSettles = new Set();

function tokens(count) {
  return count >= 1000 ? (count / 1000).toFixed(1).replace(/\.0$/, "") + "K" : String(count);
}

function toggle(name) {
  open = open === name ? null : name;
  sub = null;
}

function close() {
  open = null;
  sub = null;
}

function waitsOnYou(thread) {
  return ["approval", "input", "request"].includes(thread.needsYou);
}

function chevron(direction = "right") {
  return row({ w: 10, h: 10, center: true, rotate: direction === "down" ? 90 : 0 }, [
    icon("right", "text-weaker", 10),
  ]);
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
      15,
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

function projectScripts(threadId, scripts) {
  return menu(
    { key: "details-script-menu", width: 214, label: "Project scripts" },
    scripts.map((script) =>
      menuItem({
        key: "script-" + script.id,
        symbol: script.icon === "lint" ? "check" : script.icon,
        title: script.name,
        detail: script.command,
        onPress: act(() =>
          patch(threadId, {
            openPanel: { kind: "terminal", title: script.name, command: script.command },
          }),
        ),
      }),
    ),
  );
}

function detailsMenu(machine, threadId, live) {
  const repo = live ? live.repo : git(threadId);
  const changes = repo?.base && (repo.additions || repo.deletions);
  const option = menuItems(sub, (key) => (sub = key));
  return menu({ key: "thread-details-menu", width: 300, label: "Thread details" }, [
    machine?.name || machine?.error
      ? menuItem({
          key: "details-machine",
          symbol: "laptop",
          title: machine.name ?? machine.error,
          readOnly: true,
          height: 34,
          trailing: machine.name ? [box({ w: 6, h: 6, radius: 3, fill: "status-success" })] : null,
        })
      : null,
    !live || live.folder
      ? menuItem({
          key: "details-folder",
          symbol: "folder",
          title: "Open folder",
          height: 34,
          onPress: act(() => patch(threadId, { openPanel: "files" })),
        })
      : null,
    live
      ? null
      : option({
          key: "details-script",
          symbol: "terminal",
          title: "Run project script",
          height: 34,
          submenu: "script",
        }),
    repo?.branch || changes || live?.gitError ? menuDivider() : null,
    live?.gitError
      ? label(live.gitError, "control", {
          key: "details-error",
          color: "status-danger",
          wrap: true,
          pad: 10,
        })
      : null,
    repo?.branch
      ? menuItem({
          key: "details-branch",
          symbol: "branch",
          title: repo.branch,
          readOnly: true,
          titleStyle: "reference",
          height: 34,
          trailing: live ? null : [chevron("down")],
        })
      : null,
    repo?.pullRequest ? pullRequest(repo.pullRequest, threadId) : null,
    repo && !live
      ? menuItem({
          key: "details-commit",
          symbol: "commit",
          title: "Commit",
          height: 34,
          disabled: !repo.uncommitted,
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
          title: "Changes vs " + repo.base,
          height: 34,
          trailing: [
            repo.additions
              ? label("+" + repo.additions, "reference", { color: "status-success" })
              : null,
            repo.deletions
              ? label("−" + repo.deletions, "reference", { color: "status-danger" })
              : null,
          ],
        })
      : null,
  ]);
}

function act(run) {
  return () => {
    run();
    close();
  };
}

function options(thread, invoke, find, panelSearch, autoSettle, canDelete, deletion) {
  const action = (command, fixture) => act(invoke ? () => invoke(command) : fixture);
  const settled = thread.section === "settled";
  const threadId = thread.threadId;
  const departed = thread.move?.state === "departed";
  const pinned = thread.section === "pinned";
  const option = menuItems(sub, (key) => {
    sub = key;
  });
  const item = (key, symbol, title, onPress) =>
    option({ key: "options-" + key, symbol, title, onPress });
  const more = (key, symbol, title, disabled) =>
    option({ key: "options-" + key, symbol, title, submenu: key, disabled });
  return menu({ key: "thread-options-menu", width: 280, label: "Thread options" }, [
    option({
      key: "options-find",
      onPress: find ? act(find) : undefined,
      symbol: "find",
      title: "Find in thread",
      trailing: panelSearch
        ? undefined
        : [label(chord("F"), "reference", { size: 11, lineHeight: 14 })],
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
    item(
      "rename",
      "rename",
      "Rename thread",
      departed
        ? undefined
        : act(() => {
            renaming = threadId;
          }),
    ),
    invoke ? null : item("regenerate", "regenerate", "Regenerate title"),
    invoke ? null : more("move", "move", "Move to project", thread.working || departed),
    invoke
      ? null
      : item(
          "handoff",
          "handoff",
          "Continue on another machine",
          thread.working || waitsOnYou(thread) || thread.move
            ? undefined
            : () => {
                open = "handoff";
                sub = null;
                target = null;
              },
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
            if (open !== "options") return;
            if (!deletion) invoke?.("threads.checkDelete");
            open = "delete";
            sub = null;
          }
        : undefined,
    }),
  ]);
}

function submenu(thread, projects, now, invoke, autoSettle) {
  const threadId = thread.threadId;
  const key = "options-" + sub + "-menu";
  if (sub === "snooze")
    return menu(
      { key, width: 220, label: "Snooze" },
      snoozeTimes(invoke ? Date.now() : Date.parse(now)).map((time) =>
        menuItem({
          key: "snooze-" + time.id,
          title: time.title,
          trailing: [label(time.when, "meta")],
          onPress: act(() => {
            const until = time.until.toISOString();
            if (invoke) return invoke("threads.snooze", { until });
            snoozedFrom.set(threadId, thread.section);
            patch(threadId, { section: "snoozed", wakesAt: until });
          }),
        }),
      ),
    );
  if (sub === "auto-settle") {
    const choose = (enabled) =>
      act(() => {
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
  if (sub === "move")
    return menu(
      { key, width: 220, label: "Move to project" },
      projects.map((project) =>
        menuItem({
          key: "move-" + project.id,
          leading: tile(project, 16),
          title: project.title,
          marked: project.id === thread.projectId,
          onPress: act(() => {
            if (project.id !== thread.projectId) patch(threadId, { projectId: project.id });
          }),
        }),
      ),
    );
  if (sub === "copy") {
    const copy = (id, symbol, title, text) =>
      text
        ? copyText({ text }, [
            menuItem({ key: "copy-" + id, symbol, title, onPress: act(() => {}) }),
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

function confirmDelete(thread, invoke, deletion, busy) {
  const warning = deletion?.warning;
  const checking = deletion?.key && !warning;
  const discardWorktree = deletion?.discardWorktree;
  const title =
    thread.move?.state === "departed"
      ? "Delete the local copy of “" + thread.title + "”?"
      : "Delete “" + thread.title + "”?";
  return col(
    {
      key: "delete-confirm",
      role: "alertdialog",
      label: title,
      w: 300,
      pad: 14,
      gap: 12,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "overlay",
    },
    [
      col({ w: "full", gap: 6 }, [
        label(title, "control", {
          color: "text-strong",
          weight: 500,
          wrap: true,
        }),
        label(
          checking
            ? "Checking the worktree…"
            : (warning ??
                "This permanently deletes the thread, its side chats, subagent threads and checkpoints. Unblock also removes their unshared managed worktrees, including ignored files and temporary branches."),
          "meta",
          {
            key: warning ? "delete-warning" : "delete-description",
            minH: checking ? 64 : undefined,
            color: warning ? "status-danger" : "text-weaker",
            wrap: true,
            enter: "none",
            exit: "none",
          },
        ),
      ]),
      row({ w: "full", gap: 8, justify: "end" }, [
        menuRow({ id: "delete-cancel", autoFocus: true }, [
          button({ key: "delete-cancel", title: "Cancel", disabled: busy, onPress: close }),
        ]),
        row({ minW: checking ? 120 : undefined, justify: "center" }, [
          warning && !discardWorktree
            ? button({
                key: "delete-recheck",
                title: "Check again",
                disabled: !!deletion.key,
                onPress: () => invoke("threads.checkDelete", { recheck: true }),
              })
            : button({
                key: discardWorktree ? "delete-anyway" : "delete-confirmed",
                title: discardWorktree ? "Delete anyway" : "Delete",
                danger: true,
                disabled: busy || (!!invoke && !deletion?.allowed && !discardWorktree),
                onPress: () => {
                  if (open !== "delete") return;
                  if (invoke) return invoke("threads.delete", { discardWorktree });
                  patch(thread.threadId, { deleted: true });
                  close();
                },
              }),
        ]),
      ]),
    ],
  );
}

function handoff(thread, project, machines) {
  const chosen =
    machines.find((link) => link.usable && link.name === target) ??
    machines.find((link) => link.usable);
  return col(
    {
      key: "handoff",
      role: "dialog",
      label: "Continue on another machine",
      w: 320,
      pad: menuLayout.pad,
      gap: 8,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "overlay",
    },
    [
      col({ w: "full", px: menuLayout.rowPad, pt: 6 }, [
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
      row({ w: "full", gap: 8, justify: "end", px: menuLayout.rowPad, pb: 6 }, [
        button({ key: "handoff-cancel", title: "Cancel", onPress: close }),
        button({
          key: "handoff-move",
          title: chosen ? "Move to " + chosen.name : "Move thread",
          primary: true,
          onPress: chosen
            ? act(() =>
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

function optionsPopover(child) {
  return anchored(
    {
      key: "popover-thread-options",
      anchor: "options-anchor",
      focusReturn: "thread-options",
      side: "bottom",
      align: "start",
      gap: 6,
      onDismiss: close,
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
      project ? tile(project, 16) : null,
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

function contextMeter(context) {
  const { usedTokens, maxTokens } = context ?? {};
  if (
    !Number.isSafeInteger(usedTokens) ||
    usedTokens < 0 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0
  )
    return null;
  return row(
    {
      key: "context",
      role: "meter",
      label: "Context used: " + usedTokens + " of " + maxTokens + " tokens",
      h: 28,
      px: 8,
      gap: 6,
      align: "center",
      shrink: false,
      enter: "none",
      exit: "none",
    },
    [
      progressRing({
        key: "context-ring",
        fraction: Math.min(1, usedTokens / maxTokens),
        w: 14,
        h: 14,
        shrink: false,
      }),
      label(tokens(usedTokens), "reference"),
    ],
  );
}

module.exports = function header(
  view,
  { thread, project, projects, compact, panel, connected },
  machine,
  {
    now,
    machines,
    scripts,
    invoke,
    busy,
    details,
    loadDetails,
    find,
    context,
    autoSettle,
    loaded,
    deletion,
  },
) {
  if (renaming !== thread.threadId) renaming = null;
  if (!invoke) autoSettle = !neverSettles.has(thread.threadId);
  if (sub === "auto-settle" && autoSettle == null) sub = null;
  const canDelete = !thread.working && (!invoke || loaded);
  if (open === "delete" && (!canDelete || (invoke && !deletion))) close();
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
  return heading(thread.threadId, project, compact, [
    threadTitle(thread, invoke),
    row({ key: "options-anchor", ml: -15, pl: 15, shrink: false }, [
      find
        ? shortcuts(
            { key: "thread-find-shortcut", keys: panelSearch ? [] : ["mod+f"], onPress: act(find) },
            [optionsButton],
          )
        : optionsButton,
    ]),
    box({ grow: 1 }),
    compact ? null : contextMeter(invoke ? context : usage(thread.threadId)),
    row({ shrink: false }, [
      iconButton({
        key: "thread-details",
        title: "Thread details",
        symbol: "details",
        pressed: open === "details",
        corner: radius.md,
        onPress: busy
          ? undefined
          : () => {
              toggle("details");
              if (open === "details") loadDetails?.();
            },
      }),
    ]),
    open === "options"
      ? optionsPopover(options(thread, invoke, find, panelSearch, autoSettle, canDelete, deletion))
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
          [submenu(thread, projects, now, invoke, autoSettle)],
        )
      : null,
    open === "delete" ? optionsPopover(confirmDelete(thread, invoke, deletion, busy)) : null,
    open === "handoff" ? optionsPopover(handoff(thread, project, machines)) : null,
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
          [detailsMenu(machine, thread.threadId, details)],
        )
      : null,
    open === "details" && sub === "script"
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
          [projectScripts(thread.threadId, scripts)],
        )
      : null,
  ]);
};

module.exports.reset = function reset() {
  close();
  renaming = null;
};

module.exports.draft = (project, compact) =>
  heading("new", project, compact, [
    label("New thread", "card", { key: "header-title", minW: 0, truncate: true }),
  ]);
