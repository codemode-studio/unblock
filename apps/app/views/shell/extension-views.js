const takeCalls = require("@unblock/extensionCalls");
const takeFailures = require("@unblock/extensionFailures");
const rpc = require("./rpc");
const {
  button,
  col,
  divider,
  extensionView,
  feedback,
  icon,
  label,
  pageHeader,
  radius,
  windowDrag,
} = require("./view");

const PAGE_WIDTH = 980;
const lost = "Connection lost. Check the result before trying again.";

function scroll(id, pad, children) {
  return col(
    {
      key: "extension-scroll-" + id,
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      align: "center",
      px: pad,
      py: pad,
      enter: "none",
      exit: "none",
    },
    children,
  );
}

/** The pages and right-panel tabs that extensions add, each drawn from its own view. */
module.exports = function createExtensionViews({ ctx, invoke, subscribe, unsubscribe }) {
  const shown = new Map();
  const pending = new Map();
  const errors = new Map();
  const reports = new Set();
  let drawn = new Set();

  function list(slot) {
    return (ctx.views ?? [])
      .filter((view) => view.slot === slot)
      .toSorted((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  }

  function find(id) {
    return ctx.views?.find((view) => view.id === id && view.slot);
  }

  function follow(view) {
    let state = shown.get(view.id);
    if (!state)
      shown.set(view.id, (state = { stream: null, ended: false, item: null, error: null }));
    drawn.add(view.id);
    if (view.stream && !state.stream && !state.ended && !state.error && ctx.connected)
      state.stream = subscribe(view.stream, {});
    return state;
  }

  /** Before each drawing: runs what the views asked for. */
  function begin() {
    collect();
    drawn = new Set();
  }

  /** After each drawing: stops following the views it left out. */
  function settle() {
    for (const [id, { stream }] of shown) {
      if (drawn.has(id)) continue;
      if (stream) unsubscribe(stream);
      shown.delete(id);
      errors.delete(id);
    }
  }

  function collect() {
    for (const { view: id, command, input } of takeCalls()) {
      const view = find(id);
      if (!view) continue;
      if (typeof command !== "string" || !command.startsWith(view.extensionId + ".")) {
        errors.set(id, "This view can only run commands of its own extension.");
      } else if (!ctx.connected) {
        errors.set(id, "Reconnect before trying this.");
      } else {
        errors.delete(id);
        pending.set(invoke(command, input ?? {}), id);
      }
    }
  }

  /** Tells the kernel which views began or stopped failing to draw, for the agents building them. */
  function report() {
    if (!ctx.connected) return;
    for (const { view, revision, error } of takeFailures() ?? [])
      reports.add(invoke("extensions.reportView", { view, revision, error: error ?? null }));
  }

  /** Whether `frame` only answers a report, which changes nothing on screen. */
  function heard(frame) {
    return reports.delete(frame.id);
  }

  function receive(frame) {
    if (pending.has(frame.id)) {
      const id = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.error)
        errors.set(id, rpc.interrupted(frame.error) ? lost : rpc.reason(frame.error, lost));
      return true;
    }
    for (const state of shown.values()) {
      if (!state.stream || state.stream !== frame.id) continue;
      if (frame.chunk) state.item = frame.result.at(-1)?.item ?? state.item;
      else {
        state.stream = null;
        state.ended = !frame.error;
        if (frame.error) state.error = rpc.reason(frame.error, "Couldn’t read this view’s data.");
      }
      return true;
    }
    return false;
  }

  /** An extension that loaded again answers its streams anew. */
  function reloaded(extensionId) {
    for (const [id, state] of shown) {
      if (find(id)?.extensionId !== extensionId) continue;
      if (state.stream) unsubscribe(state.stream);
      state.stream = state.error = null;
      state.ended = false;
    }
  }

  function disconnect() {
    for (const state of shown.values()) {
      state.stream = state.error = null;
      state.ended = false;
    }
    for (const id of pending.values()) errors.set(id, lost);
    pending.clear();
    reports.clear();
  }

  function content(view, width, height, thread) {
    const state = follow(view);
    const { id, title, source, revision } = view;
    return col({ key: "extension-view-" + id, w: width, gap: 16, shrink: false }, [
      errors.has(id)
        ? feedback("extension-view-error", errors.get(id), {
            dismiss: () => errors.delete(id),
          })
        : null,
      state.error
        ? feedback("extension-view-data", state.error, {
            action: button({
              key: "extension-view-retry",
              title: "Retry",
              compact: true,
              onPress: () => {
                state.error = null;
              },
            }),
          })
        : null,
      extensionView(
        {
          id,
          source,
          revision,
          explain: true,
          file: view.entry,
          input: { id, title, width, height, item: state.item, ...(thread ? { thread } : {}) },
        },
        [
          label("Couldn’t draw " + title, "control", {
            key: "extension-view-failed",
            wrap: true,
            color: "text-strong",
          }),
        ],
      ),
    ]);
  }

  function page(id, chrome) {
    const view = find(id);
    if (!view) return null;
    const pad = chrome.pageWidth < 640 ? 16 : 32;
    const width = Math.min(PAGE_WIDTH, Math.max(280, chrome.pageWidth - 2 * pad));
    return col(
      {
        key: "page-extension-view",
        w: "full",
        h: "full",
        grow: 1,
        minW: 0,
        minH: 0,
        clip: true,
        radius: radius.panel,
        exit: "none",
      },
      [
        windowDrag([
          pageHeader({ key: "page-extension-view-header", inset: chrome.headerInset }, [
            icon(view.icon ?? "extensions", "icon-base", 16, "extensions"),
            label(view.title, "card", { truncate: true, minW: 0, grow: 1 }),
          ]),
        ]),
        divider(),
        scroll(id, pad, [content(view, width, chrome.height - 65 - 2 * pad)]),
      ],
    );
  }

  function panel(id, width, height, thread) {
    const view = find(id);
    if (!view) return null;
    return scroll(id, 16, [
      content(view, width - 32, height, {
        threadId: thread.threadId,
        projectId: thread.projectId ?? null,
      }),
    ]);
  }

  return { list, find, begin, settle, report, heard, receive, reloaded, disconnect, page, panel };
};
