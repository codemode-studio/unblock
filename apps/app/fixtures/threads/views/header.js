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
  menuDivider,
  menuItem,
  radius,
  row,
  textField,
  tile,
} = require("./view");
const { git, patch, usage } = require("./thread");

let open = null;
let sub = null;
let renaming = null;
let target = null;
const pinnedFrom = new Map();
const snoozedFrom = new Map();
const neverSettles = new Set();
const fixtureNow = Date.parse("2026-12-11T15:00:00.000Z");
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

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

function clock(date) {
  return date.getHours() + ":" + String(date.getMinutes()).padStart(2, "0");
}

function at(days, hour) {
  const date = new Date(fixtureNow);
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function snoozeTimes() {
  const today = new Date(fixtureNow).getDate();
  const time = (id, title, until) => ({
    id,
    title,
    until,
    when: until.getDate() === today ? clock(until) : weekdays[until.getDay()] + " " + clock(until),
  });
  const untilMonday = (8 - new Date(fixtureNow).getDay()) % 7 || 7;
  return [
    time("1h", "In 1 hour", new Date(fixtureNow + 3600000)),
    time("3h", "In 3 hours", new Date(fixtureNow + 3 * 3600000)),
    time("evening", "This evening", at(0, 18)),
    time("tomorrow", "Tomorrow", at(1, 9)),
    time("next-week", "Next week", at(untilMonday, 9)),
  ].filter((entry) => entry.until.getTime() > fixtureNow);
}

function links(project) {
  return [
    { machine: "bot-box", label: "bot-box", symbol: "machines", usable: true },
    {
      machine: "donnes-mac",
      label: "donnes-mac",
      symbol: "laptop",
      usable: false,
      reason: "donnes-mac has no checkout of " + project.title + ".",
    },
  ];
}

function waitsOnYou(thread) {
  return ["approval", "input", "request"].includes(thread.needsYou);
}

function chevron(direction = "right") {
  return row({ w: 10, h: 10, center: true, rotate: direction === "down" ? 90 : 0 }, [
    icon("right", "text-weaker", 10),
  ]);
}

function pullRequest(pr) {
  return row(
    {
      key: "pull-request",
      w: "full",
      py: 8,
      px: 10,
      gap: 10,
      radius: radius.md,
      fill: "surface-hover",
    },
    [
      icon("pull-request", "status-success", 15),
      col({ grow: 1, minW: 0, gap: 6 }, [
        label(pr.title, "control", { color: "text-strong", wrap: true }),
        row({ w: "full", gap: 6, align: "center" }, [
          label("#" + pr.number, "reference"),
          pr.checks === "passed"
            ? icon("passed", "status-success", 13)
            : icon("working", "text-interactive", 13),
          box({ grow: 1 }),
          button({ key: "merge", title: "Merge", compact: true }),
        ]),
      ]),
    ],
  );
}

function detailsMenu(machine, repo) {
  const changes = repo && (repo.additions || repo.deletions);
  return menu({ key: "thread-details-menu", width: 300, label: "Thread details" }, [
    menuItem({
      key: "details-machine",
      symbol: "laptop",
      title: machine.name,
      height: 34,
      trailing: [box({ w: 6, h: 6, radius: 3, fill: "status-success" })],
    }),
    menuItem({
      key: "details-folder",
      symbol: "folder",
      title: "Open folder",
      height: 34,
      trailing: [chevron("down")],
    }),
    menuItem({
      key: "details-script",
      symbol: "terminal",
      title: "Run project script",
      height: 34,
      trailing: [chevron("down")],
    }),
    repo ? menuDivider() : null,
    repo
      ? menuItem({
          key: "details-branch",
          symbol: "branch",
          title: repo.branch,
          height: 34,
          trailing: [chevron("down")],
        })
      : null,
    repo?.pullRequest ? pullRequest(repo.pullRequest) : null,
    repo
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

function options(thread) {
  const threadId = thread.threadId;
  const departed = thread.move?.state === "departed";
  const pinned = thread.section === "pinned";
  const item = (key, symbol, title, onPress) =>
    menuItem({ key: "options-" + key, symbol, title, onPress });
  const more = (key, symbol, title, disabled) =>
    menuItem({
      key: "options-" + key,
      symbol,
      title,
      active: sub === key,
      trailing: [chevron()],
      onPress: disabled
        ? undefined
        : () => {
            sub = sub === key ? null : key;
          },
    });
  return menu({ key: "thread-options-menu", width: 280, label: "Thread options" }, [
    menuItem({
      key: "options-find",
      symbol: "find",
      title: "Find in thread",
      trailing: [label(chord("F"), "reference", { size: 11, lineHeight: 14 })],
    }),
    menuDivider(),
    item(
      "pin",
      "pin",
      pinned ? "Unpin thread" : "Pin thread",
      act(() => {
        if (pinned) patch(threadId, { section: pinnedFrom.get(threadId) ?? "active" });
        else {
          pinnedFrom.set(threadId, thread.section);
          patch(threadId, { section: "pinned" });
        }
      }),
    ),
    item(
      "unread",
      "unread",
      thread.unread ? "Mark as read" : "Mark as unread",
      act(() => patch(threadId, { unread: !thread.unread })),
    ),
    thread.section === "snoozed"
      ? item(
          "wake",
          "snoozed",
          "Wake thread",
          act(() =>
            patch(threadId, { section: snoozedFrom.get(threadId) ?? "active", wakesAt: null }),
          ),
        )
      : more("snooze", "snoozed", "Snooze", waitsOnYou(thread)),
    item(
      "settle",
      "settled",
      "Settle thread",
      thread.section === "settled" || thread.working || waitsOnYou(thread)
        ? undefined
        : act(() => patch(threadId, { section: "settled" })),
    ),
    more("auto-settle", "clock", "Auto-settle behavior"),
    menuDivider(),
    item(
      "rename",
      "rename",
      "Rename title",
      departed
        ? undefined
        : act(() => {
            renaming = threadId;
          }),
    ),
    item("regenerate", "regenerate", "Regenerate title"),
    more("move", "move", "Move to project", thread.working || departed),
    menuDivider(),
    item(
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
    more("copy", "copy", "Copy"),
    menuDivider(),
    menuItem({
      key: "options-delete",
      symbol: "delete",
      title: "Delete",
      danger: true,
      onPress: thread.working
        ? undefined
        : () => {
            open = "delete";
            sub = null;
          },
    }),
  ]);
}

function submenu(thread, projects) {
  const threadId = thread.threadId;
  const key = "options-" + sub + "-menu";
  if (sub === "snooze")
    return menu(
      { key, width: 220, label: "Snooze" },
      snoozeTimes().map((time) =>
        menuItem({
          key: "snooze-" + time.id,
          title: time.title,
          trailing: [label(time.when, "meta")],
          onPress: act(() => {
            snoozedFrom.set(threadId, thread.section);
            patch(threadId, { section: "snoozed", wakesAt: time.until.toISOString() });
          }),
        }),
      ),
    );
  if (sub === "auto-settle") {
    const never = neverSettles.has(threadId);
    const choose = (on) =>
      act(() => {
        if (on) neverSettles.delete(threadId);
        else neverSettles.add(threadId);
      });
    return menu({ key, width: 200, label: "Auto-settle behavior" }, [
      menuItem({
        key: "auto-settle-follow",
        title: "Follow settings",
        marked: !never,
        onPress: choose(true),
      }),
      menuItem({ key: "auto-settle-never", title: "Never", marked: never, onPress: choose(false) }),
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

function confirmDelete(thread) {
  return col(
    {
      key: "delete-confirm",
      role: "alertdialog",
      label: "Delete thread",
      w: 300,
      pad: 14,
      gap: 12,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      col({ w: "full", gap: 6 }, [
        label("Delete “" + thread.title + "”?", "control", {
          color: "text-strong",
          weight: 500,
          wrap: true,
        }),
        thread.worktreePath
          ? label("Its worktree and branch are deleted too.", "meta", { wrap: true })
          : null,
      ]),
      row({ w: "full", gap: 8, justify: "end" }, [
        button({ key: "delete-cancel", title: "Cancel", compact: true, onPress: close }),
        button({
          key: "delete-confirmed",
          title: "Delete",
          danger: true,
          compact: true,
          onPress: act(() => patch(thread.threadId, { deleted: true })),
        }),
      ]),
    ],
  );
}

function handoff(thread, project) {
  const machines = links(project);
  const chosen =
    machines.find((link) => link.usable && link.machine === target) ??
    machines.find((link) => link.usable);
  return col(
    {
      key: "handoff",
      role: "dialog",
      label: "Continue on another machine",
      w: 320,
      pad: 8,
      gap: 8,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      col({ w: "full", px: 10, pt: 6 }, [
        label("Continue on another machine", "control", { color: "text-strong", weight: 500 }),
      ]),
      col(
        { w: "full", gap: 2 },
        machines.map((link) =>
          menuItem({
            key: "handoff-" + link.machine,
            symbol: link.symbol,
            title: link.label,
            detail: link.reason,
            wrapDetail: true,
            marked: link === chosen,
            onPress: link.usable
              ? () => {
                  target = link.machine;
                }
              : undefined,
          }),
        ),
      ),
      chosen
        ? col({ w: "full", px: 10 }, [
            label(
              "Moving sends " +
                chosen.label +
                " this thread's conversation and its work, committed or not, and " +
                chosen.label +
                "'s owner can read all of it. This copy becomes read-only.",
              "meta",
              { wrap: true },
            ),
          ])
        : null,
      row({ w: "full", gap: 8, justify: "end", px: 6, pb: 6 }, [
        button({ key: "handoff-cancel", title: "Cancel", compact: true, onPress: close }),
        button({
          key: "handoff-move",
          title: chosen ? "Move to " + chosen.label : "Move thread",
          primary: true,
          compact: true,
          onPress: chosen
            ? act(() =>
                patch(thread.threadId, { move: { state: "departed", machine: chosen.label } }),
              )
            : undefined,
        }),
      ]),
    ],
  );
}

function threadTitle(thread) {
  const threadId = thread.threadId;
  if (renaming !== threadId)
    return label(thread.title, "card", { minW: 0, shrink: true, truncate: true });
  const stop = () => {
    renaming = null;
  };
  return col({ key: "rename-" + threadId + "-frame", grow: 1, minW: 0, maxW: 420 }, [
    textField({
      id: "rename-" + threadId,
      placeholder: thread.title,
      initial: thread.title,
      transient: true,
      autoFocus: true,
      onSubmit: ({ text }) => {
        patch(threadId, { title: text.trim() });
        stop();
      },
      onSubmitBlank: stop,
      onEscape: stop,
    }),
  ]);
}

function popover(anchor, align, child) {
  return anchored({ anchor, side: "bottom", align, gap: 4, onDismiss: close }, [child]);
}

module.exports = function header(view, { thread, project, projects }, machine) {
  if (renaming !== thread.threadId) renaming = null;
  const context = usage(thread.threadId);
  return row(
    {
      key: "header-" + thread.threadId,
      enter: "none",
      exit: "none",
      grow: 1,
      minW: 0,
      align: "center",
      gap: 8,
    },
    [
      tile(project, 16),
      label(project.title, "body", { color: "text-weaker", maxW: 160, truncate: true }),
      label("/", "body", { color: "icon-weaker", shrink: false }),
      threadTitle(thread),
      iconButton({
        key: "thread-options",
        title: "Thread options",
        symbol: "more",
        size: 26,
        color: "text-weak",
        onPress: () => toggle("options"),
      }),
      box({ grow: 1 }),
      context
        ? row(
            {
              key: "context",
              role: "button",
              label: "Context used: " + context.usedTokens + " of " + context.maxTokens + " tokens",
              h: 28,
              px: 8,
              gap: 6,
              align: "center",
              shrink: false,
            },
            [icon("context", "text-weak", 14), label(tokens(context.usedTokens), "reference")],
          )
        : null,
      row({ shrink: false }, [
        iconButton({
          key: "thread-details",
          title: "Thread details",
          symbol: "details",
          onPress: () => toggle("details"),
        }),
        iconButton({
          key: "right-panel",
          title: "Show right panel",
          symbol: "panel",
        }),
      ]),
      open === "options" ? popover("thread-options", "start", options(thread)) : null,
      open === "options" && sub
        ? anchored(
            {
              anchor: "options-" + sub,
              side: "right",
              align: "start",
              gap: 4,
            },
            [submenu(thread, projects)],
          )
        : null,
      open === "delete" ? popover("thread-options", "start", confirmDelete(thread)) : null,
      open === "handoff" ? popover("thread-options", "start", handoff(thread, project)) : null,
      open === "details" && machine
        ? popover("thread-details", "end", detailsMenu(machine, git(thread.threadId)))
        : null,
    ],
  );
};
