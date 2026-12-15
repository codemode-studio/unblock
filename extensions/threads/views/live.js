const rpc = require("./rpc");
const {
  fieldAction,
  box,
  button,
  col,
  row,
  label,
  textField,
  tile,
  menu,
  menuItem,
  anchored,
  copyText,
} = require("./view");
const timeline = require("./thread");
const { modelSummary } = require("./pickers");
const { composerFrame, sendButton, stopButton, requestComposer } = timeline;
let serial = 1;
const outgoing = [];
let active;
let stream;
let loaded = false;
let items = new Map();
const decisions = new Map();
let run;
const runs = new Map();
let pending;
let loadError;
let commandError;
const unknownOutcome = "Connection lost. Check the thread before trying again.";
let failedText;
let projectId;
let listing;
let catalog;
let providers = [];
let projects;
let choosing = false;

function call(method, id, input) {
  const key = String(++serial);
  outgoing.push({ id: key, method, params: { id, input } });
  return key;
}

function command(id, input, text) {
  if (pending) return;
  commandError = null;
  failedText = null;
  pending = { key: call("command.invoke", id, input), id, text };
}

function resetThread(threadId) {
  stream = null;
  active = threadId;
  loaded = false;
  items.clear();
  decisions.clear();
  loadError = null;
  run = null;
  runs.clear();
}

function subscribe(threadId) {
  if (stream) outgoing.push({ method: "@effect/rpc/Interrupt", params: { requestId: stream } });
  resetThread(threadId);
  if (threadId)
    stream = call("stream.subscribe", "threads.thread", {
      threadId,
      acceptBoundedSnapshot: true,
      acceptTextDeltas: true,
      acceptLiveText: true,
    });
}

function recordDecision(request) {
  if (request.decision) decisions.set(request.id, { decision: request.decision });
  else decisions.delete(request.id);
}

function activeRun() {
  return ["preparing", "starting", "running", "waiting"].includes(run?.status) ? run : null;
}

function apply(item) {
  if (item.kind === "snapshot") {
    loadError = null;
    decisions.clear();
    for (const request of item.projection.runtimeRequests ?? []) recordDecision(request);
    items = new Map(item.projection.visibleTurnItems.map((entry) => [entry.item.id, entry.item]));
    runs.clear();
    for (const r of item.projection.runs) runs.set(r.id, r);
    run = item.projection.runs.findLast((r) => !r.queueHeld && r.status !== "queued");
    loaded = true;
    return true;
  }
  if (item.kind === "event") {
    const { type, payload } = item.event;
    if (type === "run.created" || type === "run.updated") {
      runs.set(payload.id, payload);
      if (
        !payload.queueHeld &&
        payload.status !== "queued" &&
        (!run || run.id === payload.id || payload.ordinal >= run.ordinal)
      )
        run = payload;
      return true;
    }
    if (type === "runtime-request.updated") {
      recordDecision(payload);
      return true;
    }
    if (type !== "turn-item.updated") return false;
    items.set(payload.id, payload);
    return true;
  }
  if (item.kind !== "text-delta" || item.target === "plan") return false;
  const id = item.target === "turn-item" ? item.id : item.mirrorItemId;
  if (!id) return false;
  const record = items.get(id);
  if (!record?.streaming || record.text.length !== item.offset) {
    if (!item.live) subscribe(active);
    return false;
  }
  record.text += item.chunk;
  if (item.done) {
    record.streaming = false;
    record.status = "completed";
  }
  return true;
}

function receive(frame) {
  if (catalog && frame.id === catalog) {
    providers = (frame.result ?? []).map(({ id, driver, models = [], capabilities }) => ({
      id,
      driver,
      models,
      steering: capabilities?.turns?.supportsActiveSteering,
    }));
  } else if (listing && frame.id === listing) {
    listing = null;
    if (frame.error) {
      loadError = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Unable to load projects. Reopen New thread to try again.");
      projects = [];
    } else {
      loadError = null;
      projects = frame.result.projects;
    }
  } else if (stream && frame.id === stream) {
    if (!frame.chunk) {
      loadError = rpc.interrupted(frame.error)
        ? null
        : rpc.reason(frame.error, "Thread updates stopped.");
      loaded = false;
      return;
    }
    let changed = false;
    for (const { item } of frame.result) {
      if (frame.id !== stream) break;
      if (apply(item)) changed = true;
    }
    if (changed && loaded)
      timeline.update(
        active,
        Array.from(items.values(), (item) => ({ item })),
        decisions,
        activeRun(),
        runs,
      );
  } else if (pending && frame.id === pending.key) {
    const { id, text } = pending;
    pending = null;
    if (frame.error) {
      commandError = rpc.interrupted(frame.error)
        ? unknownOutcome
        : rpc.reason(frame.error, "Command failed. Check the thread before trying again.");
      failedText = text;
    } else if (id === "threads.create") {
      const { threadId } = frame.result;
      command("threads.send", { threadId, text }, text);
      return threadId;
    }
  }
}

function offline() {
  if (pending) {
    failedText = pending.text;
    commandError = unknownOutcome;
  }
  pending = null;
  projects = null;
  listing = null;
  catalog = null;
  providers = [];
  outgoing.length = 0;
  resetThread(null);
}

