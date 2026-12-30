const {
  agentIcon,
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

const nouns = { subagent: "subagent", command: "command", monitor: "monitor" };

/** What `tasks` are, counted by kind, such as "2 subagents and 1 command". */
function counted(tasks) {
  const kinds = Map.groupBy(tasks, ({ kind }) => nouns[kind] ?? "task");
  const parts = [...kinds].map(
    ([noun, { length }]) => length + " " + noun + (length > 1 ? "s" : ""),
  );
  return [parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(" and ");
}

/** The tasks its agent waits on name the line. What only runs beside them is in the list. */
function sentence(tasks) {
  if (tasks.length === 1) {
    const [{ kind, waits, name }] = tasks;
    return kind === "watch" ? name : (waits ? "Waiting · " : "Running · ") + name;
  }
  const waits = tasks.filter((task) => task.waits);
  if (waits.length) return "Waiting on " + counted(waits);
  const runs = tasks.filter(({ kind }) => kind !== "watch");
  return runs.length ? "Running " + counted(runs) : "Watching " + tasks.length + " pull requests";
}

/** What the subagent heard from last is doing, or else what each task is. */
function doing(tasks) {
  if (tasks.length === 1) return tasks[0].doing;
  const newest = tasks
    .filter((task) => task.doing)
    .toSorted((a, b) => b.updatedAt - a.updatedAt)[0];
  return newest ? newest.name + ": " + newest.doing : tasks.map(({ name }) => name).join(", ");
}

/** Items an agent listed as background work. Once it lists one no more, the work has ended. */
const listed = new Set();

/** What `thread` still runs after its run ended, those its agent waits on first. */
function running({ thread, agents, items, runs, since }) {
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
    const name = task.description || item?.title || command || item?.prompt || item?.toolName;
    found.set(task.taskId, {
      id: task.taskId,
      kind: task.kind,
      waits: holds(task),
      forUser: !!task.needsUserAction,
      name: line(name ?? "Background task"),
      command,
      output:
        item?.type === "command_execution"
          ? { threadId: task.sourceThreadId ?? item.threadId ?? thread?.id, itemId: item.id }
          : null,
      doing: item?.type === "subagent" ? line(item.progress ?? "") : "",
      updatedAt: Date.parse(item?.updatedAt) || 0,
      agent: item?.type === "subagent" ? item : null,
      child: task.childThreadId ?? item?.childThreadId ?? null,
      since: item?.startedAt ?? since,
      leftAt: since,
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
  const unfolded = new Set();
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

  const details = ({ command, output: source }) => {
    const text = source && printed?.itemId === source.itemId ? printed.text : "";
    return col(
      {
        w: "full",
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

  const taskRow = (threadId, task, { alone, open, busy, atOnce }) => {
    const { id, kind, name, since, child } = task;
    const press = child
      ? () => openSubagent({ title: name, childThreadId: child })
      : task.command && !alone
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
            task.agent
              ? agentIcon(task.agent.driver, 16, task.agent.providerInstanceId)
              : icon(SYMBOLS[kind] ?? "terminal", "icon-weaker", 14),
          ]),
          label(name, "control", { color: "text-strong", minW: 0, truncate: true }),
          alone ? null : elapsed(key + "-time", since, "control", { color: "text-weaker" }),
          row({ grow: 1 }, []),
          alone
            ? null
            : row({ shrink: false, ...(open || busy ? {} : { revealOnHover: true }) }, [
                iconButton({
                  key: key + "-stop",
                  title: busy ? "Stopping" : "Stop",
                  ...(busy
                    ? { symbol: "spinner", spinning: true }
                    : { drawn: stopMark("icon-base") }),
                  size: 26,
                  corner: Math.max(0, radius.lg - stopInset),
                  onPress: busy ? undefined : () => stop(threadId, id),
                }),
              ]),
        ],
      ),
      atOnce ? shown : swap({ id: threadId + key, state: shown ? "open" : "closed" }, [shown]),
    ]);
  };

  const lineOf = (threadId, tasks, { open, all, asked, stopAll, list }) => {
    const alone = tasks.length === 1;
    const waits = tasks.some((task) => task.waits);
    const symbol = waits ? "waiting" : (alone && SYMBOLS[tasks[0].kind]) || "terminal";
    const message = sentence(tasks);
    const detail = doing(tasks);
    const since = alone ? tasks[0].since : waits ? tasks[0].leftAt : null;
    const opens = !alone || !!tasks[0].command || !!tasks[0].child;
    return {
      symbol,
      waits,
      version: JSON.stringify([
        tasks,
        open,
        opened.get(threadId),
        open && printed?.text,
        all,
        asked,
      ]),
      draw: () =>
        col({ key: "background-line", w: "full", gap: 2 }, [
          row({ w: "full", h: 28, gap: 8, align: "center" }, [
            row(
              {
                key: "background-toggle",
                ...(opens
                  ? {
                      role: "button",
                      label: (open ? "Hide " : "Show ") + "details",
                      focusable: true,
                      onPress() {
                        if (open) unfolded.delete(threadId);
                        else unfolded.add(threadId);
                      },
                    }
                  : {}),
                grow: 1,
                minW: 0,
                h: "full",
                gap: 8,
                align: "center",
              },
              [
                row({ w: 16, h: 16, center: true, shrink: false }, [
                  icon(symbol, "text-weaker", 14),
                ]),
                label(message, "control", {
                  key: "background-message",
                  color: "text-weak",
                  ...(alone ? { minW: 0, truncate: true } : { shrink: false }),
                }),
                since
                  ? elapsed("background-time", since, "control", { color: "text-weaker" })
                  : null,
                detail && !open
                  ? label(detail, "control", {
                      key: "background-detail",
                      color: "text-weaker",
                      minW: 0,
                      truncate: true,
                    })
                  : null,
                opens
                  ? row({ w: 11, h: 11, center: true, shrink: false, rotate: open ? 90 : 0 }, [
                      icon("right", "text-weaker", 11),
                    ])
                  : null,
              ],
            ),
            row({ mr: -10, shrink: false }, [stopAll()]),
          ]),
          open
            ? alone && tasks[0].command
              ? details(tasks[0])
              : col({ key: "background-list", gap: 2, mx: -8 }, list(tasks, true))
            : null,
        ]),
    };
  };

  return {
    running,
    /** How a subagent under `threadId` is stopped, and whether that was just asked. */
    stopSubagent: (threadId) => ({
      busy: ({ id }) => [...stopping].some(({ taskId }) => taskId === id),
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
     * What `tasks` show: on the island what only the user can finish, and as the last row of the
     * conversation the rest. `islandOpen` says which cards are open.
     */
    shown(threadId, tasks, islandOpen) {
      const forUser = tasks.filter((task) => task.forUser);
      const rest = tasks.filter((task) => !task.forUser);
      const asked = [...stopping].filter((each) => each.threadId === threadId);
      const all = asked.some(({ taskId }) => !taskId);
      const chosenOf = (group) =>
        group.length === 1 ? group[0] : group.find(({ id }) => id === opened.get(threadId));
      const alertOpen = forUser.length > 0 && islandOpen.has("background-work");
      const lineOpen = rest.length > 0 && unfolded.has(threadId);
      const reading = (lineOpen && chosenOf(rest)) || (alertOpen && chosenOf(forUser));
      watch(reading ? reading.output : null);
      const stopAll = () =>
        dock.action({
          key: "background-stop",
          title: all ? "Stopping" : tasks.length > 1 ? "Stop all" : "Stop",
          disabled: all,
          onPress: () => stop(threadId, null),
        });
      const list = (group, atOnce) =>
        group.map((task) =>
          taskRow(threadId, task, {
            alone: group.length === 1,
            open: task === chosenOf(group),
            busy: all || asked.some(({ taskId }) => taskId === task.id),
            atOnce,
          }),
        );
      return {
        alert: forUser.length
          ? {
              key: "background-work",
              tone: "warning",
              symbol: "attention",
              message: "Waiting on you",
              detail: forUser.map(({ name }) => name).join(", "),
              actions: rest.length ? [] : [stopAll()],
              children: [
                col({ key: "background-list", gap: 2, mx: -6, shrink: false }, list(forUser)),
              ],
            }
          : null,
        line: rest.length
          ? lineOf(threadId, rest, { open: lineOpen, all, asked, stopAll, list })
          : null,
      };
    },
  };
};
