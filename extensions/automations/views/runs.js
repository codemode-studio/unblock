const rpc = require("./rpc");
const { choiceMenu, dayAndTime } = require("./automation-triggers");
const {
  button,
  col,
  divider,
  emptyState,
  feedback,
  icon,
  label,
  radius,
  row,
  box,
} = require("./view");

const PAGE = 25;
const MOST = 100;

const STATES = {
  pending: { title: "Waiting to start", symbol: "working", color: "text-interactive" },
  running: { title: "Running", symbol: "working", color: "text-interactive" },
  succeeded: { title: "Passed", symbol: "passed", color: "status-success", past: "Ran" },
  failed: { title: "Failed", symbol: "failed", color: "status-danger" },
  waiting: { title: "Needs you", symbol: "attention", color: "status-warning" },
  missed: { title: "Missed", symbol: "clock", color: "icon-weak" },
  skipped: { title: "Skipped", symbol: "minus", color: "icon-weak" },
};

const stateOf = (run) => STATES[run.status] ?? STATES.pending;
/** Whether a run of it is going or about to, and not only waiting for its hour. */
const isRunning = (automation) =>
  automation?.lastRun?.status === "running" ||
  (automation?.lastRun?.status === "pending" && !automation.waiting);
const historyOf = ({ lastRun, waiting, leftOutAt } = {}) =>
  JSON.stringify([lastRun, waiting, leftOutAt]);
const historyChanged = (before, now) => historyOf(before) !== historyOf(now);
const over = new Set(["failed", "missed", "skipped"]);

const schedulesHere = (automation, local) =>
  !automation.machine || automation.machine === "local" || automation.machine === local?.machine;

function createScheduling({ prefix, invoke, ctx }) {
  const key = prefix + "-move";
  let id = null;
  let owner = null;
  let status = null;
  let reading = null;
  let moving = null;
  let error = null;
  let open = false;

  function read(inspect = false) {
    open = false;
    reading = invoke("automations.scheduling", { automationId: id, ...(inspect && { inspect }) });
  }

  function follow(selected) {
    const automation = ctx.connected ? selected : null;
    if (id === automation?.id && owner === automation?.machine) return;
    if (id !== automation?.id) moving = null;
    id = automation?.id;
    owner = automation?.machine;
    status = reading = error = null;
    open = false;
    if (id && !moving) read();
  }

  function receive(frame) {
    if (reading && frame.id === reading) {
      reading = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t check scheduling.");
      else {
        status = frame.result;
        open = status.targets.length > 0;
      }
      return true;
    }
    if (moving && frame.id === moving) {
      moving = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t move scheduling.");
      read();
      return true;
    }
    return false;
  }

  const local = (automation) =>
    !moving && (status?.local ?? schedulesHere(automation, ctx.localMachine));
  const hint = () => (status && !status.local ? "Run and retry on " + status.name : false);
  const shared = () => status && (status.synced || !status.local || !!status.reason);

  function render(busy) {
    if (!shared() && !error && !moving) return null;
    return col({ w: "full", gap: 6, shrink: false }, [
      row({ w: "full", align: "center", gap: 8 }, [
        icon(
          status && !status.local ? ctx.machineIcons.of(owner) : ctx.machineIcons.here(),
          "icon-weak",
          14,
        ),
        label(
          status ? (status.local ? "Scheduled here" : "Scheduled by " + status.name) : "Scheduling",
          "control",
          {
            grow: 1,
            minW: 0,
            truncate: true,
          },
        ),
        button({
          key,
          title: moving ? "Moving…" : reading ? "Checking…" : "Move schedule",
          trailingSymbol: "down",
          compact: true,
          disabled: busy || !!reading || !!moving,
          onPress: () => {
            error = null;
            read(true);
          },
        }),
      ]),
      feedback(key + "-error", error, {
        dismiss: () => {
          error = null;
        },
      }),
      !error && status?.reason ? label(status.reason, "meta", { wrap: true }) : null,
    ]);
  }

  function menu() {
    if (!open) return null;
    const automationId = id;
    return choiceMenu({
      key: key + "-menu",
      anchor: key,
      title: "Move schedule",
      width: 260,
      options: status.targets.map(({ machine, name }) => ({
        value: machine,
        title: machine === ctx.localMachine?.machine ? "Move here" : name,
      })),
      onDismiss: () => {
        open = false;
      },
      onSelect: (machine) => {
        if (!open || automationId !== id) return;
        open = false;
        moving = invoke("automations.moveSchedule", { automationId, machine });
      },
    });
  }

  return { follow, receive, local, hint, shared, render, menu };
}

function took(run) {
  if (!run.startedAt || !run.finishedAt) return "";
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1000);
  if (seconds < 1) return "";
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

/** What set the run off, as its trigger reported it. */
function causeOf(run, kinds) {
  const event = run.cause ?? run.data?.ref ?? run.data?.topic;
  if (typeof event === "string") return event;
  return run.triggerKind === "manual" ? "By hand" : (kinds.of(run.triggerKind)?.title ?? null);
}

