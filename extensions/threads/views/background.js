const {
  col,
  elapsed,
  icon,
  iconButton,
  label,
  radius,
  row,
  stopMark,
  swap,
  wrapAnywhere,
} = require("./view");
const dock = require("./dock");
const { spinner } = require("./island");
const rpc = require("./rpc");

const KINDS = {
  command_execution: "command",
  dynamic_tool: "background_task",
  subagent: "subagent",
};
const SYMBOLS = { subagent: "agent", watch: "pull-request" };
const LIVE = new Set(["pending", "running", "waiting"]);
/** Stopping a run ends its commands, which say so just after it does. */
const STOPPED = new Set(["interrupted", "cancelled"]);
const STOPPING_MOST_MS = 10_000;
const commandMost = 160;
const stopInset = 2;

const holds = ({ awaited, kind }) =>
  !!awaited || (kind !== "command" && kind !== "monitor" && kind !== "watch");

const line = (text) => text.trim().split("\n", 1)[0];

/** Whether `text` only repeats `command`, whole or cut, as agents do for one they didn't describe. */
const repeats = (text, command) =>
  !!command &&
  command.trim().startsWith(
    line(text)
      .replace(/(…|\.{3})$/, "")
      .trim(),
  );

const nouns = { subagent: "subagent", command: "command", monitor: "monitor" };