function notice(message) {
  return row({ w: "full", px: 24, py: 12, center: true }, [label(message, "body", { wrap: true })]);
}

function composer(input, request) {
  const { thread, connected, draft, source } = input;
  const threadId = thread?.threadId;
  if (!connected) return notice("Waiting for the kernel…");
  if (!draft && !loaded)
    return loadError
      ? button({
          key: "retry",
          title: "Reconnect",
          onPress() {
            subscribe(threadId);
          },
        })
      : notice("Opening thread…");
  if (pending)
    return notice(
      pending.id === "threads.create"
        ? "Creating thread…"
        : pending.id === "threads.interrupt"
          ? "Stopping…"
          : "Sending…",
    );
  if (draft && !projects) return notice("Loading projects…");
  const project = draft
    ? (projects.find((p) => p.id === (projectId ?? source?.projectId)) ?? projects[0])
    : null;
  const model =
    source && project?.id === source.projectId
      ? source.modelSelection
      : project?.defaultModelSelection;
  if (draft && !project)
    return loadError ? null : notice("Add a project before starting a thread.");

  const running = !draft && activeRun();
  const interrupt = running
    ? stopButton(() => command("threads.interrupt", { threadId, runId: running.id }))
    : null;
  if (request?.type === "approval_request")
    return requestComposer(threadId, request, (decision, feedback) => {
      command("threads.respond", {
        threadId,
        requestId: request.requestId,
        decision,
        ...(feedback ? { feedback } : {}),
      });
    });
  if (request) return composerFrame([label("Answer this question in the CLI.", "body"), interrupt]);
  const field = "composer-" + (draft ? "new" : threadId);
  const selection = model ?? running?.modelSelection ?? thread?.modelSelection;
  const provider = providers.find((p) => p.id === selection?.instanceId);
  return composerFrame([
    draft && !model
      ? label("Set a default model for this project before starting a thread.", "body", {
          wrap: true,
        })
      : textField({
          id: field,
          follow: draft ? undefined : "transcript-" + threadId + "-viewport",
          autoFocus: draft,
          maxLines: 8,
          placeholder: "Ask anything",
          onSubmit: ({ text, primary }) => {
            if (draft)
              command(
                "threads.create",
                {
                  folder: project.workspaceRoot,
                  modelSelection: model,
                  accessMode: "approval-required",
                  workspace: { type: "folder" },
                },
                text,
              );
            else
              command(
                "threads.send",
                { threadId, text, ...(running && primary ? { mode: "queue" } : {}) },
                text,
              );
          },
        }),
    row({ w: "full", gap: 4, align: "center" }, [
      draft
        ? button({
            key: "draft-project",
            title: project.title,
            compact: true,
            onPress() {
              choosing = !choosing;
            },
          })
        : null,
      draft ? label("Current checkout", "control") : null,
      box({ grow: 1 }),
      modelSummary(selection, provider),
      box({ w: 4, shrink: false }),
      running
        ? fieldAction({ field }, [
            interrupt,
            sendButton(field, provider?.steering === false ? "Send" : "Steer"),
            sendButton(field, "Queue"),
          ])
        : draft && !model
          ? null
          : sendButton(field),
    ]),
    draft && choosing
      ? anchored(
          {
            anchor: "draft-project",
            side: "top",
            align: "start",
            gap: 4,
            onDismiss() {
              choosing = false;
            },
          },
          [
            menu(
              { key: "draft-project-menu", width: 220, label: "Project" },
              projects.map((p) =>
                menuItem({
                  key: "draft-project-" + p.id,
                  title: p.title,
                  marked: p.id === project.id,
                  leading: tile(p, 16),
                  onPress() {
                    projectId = p.id;
                    choosing = false;
                  },
                }),
              ),
            ),
          ],
        )
      : null,
  ]);
}

module.exports = {
  render: require("./line"),
  offline,
  receive,
  drain() {
    return outgoing.splice(0);
  },
  thread(view, input) {
    const { thread, connected, draft } = input;
    if (connected && (active !== thread?.threadId || (thread && !stream))) {
      if (!failedText && active !== null) commandError = null;
      projectId = null;
      choosing = false;
      subscribe(thread?.threadId);
    }
    if (connected && !catalog) catalog = call("command.invoke", "threads.providers", {});
    if (!draft) {
      projects = null;
      listing = null;
      projectId = null;
      choosing = false;
    } else if (connected && !projects && !listing)
      listing = call("command.invoke", "projects.list", {});
    return col({ w: "full", minH: 0, grow: 1 }, [
      loadError || commandError
        ? col({ key: "kernel-error", w: "full", px: 24, py: 10, gap: 4 }, [
            loadError ? label(loadError, "body", { color: "status-danger", wrap: true }) : null,
            commandError
              ? label(commandError, "body", { color: "status-danger", wrap: true })
              : null,
            failedText
              ? copyText({ text: failedText }, [
                  button({
                    key: "copy-unsent",
                    title: "Copy submitted text",
                    compact: true,
                    onPress() {
                      failedText = null;
                      commandError = null;
                    },
                  }),
                ])
              : null,
          ])
        : null,
      draft || !loaded
        ? col({ w: "full", minH: 0, grow: 1 }, [box({ grow: 1 }), composer(input)])
        : timeline.render(view, input, null, (request) => composer(input, request)),
    ]);
  },
};
