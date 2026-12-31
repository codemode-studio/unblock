const { agentIcon, box, col, icon, label, row } = require("./view");
const { displayName, entryOf } = require("./pickers");
const { tokens } = require("./usage-limits");
const subagents = require("./subagents");
const { clock } = require("./time");

const types = new Set([
  "compaction",
  "error",
  "fork",
  "handoff",
  "notification",
  "run_interrupt_result",
  "system_notice",
]);
const restarts = {
  "Server restarted": "Unblock restarted",
  "Server shut down": "Unblock shut down",
};
const outcomes = {
  completed: "Finished",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Stopped",
  updated: "Needs an answer",
};
const wakeSymbols = {
  background_command: "terminal",
  command: "terminal",
  delegated_task: "agent",
  monitor: "eye",
  subagent: "agent",
  system: "reload",
};

function isEvent(item) {
  return types.has(item.type);
}

function interruptDivider(item) {
  const reason = item.message?.trim();
  const rule = () => box({ grow: 1, minW: 16, h: 1, fill: "border-weak" });
  return row(
    {
      key: "interrupt-" + item.id,
      role: "status",
      label: reason ? "Run interrupted. " + reason : "Run interrupted",
      w: "full",
      minH: 24,
      gap: 8,
      align: "center",
    },
    [
      rule(),
      row({ gap: 6, align: "center", minW: 0 }, [
        box(
          {
            w: 12,
            h: 12,
            center: true,
            shrink: false,
            radius: 6,
            border: "text-weaker",
            borderWidth: 1.2,
          },
          [box({ w: 4.5, h: 4.5, radius: 1, fill: "text-weaker" })],
        ),
        label("Run interrupted", "meta", {
          key: "interrupt-" + item.id + "-label",
          color: "text-weaker",
          weight: 500,
          shrink: false,
        }),
        reason
          ? label("· " + reason, "meta", { color: "text-weaker", minW: 0, truncate: true })
          : null,
      ]),
      rule(),
    ],
  );
}

const isAboutAgents = (item) =>
  item.type === "subagent" ||
  (item.type === "notification" && wakeSymbols[item.source.work ?? item.source.kind] === "agent");

/** The subagents a wake is about, or none unless each of them can be named. */
function wokenBy(item, records) {
  if (!isAboutAgents(item)) return [];
  const { source, outcome } = item;
  const known = [...(records?.values() ?? [])];
  const tasks = source.taskIds?.map((id) => records?.get(id));
  if (tasks?.length && tasks.every(Boolean)) return tasks;
  const threads =
    item.threads ?? (source.childThreadId ? [{ threadId: source.childThreadId }] : []);
  const named = threads.map(({ threadId, environmentId, title }) => {
    const record = known.find(({ childThreadId, remoteChild }) =>
      environmentId ? remoteChild?.threadId === threadId : childThreadId === threadId,
    );
    if (record) return record;
    return !environmentId && title && outcome === "completed"
      ? { id: threadId, childThreadId: threadId, title, status: outcome }
      : null;
  });
  return named.every(Boolean) ? named : [];
}

/** The first line a subagent answered with, unless the wake is a question or it is at work again. */
const verdictOf = ({ outcome }, subagent) =>
  outcome === "updated" || subagents.isLive(subagent) ? "" : subagents.said(subagent);

function wake(item, woken, providers, openSubagent) {
  const at = Date.parse(item.startedAt ?? item.completedAt ?? item.updatedAt);
  return col(
    { key: "event-" + item.id, role: "status", label: item.summary, w: "full", shrink: false },
    woken.map((subagent) => {
      const { id, status } = subagent;
      const isOpenable = subagents.opens(subagent);
      const said = outcomes[item.outcome === "updated" ? "updated" : status] ?? outcomes.completed;
      const title = subagents.titleOf(subagent);
      const verdict = verdictOf(item, subagent);
      return row(
        {
          key: "event-" + item.id + "-" + id,
          role: isOpenable ? "button" : undefined,
          label: title + ". " + said + (verdict ? ". " + verdict : ""),
          focusable: isOpenable,
          onPress: isOpenable ? () => openSubagent(subagent) : undefined,
          w: "full",
          h: 24,
          gap: 8,
          align: "center",
          shrink: false,
        },
        [
          subagents.logo(subagent, providers, 16),
          row({ grow: 1, minW: 0, gap: 8, align: "center" }, [
            label(title, "control", { color: "text-strong", minW: 0, truncate: true }),
            verdict
              ? label(verdict, "control", {
                  color: "text-weaker",
                  grow: 1,
                  minW: 80,
                  truncate: true,
                })
              : null,
          ]),
          label(said, "meta", {
            color:
              said === outcomes.failed
                ? "status-danger"
                : said === outcomes.updated
                  ? "status-warning"
                  : "text-weaker",
            shrink: false,
          }),
          at
            ? label(clock(new Date(at)), "meta", {
                color: "text-weaker",
                shrink: false,
                tabular: true,
              })
            : null,
        ],
      );
    }),
  );
}