/** What `tasks` are, counted by kind, such as "2 subagents and 1 command". */
function counted(tasks) {
  const kinds = Map.groupBy(tasks, ({ kind }) => nouns[kind] ?? "task");
  const parts = [...kinds].map(
    ([noun, { length }]) => length + " " + noun + (length > 1 ? "s" : ""),
  );
  return [parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(" and ");
}

/**
 * What the pill says of `tasks`. Those the agent waits on name it, not what only runs beside them. A
 * command nobody described is counted, never shown.
 */
function saying(tasks) {
  const waits = tasks.filter((task) => task.waits);
  const runs = tasks.filter(({ kind }) => kind !== "watch");
  const named = waits.length ? waits : runs.length ? runs : tasks;
  const [{ kind, name, described, since, workSince }] = named;
  const alone = named.length === 1;
  if (waits.length)
    return {
      message: alone && described && kind !== "subagent" ? name : "Waiting on " + counted(waits),
      since: workSince ?? since,
    };
  if (kind === "watch")
    return alone
      ? { message: name, since }
      : { message: "Watching " + named.length + " pull requests" };
  if (alone && described) return { message: "Running", detail: name, since };
  return { message: "Running " + counted(runs), since: alone ? since : null };
}

/** Items an agent listed as background work. Once it lists one no more, the work has ended. */
const listed = new Set();

/** What `thread` still runs after its run ended, those its agent waits on first. */
function running({ thread, agents, items, runs, since, workSince }) {
  const found = new Map();
  const own = [...items.values()].filter((item) => {
    const ended = runs.get(item.runId)?.status;
    return (
      KINDS[item.type] &&
      LIVE.has(item.status) &&
      ended !== "rolled_back" &&
      (item.type === "subagent" || !STOPPED.has(ended))
    );
  });
  const add = (task, item) => {
    const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
    const said = task.description || item?.title;
    const name = said || command || item?.prompt || item?.toolName;
    const hasRow = item?.type === "subagent";
    const kind = hasRow ? "subagent" : task.kind;
    found.set(task.taskId, {
      id: task.taskId,
      kind,
      waits: holds({ ...task, kind }),
      forUser: !!task.needsUserAction,
      name: line(name ?? "Background task"),
      described: said ? !repeats(said, command) : !command,
      command,
      output:
        item?.type === "command_execution"
          ? { threadId: task.sourceThreadId ?? item.threadId ?? thread?.id, itemId: item.id }
          : null,
      hasRow,
      child: task.childThreadId ?? item?.childThreadId ?? null,
      since: item?.startedAt ?? since,
      workSince,
    });
  };
  for (const [id, tasks] of agents) {
    if (thread?.activeProviderThreadId && id !== thread.activeProviderThreadId) continue;
    for (const task of tasks) {
      const names = new Set([task.itemId, task.nativeItemId, task.taskId]);
      const item = own.find((each) =>
        [each.id, each.nativeItemRef?.nativeId, each.subagentId].some(
          (name) => name && names.has(name),
        ),
      );
      if (item) listed.add(item.id);
      add(task, item);
    }
  }
  for (const item of own) {
    if (listed.has(item.id) || item.input?.persistent === true) continue;
    const delegated = item.type === "subagent" && item.origin === "app_owned";
    const taskId = (delegated && item.subagentId) || item.nativeItemRef?.nativeId || item.id;
    if (!found.has(taskId)) add({ taskId, kind: KINDS[item.type] }, item);
  }
  for (const { host, repository, number, watch } of thread?.pullRequests ?? []) {
    if (!watch) continue;
    const taskId =
      "pull-request-watch:" + host.toLowerCase() + "/" + repository.toLowerCase() + "#" + number;
    add({
      taskId,
      kind: "watch",
      description: "Watching pull request #" + number,
    });
  }
  return [...found.values()].toSorted((a, b) => Number(b.waits) - Number(a.waits));
}

function output(text) {
  return col(
    { key: "background-output", w: "full", minW: 0, shrink: false },
    text.split("\n").map((content, index) =>
      label(content || " ", "reference", {
        key: "output-" + index,
        color: "text-weak",
        truncate: true,
      }),
    ),
  );
}

/** The background work of one open thread at a time, with the output of the command it shows. */
module.exports = function background({ call, callFor, interrupt, failed, openSubagent }) {
  const opened = new Map();
  const stopping = new Set();
  let printed = null;

  const watch = (target) => {
    if (printed?.itemId === target?.itemId) return;
    if (printed?.stream) interrupt(printed.stream);
    printed = target && {
      itemId: target.itemId,
      text: "",
      stream: call("stream.subscribe", "threads.commandOutput", target),
    };
  };

  /** Stops one task of `owner`, a thread under `threadId`, or with no task all of them. */
  const stop = (threadId, taskId, owner = threadId) => {
    const key = taskId
      ? callFor(threadId)("command.invoke", "threads.stopBackground", { threadId: owner, taskId })
      : call("command.invoke", "threads.interrupt", { threadId });
    const asked = { key, threadId, taskId };
    stopping.add(asked);
    setTimeout(() => stopping.delete(asked), STOPPING_MOST_MS);
  };

  const details = ({ id, command, output: source }) => {
    const text = source && printed?.itemId === source.itemId ? printed.text : "";
    return col(
      {
        key: "background-" + id + "-details",
        w: "full",
        shrink: false,
        px: 10,
        py: 8,
        gap: 6,
        radius: radius.lg,
        fill: "bg-weak",
        border: "border-base",
        borderWidth: 0.5,
      },
      [
        col({ w: "full", maxH: commandMost, scrollY: true, shrink: false }, [
          wrapAnywhere({}, [
            label("$ " + command.trim(), "reference", { color: "text-strong", wrap: true }),
          ]),
        ]),
        text ? output(text) : null,
      ],
    );
  };

  const taskRow = (threadId, task, { folds, open, busy }) => {
    const { id, kind, name, since, child } = task;
    const press = child
      ? () => openSubagent({ title: name, childThreadId: child })
      : task.command && folds
        ? () => opened.set(threadId, open ? null : id)
        : null;
    const shown =
      open && task.command
        ? col({ w: "full", pt: 2, pb: 6, pl: 32, pr: 4 }, [details(task)])
        : null;
    const key = "background-" + id;
    return col({ key, w: "full", shrink: false, exit: "none" }, [
      row(
        {
          key: key + "-row",
          ...(press
            ? {
                role: "button",
                label: (child ? "Open " : open ? "Hide " : "Show ") + name,
                focusable: true,
                hover: "surface-hover",
                onPress: press,
              }
            : {}),
          w: "full",
          h: 30,
          pl: 8,
          pr: stopInset,
          gap: 8,
          align: "center",
          shrink: false,
          radius: radius.lg,
          hoverGroup: true,
        },
        [
          row({ w: 16, h: 16, center: true, shrink: false }, [
            icon(SYMBOLS[kind] ?? "terminal", "icon-weaker", 14),
          ]),
          label(name, "control", { color: "text-strong", minW: 0, truncate: true }),
          elapsed(key + "-time", since, "control", { color: "text-weaker" }),
          row({ grow: 1 }, []),
          row({ shrink: false, ...(open || busy ? {} : { revealOnHover: true }) }, [
            iconButton({
              key: key + "-stop",
              title: busy ? "Stopping" : "Stop",
              ...(busy ? { symbol: "spinner", spinning: true } : { drawn: stopMark("icon-base") }),
              size: 26,
              corner: Math.max(0, radius.lg - stopInset),
              onPress: busy ? undefined : () => stop(threadId, id),
            }),
          ]),
        ],
      ),
      swap({ id: threadId + key, state: shown ? "open" : "closed" }, [shown]),
    ]);
  };

  return {
    running,
    /** How a subagent under `threadId` is stopped, and whether that was just asked. */
    stopSubagent: (threadId) => ({
      busy: ({ id }) =>
        [...stopping].some(
          (asked) => asked.threadId === threadId && (!asked.taskId || asked.taskId === id),
        ),
      run: ({ id, threadId: owner }) => stop(threadId, id, owner),
    }),
    close: () => watch(null),
    offline() {
      printed = null;
      stopping.clear();
    },
    receive(frame) {
      for (const asked of stopping) {
        if (asked.key !== frame.id) continue;
        if (frame.error) {
          stopping.delete(asked);
          failed(asked.threadId, rpc.reason(frame.error, "Couldn’t stop it."));
        }
        return true;
      }
      if (!printed?.stream || frame.id !== printed.stream) return false;
      if (frame.chunk) printed.text = frame.result.at(-1)?.item.text ?? printed.text;
      else printed.stream = null;
      return true;
    },
    /**
     * What the island says of `tasks`, whose card lists those without a row of their own in the
     * conversation, or shows the command of the only one.
     */
    state(threadId, tasks) {
      if (!tasks.length) {
        watch(null);
        return null;
      }
      const forUser = tasks.filter((task) => task.forUser);
      const rowless = tasks.filter(({ hasRow }) => !hasRow);
      const alone = tasks.length === 1;
      const folds = rowless.length > 1;
      const chosen = folds ? rowless.find(({ id }) => id === opened.get(threadId)) : rowless[0];
      const asked = [...stopping].filter((each) => each.threadId === threadId);
      const all = asked.some(({ taskId }) => !taskId);
      const { message, detail, since } = forUser.length
        ? {
            message: "Waiting on you",
            detail: forUser
              .filter(({ described }) => described)
              .map(({ name }) => name)
              .join(", "),
          }
        : saying(tasks);
      const waits = tasks.some((task) => task.waits);
      const works = waits && !forUser.length;
      return {
        key: "background-work",
        tone: forUser.length ? "warning" : "neutral",
        symbol: forUser.length
          ? "attention"
          : waits
            ? "waiting"
            : (alone && SYMBOLS[tasks[0].kind]) || "terminal",
        lead: works ? () => spinner("working-" + threadId) : undefined,
        shimmers: works,
        message,
        detail,
        time: since ? elapsed("background-time", since, "control", { color: "text-weaker" }) : null,
        waits,
        follow: (open) => watch(open ? chosen?.output : null),
        actions: [
          dock.action({
            key: "background-stop",
            title: all ? "Stopping" : alone ? "Stop" : "Stop all",
            disabled: all,
            onPress: () => stop(threadId, null),
          }),
        ],
        children:
          alone && !tasks[0].child
            ? rowless.filter(({ command }) => command).map(details)
            : rowless.length
              ? [
                  col(
                    { key: "background-list", gap: 2, mx: -6, shrink: false },
                    rowless.map((task) =>
                      taskRow(threadId, task, {
                        folds,
                        open: task === chosen,
                        busy: all || asked.some(({ taskId }) => taskId === task.id),
                      }),
                    ),
                  ),
                ]
              : [],
      };
    },
  };
};
