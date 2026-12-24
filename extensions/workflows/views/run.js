const rpc = require("./rpc");
const { dayAndTime, until } = require("./automation-triggers");
const { took } = require("./automation-runs");
const {
  box,
  button,
  col,
  divider,
  feedback,
  icon,
  iconTextButton,
  input,
  label,
  markdown,
  openUrl,
  radius,
  row,
  shimmer,
} = require("./view");

const FIRST = 10;
const PAGE = 25;
const INDENT = 38;

const STATES = {
  asking: { title: "Waiting for you", symbol: "attention", color: "status-warning" },
  running: { title: "Running", symbol: "working", color: "text-interactive" },
  failed: { title: "Failed", symbol: "failed", color: "status-danger" },
  stuck: { title: "Can’t go on", symbol: "failed", color: "status-danger" },
  completed: { title: "Done", symbol: "passed", color: "status-success" },
  stopped: { title: "Stopped", symbol: "stop", color: "icon-weak" },
  skipped: { title: "Skipped", symbol: "minus", color: "icon-weak" },
};

const KINDS = { step: "terminal", agent: "agent", ask: "ask", wait: "clock", sleep: "clock" };
const kindSymbol = (kind) => KINDS[kind] ?? "clock";

/** Where a run stands. `asks` says whether it has an open question. */
function stateOf(run, asks) {
  if (run.endedAt) return STATES[run.status === "cancelled" ? "stopped" : run.status];
  if (run.retired) return STATES.stuck;
  if (run.status === "paused") return STATES.failed;
  return asks ? STATES.asking : STATES.running;
}

const runTitle = (run, now) => (run.named ? run.title : dayAndTime(Date.parse(run.startedAt), now));

const lasted = ({ startedAt, endedAt }) =>
  took({ startedAt: Date.parse(startedAt), finishedAt: endedAt && Date.parse(endedAt) });

