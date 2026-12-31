const act = require("@unblock/terminal");
const rpc = require("./rpc");
const terminal = require("./terminal");
const { motion, col, label, button } = require("./view");

let serial = 0;
/** The terminals this window has heard of, so a tab shows its own before it is listed again. */
const known = new Map();

/** The file a path under the checkout names, or null for one elsewhere. */
function inside(path, cwd) {
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const full = "/" + parts.join("/");
  return full.startsWith(cwd + "/") ? full.slice(cwd.length + 1) : null;
}

const last = (path) => path.split("/").findLast(Boolean) || path;

const SHELL = /^-?(?:\S*\/)?(?:(?:ba|z|fi|da|k|tc|c)?sh|nu|pwsh)$/;

/** A shell names itself `user@host:folder`. The folder tells tabs apart, unless it is the checkout. */
function shortTitle(title, cwd) {
  if (SHELL.test(title)) return "Terminal";
  const folder = /^[^\s@]+@[^\s:]+:\s*(.+)$/.exec(title)?.[1];
  if (!folder) return title;
  return last(folder) === last(cwd) ? "Terminal" : last(folder);
}

/** One Terminal tab. `machine` is where its thread runs, when that isn't this one. */
module.exports = function session(
  { threadId, cwd, tab, startIfEmpty, machine },
  call,
  open,
  setTitle,
) {
  const invoke = (name, fields = {}) =>
    call("command.invoke", "terminal." + name, { threadId, ...fields });
  /** A command or stream as the surface asks for it over its own connection. */
  const at = (relay, kind, name, input) =>
    machine
      ? { id: relay, input: { machine, [kind]: "terminal." + name, input } }
      : { id: "terminal." + name, input };
  let list = invoke("list");
  let opening;
  let pendingScript = tab.scriptId && tab.terminalId == null ? tab.scriptId : null;
  let pendingPreview = pendingScript ? (tab.previewUrl ?? null) : null;
  let runningScript;
  let closing;
  let current;
  let error;
  let detached = false;
  /** The shells that tabs show, this one's too. */
  let tabbed = [];

  function detach() {
    if (current) terminal.forget(current.id);
    current = null;
    closing = null;
  }

  function watch(info, claim = info.status === "running" && info.openedBy === "person") {
    if (detached || current?.info.terminalId === info.terminalId) return;
    detach();
    error = null;
    const { terminalId } = info;
    if (tab.terminalId !== terminalId) open({ kind: "terminal", id: tab.id, terminalId });
    const input = { threadId, terminalId };
    current = {
      id: `${threadId}-${tab.id}-${terminalId}-${++serial}`,
      info,
      typing: claim,
      source: {
        shows: `${threadId}-${terminalId}`,
        stream: at("machines.watch", "stream", "output", {
          ...input,
          ...(claim ? { claimIfFree: true } : {}),
        }),
        write: at("machines.call", "command", "write", input),
        resize: at("machines.call", "command", "resize", input),
        control: at("machines.call", "command", "control", input),
      },
    };
  }

  function heard(told) {
    if (!current) return;
    const { info } = current;
    const title = told.title && shortTitle(told.title, cwd);
    if (title && title !== current.title) {
      current.title = title;
      setTitle(title);
    }
    if (told.status === "exited" && !closing) info.status = "exited";
    error = told.error ?? null;
    if (told.status === "away" && told.error && !list) list = invoke("list");
  }

  function end() {
    if (current && !closing) closing = invoke("close", { terminalId: current.info.terminalId });
  }

  function listed(terminals) {
    for (const each of terminals) known.set(each.terminalId, each);
    if (current) {
      const latest = terminals.find((each) => each.terminalId === current.info.terminalId);
      if (!latest) {
        detach();
        error = null;
      }
      return;
    }
    if (pendingScript) return;
    const running = terminals.filter(
      ({ status, terminalId }) => status === "running" && !tabbed.includes(terminalId),
    );
    const selected =
      tab.terminalId != null
        ? terminals.find((each) => each.terminalId === tab.terminalId)
        : (running.findLast((each) => each.openedBy === "person") ?? running.at(-1));
    if (selected) watch(selected);
  }

  function started(info) {
    known.set(info.terminalId, info);
    if (pendingScript) {
      const [scriptId, url] = [pendingScript, pendingPreview];
      pendingScript = pendingPreview = null;
      watch(info, false);
      runningScript = invoke("runScript", {
        scriptId,
        terminalId: info.terminalId,
        timeoutSeconds: 300,
      });
      if (url) open({ kind: "browser", url });
    } else {
      detach();
      watch(info);
    }
  }

  function receive(frame) {
    const { id, result } = frame;
    const failed = (fallback) => {
      if (frame.error) error = rpc.reason(frame.error, fallback);
      return !!frame.error;
    };
    if (id === list) {
      list = null;
      if (!failed("Could not list the terminals.")) listed(result.terminals);
    } else if (id === opening) {
      opening = null;
      if (!failed("Could not open the terminal.")) started(result);
    } else if (id === runningScript) {
      runningScript = null;
      if (!failed("Could not run the script.") && current) act(current.id, "control");
    } else if (id === closing) {
      closing = null;
      if (!failed("Could not close the terminal.")) {
        detach();
        open({ close: tab.id });
      }
    } else return false;
    return true;
  }

  const remembered = known.get(tab.terminalId);
  if (remembered?.threadId === threadId && !pendingScript) watch(remembered);

  return {
    threadId,
    tabId: tab.id,
    cwd,
    machine,
    detach() {
      detached = true;
      detach();
    },
    receive,
    render(input) {
      tabbed = input.terminalIds ?? [];
      const create = () => {
        if (detached || opening || (list && !pendingScript)) return;
        error = null;
        opening = invoke("open", {
          cols: Math.min(1000, Math.max(2, Math.floor((input.width - 28) / 8))),
          rows: Math.min(500, Math.max(1, Math.floor((input.height - 20) / 18))),
        });
      };
      if (pendingScript && !opening && !current && !error) create();
      else if (startIfEmpty && !list) {
        startIfEmpty = false;
        if (!error && !current) create();
      }
      return motion({ w: "full", grow: 1, minH: 0 }, [
        error
          ? label(error, "control", {
              key: "terminal-error",
              color: "status-danger",
              pad: 12,
              wrap: true,
              enter: "none",
              exit: "none",
            })
          : null,
        current
          ? terminal.view({
              ...input,
              id: current.id,
              cwd,
              browser: input.browser,
              source: current.source,
              typing: current.typing,
              name: current.title ?? shortTitle(current.info.title, cwd),
              ending: input.tab.ending === current.info.terminalId,
              onState: heard,
              follow: ({ url, path, line }) => {
                if (url) return open({ kind: "browser", url });
                const file = inside(path, cwd);
                if (file) open({ kind: "code", path: file, line: line ?? null });
              },
              restart: opening ? undefined : create,
              close: () =>
                open({ endTerminal: { id: tab.id, terminalId: current.info.terminalId } }),
              keep: () => open({ kind: "terminal", id: tab.id, ending: null }),
              end,
            })
          : list || opening
            ? null
            : col({ key: "terminal-empty", grow: 1, w: "full", center: true }, [
                button({ key: "terminal-new", title: "New terminal", onPress: create }),
              ]),
      ]);
    },
  };
};