function line(item, symbol, text, { detail, danger = false, open } = {}) {
  return row(
    {
      key: "event-" + item.id,
      role: open ? "button" : "status",
      label: typeof detail === "string" ? text + ". " + detail : text,
      focusable: !!open,
      onPress: open,
      w: "full",
      minH: 22,
      gap: 6,
      align: typeof detail === "string" ? "start" : "center",
      shrink: false,
    },
    [
      box({ h: 22, center: true, shrink: false }, [
        icon(symbol, danger ? "status-danger" : "text-weaker", 14),
      ]),
      row({ minH: 22, align: "center", shrink: false }, [
        label(text, "control", { color: danger ? "status-danger" : "text-weak", shrink: false }),
      ]),
      typeof detail === "string"
        ? row({ minH: 22, py: 3, grow: 1, minW: 0 }, [
            label(detail, "control", { color: "text-weaker", minW: 0, wrap: true }),
          ])
        : detail,
      open ? icon("right", "text-weaker", 12) : null,
    ],
  );
}

function endpoints(item, providers) {
  const from =
    item.fromModelSelections?.length > 0
      ? item.fromModelSelections
      : item.fromProviderInstanceIds.map((instanceId) => ({ instanceId }));
  return [...from, { instanceId: item.toProviderInstanceId, model: item.toModel }].map(
    ({ instanceId, model }) => {
      const provider = providers.find((each) => each.id === instanceId);
      const entry = entryOf(providers, instanceId, model);
      return {
        id: instanceId,
        driver: provider?.driver ?? instanceId,
        accentColor: provider?.accentColor,
        name: model ? displayName(entry?.model, model) : (provider?.name ?? instanceId),
      };
    },
  );
}

function handoff(item, providers) {
  const failed = item.status === "failed";
  const text = failed
    ? "Context handoff failed"
    : item.status === "pending"
      ? "Context handoff pending"
      : "Context handoff";
  const ends = endpoints(item, providers);
  const detail = row(
    { minW: 0, h: 22, gap: 6, align: "center" },
    ends.flatMap(({ id, driver, accentColor, name }, index) => [
      index === ends.length - 1
        ? label("→", "control", { color: "text-weaker", shrink: false })
        : null,
      row({ minW: 0, gap: 5, align: "center" }, [
        agentIcon(driver, 14, id, accentColor),
        label(index < ends.length - 2 ? name + "," : name, "control", {
          color: "text-strong",
          minW: 0,
          truncate: true,
        }),
      ]),
    ]),
  );
  return line(item, "move", text, { danger: failed, detail });
}

function compaction(item) {
  if (item.status === "failed")
    return line(item, "failed", "Couldn’t compact the context", { danger: true });
  if (item.status !== "completed") return line(item, "restore", "Compacting context");
  const { beforeTokenCount: before, afterTokenCount: after } = item;
  return line(item, "restore", "Context compacted", {
    detail:
      before && after
        ? label(tokens(before) + " → " + tokens(after), "control", {
            color: "text-weaker",
            shrink: false,
          })
        : null,
  });
}

function retrying(item) {
  const { attempt, maxAttempts } = item.retry;
  return line(item, "reload", "Retrying", {
    detail: attempt + (maxAttempts ? " of " + maxAttempts : "") + " · " + item.failure.message,
  });
}

function fork(item, openThread) {
  const source = item.source.type === "run" ? item.source.threadId : null;
  return line(item, "branch", source ? "Forked from the original thread" : "Forked", {
    open: () => openThread(source ?? item.targetThreadId),
  });
}

function draw(item, { providers = [], records, openThread, openSubagent }) {
  switch (item.type) {
    case "compaction":
      return compaction(item);
    case "error":
      return retrying(item);
    case "fork":
      return fork(item, openThread);
    case "handoff":
      return handoff(item, providers);
    case "notification": {
      const woken = wokenBy(item, records);
      if (woken.length) return wake(item, woken, providers, openSubagent);
      const failed = item.outcome === "failed";
      return line(
        item,
        failed ? "failed" : (wakeSymbols[item.source.work ?? item.source.kind] ?? "bell"),
        item.summary,
      );
    }
    case "run_interrupt_result":
      return interruptDivider(item);
    case "system_notice": {
      const restart = restarts[item.title];
      return restart
        ? interruptDivider({ id: item.id, message: restart })
        : line(item, item.level === "error" ? "failed" : "info", item.title ?? "Notice", {
            danger: item.level === "error",
            detail: item.message,
          });
    }
  }
}

/** The switch the next message makes, when it goes to another agent than the last run did. */
function pendingHandoff(runs, selection, providers) {
  if (!selection) return null;
  let last = null;
  for (const run of runs?.values() ?? []) {
    const began =
      run.startedAt || (run.status === "starting" && run.contextHandoffId) || run.completedAt;
    if (run.status === "rolled_back" || !began) continue;
    if (!last || run.ordinal > last.ordinal) last = run;
  }
  const from = last?.modelSelection;
  if (!from || from.instanceId === selection.instanceId) return null;
  const driver = (id) => providers.find((each) => each.id === id)?.driver ?? id;
  if (driver(from.instanceId) === driver(selection.instanceId)) return null;
  return {
    id: "pending-handoff",
    type: "handoff",
    status: "pending",
    fromModelSelections: [from],
    toProviderInstanceId: selection.instanceId,
    toModel: selection.model,
  };
}

/** What `draw` shows of `item` that the item itself doesn't hold. */
function names(item, providers, records) {
  if (item.type === "handoff")
    return endpoints(item, providers)
      .map(({ name }) => name)
      .join("\0");
  if (item.type !== "notification") return "";
  return wokenBy(item, records)
    .map((subagent) =>
      [subagents.titleOf(subagent), subagent.status, verdictOf(item, subagent)].join("\0"),
    )
    .join("\0");
}

module.exports = { draw, isAboutAgents, isEvent, names, pendingHandoff };