const isNote = (text) => /^[^\n*`#|<>[\]]{1,40}$/.test(text) && !/^(- |\d+\. )/.test(text);

const body = (children, after = 14) =>
  col({ w: "full", pl: INDENT, pr: 12, pb: after, gap: 12, shrink: false }, children);

const actions = (children) => row({ w: "full", gap: 8, wrap: true }, children);

const problem = (value) =>
  label(value, value.includes("\n") ? "reference" : "prose", { color: "text-weak", wrap: true });

const working = (title) =>
  row({ grow: 1, minW: 0 }, [
    shimmer({ minW: 0, shrink: true }, [
      label(title, "control", { color: "text-strong", truncate: true, minW: 0 }),
    ]),
  ]);

const card = (rows) =>
  box({ w: "full", radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false }, [
    col({ w: "full", radius: radius.panel, clip: true }, rows),
  ]);

const block = (first, now, children) =>
  col({ w: "full", shrink: false, ...(now ? { fill: "surface-3" } : {}) }, [
    first ? null : divider(),
    ...children,
  ]);

const links = (question) =>
  question.links?.length
    ? actions(
        question.links.map((link, index) =>
          openUrl({ key: "workflow-link-" + index, url: link.url }, [
            iconTextButton({
              key: "workflow-link-button-" + index,
              title: link.label,
              symbol: "link",
              quiet: true,
              compact: true,
              tooltip: link.url,
            }),
          ]),
        ),
      )
    : null;

/** The run on screen: its steps as a checklist, and what a person can do about the one it is on. */
module.exports = function createRun({ invoke, openThread }) {
  let id = null;
  let data = null;
  let key = null;
  let stale = false;
  let error = null;
  let acting = null;
  let lost = null;
  let reason = null;
  let most = FIRST;
  let version = 0;
  const toggled = new Map();

  function fetch() {
    if (key) stale = true;
    else key = invoke("workflows.get", { runId: id, readable: true });
  }

  function open(next) {
    if (next === id) return;
    id = next;
    data = key = error = reason = lost = null;
    acting = null;
    stale = false;
    most = FIRST;
    version++;
    toggled.clear();
    if (id) fetch();
  }

  function act(command, fields, failure) {
    if (acting) return;
    error = null;
    reason = null;
    acting = {
      ...fields,
      failure,
      status: data.run.status,
      key: invoke(command, { runId: id, ...fields }),
    };
    version++;
  }

  const answer = (question, choice, why) =>
    act(
      "workflows.answer",
      { name: question.name, choice, ...(why ? { reason: why } : {}) },
      "Couldn’t send the answer.",
    );
  const stop = () => act("workflows.cancel", {}, "Couldn’t stop the run.");
  const tryAgain = () => act("workflows.resume", {}, "Couldn’t try again.");

  function receive(frame) {
    if (acting?.key && frame.id === acting.key) {
      acting.key = null;
      if (frame.error) {
        error = rpc.reason(frame.error, acting.failure);
        acting = null;
      }
      version++;
      fetch();
      return true;
    }
    if (!key || frame.id !== key) return false;
    key = null;
    version++;
    if (stale) {
      stale = false;
      fetch();
    } else if (acting && !acting.key) acting = null;
    if (frame.error) error = rpc.reason(frame.error, "Couldn’t read the run.");
    else {
      data = frame.result;
      if (lost?.name && data.questions.some((question) => question.name === lost.name)) {
        error = "The connection was lost before your answer arrived. Choose again.";
      } else if (lost && !lost.name && data.run.status === lost.status) {
        error = "The connection was lost. Try again.";
      }
      lost = null;
    }
    return true;
  }

  const text = (name, value, width) =>
    markdown({
      id: "workflow-" + id + "-" + name,
      text: value,
      selectable: true,
      maxWidth: Math.max(1, width - INDENT - 12),
    });

  const stopButton = (disabled) =>
    button({
      key: "workflow-stop",
      title: "Stop",
      compact: true,
      tooltip: false,
      disabled,
      onPress: stop,
    });

  function choices(question, disabled) {
    const wanted =
      reason?.name === question.name &&
      question.choices.find((choice) => choice.value === reason.choice);
    if (wanted) {
      return col({ w: "full", gap: 8 }, [
        input({
          id: "workflow-reason-" + question.name,
          name: "Why " + wanted.value,
          placeholder: "Why?",
          initial: reason.text,
          transient: true,
          autoFocus: true,
          onChange: ({ text: value }) => {
            reason.text = value;
          },
          onSubmit: () => {
            if (!disabled && reason.text.trim()) answer(question, wanted.value, reason.text.trim());
          },
          onEscape: () => {
            reason = null;
            version++;
          },
        }),
        actions([
          button({
            key: "workflow-reason-send",
            title: wanted.value,
            primary: true,
            compact: true,
            tooltip: false,
            disabled: disabled || !reason.text.trim(),
            onPress: () => answer(question, wanted.value, reason.text.trim()),
          }),
          button({
            key: "workflow-reason-cancel",
            title: "Cancel",
            compact: true,
            tooltip: false,
            onPress: () => {
              reason = null;
              version++;
            },
          }),
        ]),
      ]);
    }
    return actions(
      question.choices.map((choice, index) =>
        button({
          key: "workflow-choice-" + index,
          title: choice.value,
          primary: index === 0,
          compact: true,
          tooltip: choice.description ?? false,
          disabled,
          onPress: () => {
            if (choice.needsReason) {
              reason = { name: question.name, choice: choice.value, text: "" };
              version++;
            } else answer(question, choice.value);
          },
        }),
      ),
    );
  }

  function line({ name, symbol, color, title, busy, note, threadId, onPress }) {
    return row(
      {
        key: "workflow-step-" + name,
        ...(onPress
          ? { role: "button", label: title, focusable: true, hover: "surface-hover", onPress }
          : {}),
        w: "full",
        minH: 40,
        px: 12,
        py: 6,
        gap: 12,
        align: "center",
        shrink: false,
      },
      [
        icon(symbol, color, 14),
        busy
          ? working(title)
          : label(title, "control", { grow: 1, minW: 0, wrap: true, color: "text-strong" }),
        threadId
          ? button({
              key: "workflow-thread-" + name,
              title: "Open thread",
              quiet: true,
              compact: true,
              tooltip: false,
              onPress: () => openThread(threadId),
            })
          : null,
        note ? label(note, "meta", { shrink: false }) : null,
      ],
    );
  }

  function stepRow(step, { now, connected, width, stopper }) {
    const { run } = data;
    const name = step.name;
    const disabled = !connected || !!acting;
    const question = step.status === "running" && data.questions.find((each) => each.name === name);
    if (question?.choices) {
      return [
        line({ name, symbol: "attention", color: "status-warning", title: question.title }),
        body([
          question.text ? text(name, question.text, width) : null,
          links(question),
          run.retired ? stopButton(disabled) : choices(question, disabled),
        ]),
      ];
    }
    if (step.status === "running" && !run.endedAt) {
      const wakes = step.kind === "sleep" && Date.parse(step.detail);
      return [
        line({
          name,
          symbol: "working",
          color: "text-interactive",
          title: step.title,
          busy: true,
          threadId: step.threadId,
          note: wakes ? "until " + dayAndTime(wakes, now).replace(/^T/, "t") : null,
        }),
      ];
    }
    const failed = step.status === "failed";
    const cut = failed && step.detail === "cancelled";
    const given = cut ? null : step.text;
    const note = !failed && given && isNote(given) ? given : null;
    const more = given && !note ? given : null;
    const shown = more && (toggled.get(name) ?? step === stopper);
    const [symbol, color] = cut
      ? ["stop", "icon-weak"]
      : failed
        ? ["failed", "status-danger"]
        : [kindSymbol(step.kind), "icon-base"];
    return [
      line({
        name,
        symbol,
        color,
        title:
          step.kind === "ask" && !failed
            ? step.choice
              ? "You chose " + step.choice
              : "Nobody answered in time"
            : step.title,
        threadId: step.threadId,
        note: note ?? lasted(step),
        onPress: more
          ? () => {
              toggled.set(name, !shown);
              version++;
            }
          : undefined,
      }),
      shown || step === stopper
        ? body([
            shown ? (failed ? problem(more) : text(name, more, width)) : null,
            step === stopper ? retry(disabled, now) : null,
          ])
        : null,
    ];
  }

  function retry(disabled, now) {
    const { retired, resumesAt } = data.run;
    return row({ w: "full", gap: 8, align: "center", wrap: true }, [
      retired
        ? null
        : button({
            key: "workflow-try-again",
            title: "Try again",
            primary: true,
            compact: true,
            tooltip: false,
            disabled,
            onPress: tryAgain,
          }),
      stopButton(disabled),
      !retired && resumesAt
        ? label("Tries again " + until(Date.parse(resumesAt), now), "meta")
        : null,
    ]);
  }

  /** The checklist, newest steps first to draw when there are many. */
  function render(state) {
    if (!data) return feedback("workflow-run-error", error);
    const { run, steps, stepsLeftOut } = data;
    const paused = run.status === "paused" && !run.endedAt;
    const stopper = paused ? steps.findLast((step) => step.status === "failed") : undefined;
    const from = Math.max(0, steps.length - most);
    const minute = Math.floor(state.now / 60000);
    const headed = from > 0 || stepsLeftOut > 0;
    const rows = steps.slice(from).map((step, index) => {
      const first = !headed && index === 0;
      const going = step.status === "running" || step === stopper;
      return state.memo(
        "workflow-step-" + id + "-" + step.name,
        [
          first,
          step.status,
          step.endedAt,
          step.title,
          step.threadId,
          step.text,
          step.choice,
          toggled.get(step.name) ?? "",
          state.width,
          minute,
          going ? [version, state.connected, !!reason?.text.trim()].join() : "",
        ],
        () =>
          block(
            first,
            step === stopper || data.questions.some((question) => question.name === step.name),
            stepRow(step, { ...state, stopper }),
          ),
      );
    });
    const earlier = Math.min(PAGE, from);
    const top = from
      ? row(
          {
            key: "workflow-steps-earlier",
            role: "button",
            label: "Show " + earlier + " earlier",
            focusable: true,
            hover: "surface-hover",
            w: "full",
            h: 40,
            center: true,
            onPress: () => {
              most += PAGE;
            },
          },
          [label("Show " + earlier + " earlier", "control")],
        )
      : stepsLeftOut
        ? row({ w: "full", h: 40, center: true }, [
            label(stepsLeftOut + " earlier steps aren’t shown", "meta"),
          ])
        : null;
    const broken = paused && !stopper;
    return col({ w: "full", gap: 12, shrink: false }, [
      feedback("workflow-run-error", error, {
        dismiss: () => {
          error = null;
        },
      }),
      run.retired
        ? feedback(
            "workflow-run-retired",
            "The version this run started with is gone. Stop it and run the workflow again.",
          )
        : null,
      rows.length || broken
        ? card([
            top,
            ...rows,
            broken
              ? block(!headed && !rows.length, true, [
                  line({
                    name: "@broken",
                    symbol: "failed",
                    color: "status-danger",
                    title: "It couldn’t go on",
                  }),
                  body([
                    run.detail ? problem(run.detail) : null,
                    retry(!state.connected || !!acting, state.now),
                  ]),
                ])
              : null,
          ])
        : null,
      run.status === "stopped" && run.detail
        ? label(run.detail, "prose", { key: "workflow-run-ending", wrap: true })
        : null,
    ]);
  }

  return {
    open,
    id: () => id,
    run: () => data?.run,
    asks: () => !!data?.questions.length,
    changed: (runId) => {
      if (runId === id) fetch();
    },
    stop,
    acting: () => !!acting,
    receive,
    render,
    follow: () => {
      if (id && !key) fetch();
    },
    disconnect: () => {
      lost = acting ?? lost;
      key = acting = null;
      stale = false;
      version++;
    },
  };
};
module.exports.stateOf = stateOf;
module.exports.runTitle = runTitle;
module.exports.kindSymbol = kindSymbol;