/** An automation's run history. `prefix` starts every key and `working` says a thread is at work. */
function createRunHistory({ prefix, invoke, openThread, working }) {
  let automationId = null;
  let runs = null;
  let runsKey = null;
  let stale = false;
  let retry = null;
  let error = null;
  let most = PAGE;

  function fetch() {
    if (runsKey) {
      stale = true;
      return;
    }
    stale = false;
    runsKey = invoke("automations.runs", { automationId, limit: MOST });
  }

  function follow(id) {
    if (automationId !== id) {
      automationId = id;
      runs = runsKey = retry = error = null;
      most = PAGE;
    }
    if (id) fetch();
  }

  function receive(frame) {
    if (frame.id === runsKey) {
      runsKey = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t load the runs.");
      else runs = frame.result?.runs ?? [];
      if (stale) fetch();
      return true;
    }
    if (retry && frame.id === retry.key) {
      retry = null;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t start the run.");
      else fetch();
      return true;
    }
    return false;
  }

  function runAgain(run) {
    if (retry) return;
    error = null;
    retry = { runId: run.id, key: invoke("automations.retry", { automationId, runId: run.id }) };
  }

  function runRow(run, index, { now, connected, kinds, everyCause, waiting, canRun, hint }) {
    const state = stateOf(run);
    const held =
      run.status !== "pending"
        ? undefined
        : run.trace
          ? "Checking what caused it"
          : run.fromEvent && waiting;
    const cause = everyCause || run.triggerKind !== "schedule" ? causeOf(run, kinds) : null;
    const again = over.has(run.status);
    const open = run.threadId ? () => openThread(run.threadId, run.machine) : undefined;
    return col({ w: "full", shrink: false }, [
      index ? divider() : null,
      row(
        {
          key: prefix + "-run-" + run.id,
          ...(open
            ? {
                role: "button",
                label: "Open thread",
                focusable: true,
                hover: "surface-hover",
                onPress: open,
              }
            : {}),
          w: "full",
          minH: 40,
          px: 12,
          py: run.error ? 8 : 4,
          gap: 10,
          align: "center",
        },
        [
          box({ ...(run.error ? { h: "full", pt: 1 } : {}), shrink: false }, [
            icon(held ? "clock" : state.symbol, held ? "icon-weak" : state.color, 14),
          ]),
          col({ grow: 1, minW: 0, gap: 2 }, [
            row({ w: "full", gap: 10, align: "center" }, [
              label(dayAndTime(run.startedAt ?? run.createdAt, now), "control", {
                color: "text-strong",
                shrink: false,
              }),
              label(
                [held || state.title, run.machineName, cause, run.retryOf && "run again"]
                  .filter(Boolean)
                  .join(" · "),
                "meta",
                {
                  minW: 0,
                  truncate: true,
                },
              ),
            ]),
            run.error
              ? label(run.error, "meta", {
                  key: prefix + "-run-error-" + run.id,
                  color: "text-weak",
                  wrap: true,
                })
              : null,
          ]),
          again
            ? button({
                key: prefix + "-run-again-" + run.id,
                title: "Run again",
                quiet: true,
                compact: true,
                tooltip: hint,
                disabled: !connected || !canRun || !!retry,
                onPress: () => runAgain(run),
              })
            : null,
          open && run.status === "failed"
            ? label(working(run.threadId) ? "Fixing in a thread" : "Open thread", "meta", {
                color: "text-interactive",
                shrink: false,
              })
            : took(run)
              ? label(took(run), "reference", { shrink: false })
              : null,
          open && run.status === "failed" ? icon("right", "text-interactive", 10) : null,
        ],
      ),
    ]);
  }

  /** The latest runs in one card, and a way to the rest. */
  function render(state) {
    if (!runs) return null;
    if (!runs.length) return emptyState({ symbol: "clock", title: "No runs yet" });
    const shown = runs.slice(0, most);
    const shared = [
      Math.floor(state.now / 60000),
      state.connected,
      state.canRun,
      state.hint,
      state.waiting,
      state.kinds.version(),
      retry?.runId ?? "",
    ].join();
    const more = Math.min(PAGE, runs.length - shown.length);
    const memo = state.memo ?? ((_key, _versions, draw) => draw());
    const runsCard = box(
      {
        key: prefix + "-runs-card",
        w: "full",
        radius: radius.panel,
        fill: "surface-1",
        shadow: "raised",
        shrink: false,
      },
      [
        col({ w: "full", radius: radius.panel, clip: true }, [
          ...shown.map((run, index) =>
            memo(
              prefix + "-run-" + run.id,
              [
                shared,
                index === 0,
                run.status,
                run.machineName,
                run.threadId,
                run.error,
                run.finishedAt,
                !!run.trace,
                !!run.threadId && working(run.threadId),
              ],
              () => runRow(run, index, state),
            ),
          ),
          more > 0 ? divider() : null,
          more > 0
            ? row(
                {
                  key: prefix + "-runs-more",
                  role: "button",
                  label: "Show " + more + " more",
                  focusable: true,
                  hover: "surface-hover",
                  w: "full",
                  h: 40,
                  center: true,
                  onPress: () => {
                    most += PAGE;
                  },
                },
                [label("Show " + more + " more", "control")],
              )
            : null,
        ]),
      ],
    );
    return state.title
      ? col({ w: "full", gap: 8, shrink: false }, [label(state.title, "section"), runsCard])
      : runsCard;
  }

  return {
    follow,
    receive,
    render,
    error: () => error,
    dismiss: () => {
      error = null;
    },
    disconnect: () => {
      if (retry) error = "Connection lost. Check the runs before trying again.";
      runsKey = retry = null;
      stale = false;
    },
  };
}

module.exports = {
  createRunHistory,
  createScheduling,
  historyChanged,
  isRunning,
  schedulesHere,
  stateOf,
  took,
};
