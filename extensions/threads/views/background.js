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

const holds = (task) => !!task.awaited || (task.kind !== "command" && task.kind !== "monitor");

const line = (text) => text.trim().split("\n", 1)[0];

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
      doing: item?.type === "subagent" ? line(item.progress ?? item.prompt ?? "") : "",
      agent: item?.type === "subagent" ? item : null,
      child: task.childThreadId ?? item?.childThreadId ?? null,
      since: item?.startedAt ?? since,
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

  const details = ({ command, output: source, doing, child, name }) => {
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
        command
          ? col({ w: "full", maxH: commandMost, scrollY: true, shrink: false }, [
              wrapAnywhere({}, [
                label("$ " + command.trim(), "reference", { color: "text-strong", wrap: true }),
              ]),
            ])
          : null,
        text ? output(text) : null,
        doing ? label(doing, "control", { color: "text-weak", truncate: true }) : null,
        child
          ? row({ w: "full" }, [
              row(
                {
                  key: "background-open-thread",
                  role: "button",
                  label: "Open thread",
                  focusable: true,
                  onPress: () => openSubagent({ title: name, childThreadId: child }),
                },
                [label("Open thread", "control", { color: "text-interactive" })],
              ),
            ])
          : null,
      ],
    );
  };

  const taskRow = (threadId, task, { alone, open, busy }) => {
    const { id, kind, name, since } = task;
    const hasDetails = !!(task.command || task.doing || task.child);
    const key = "background-" + id;
    return col({ key, w: "full", shrink: false, exit: "none" }, [
      row(
        {
          key: key + "-row",
          ...(alone || !hasDetails
            ? {}
            : {
                role: "button",
                label: (open ? "Hide " : "Show ") + name,
                focusable: true,
                hover: "surface-hover",
                onPress: () => opened.set(threadId, open ? null : id),
              }),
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
          task.agent
            ? agentIcon(task.agent.driver, 14, task.agent.providerInstanceId)
            : icon(SYMBOLS[kind] ?? "terminal", "icon-weaker", 14),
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
      swap({ id: threadId + key, state: open ? "open" : "closed" }, [
        open && hasDetails
          ? col({ w: "full", pt: 2, pb: 6, pl: 30, pr: 4 }, [details(task)])
          : null,
      ]),
    ]);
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
    /** The island state of `tasks`, or null with none. `islandOpen` says which cards are open. */
    state(threadId, tasks, islandOpen) {
      if (!tasks.length) {
        watch(null);
        return null;
      }
      const forUser = tasks.filter((task) => task.forUser);
      const alone = tasks.length === 1;
      const key = "background-work";
      const isOpen = islandOpen.has(forUser.length ? key : "work");
      const chosen = alone ? tasks[0] : tasks.find(({ id }) => id === opened.get(threadId));
      watch(isOpen && chosen ? chosen.output : null);
      const asked = [...stopping].filter((each) => each.threadId === threadId);
      const all = asked.some(({ taskId }) => !taskId);
      const waits = tasks.some((task) => task.waits);
      return {
        key,
        tone: forUser.length ? "warning" : "neutral",
        symbol: forUser.length ? "attention" : waits ? "waiting" : "terminal",
        message: forUser.length
          ? "Waiting on you"
          : !alone
            ? tasks.length + " running in the background"
            : waits
              ? "Waiting"
              : "Running in the background",
        detail: forUser.length
          ? forUser.map(({ name }) => name).join(", ")
          : alone && tasks[0].agent
            ? tasks[0].name
            : null,
        time:
          alone && !forUser.length
            ? elapsed("background-time", tasks[0].since, "control", { color: "text-weaker" })
            : null,
        actions: [
          dock.action({
            key: "background-stop",
            title: all ? "Stopping" : alone ? "Stop" : "Stop all",
            disabled: all,
            onPress: () => stop(threadId, null),
          }),
        ],
        children: [
          col(
            { key: "background-list", gap: 2, mx: -6, shrink: false },
            tasks.map((task) =>
              taskRow(threadId, task, {
                alone,
                open: task === chosen,
                busy: all || asked.some(({ taskId }) => taskId === task.id),
              }),
            ),
          ),
        ],
      };
    },
  };
};
