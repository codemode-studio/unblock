const rpc = require("./rpc");
const terminal = require("./terminal");
const { motion, col, label, button } = require("./view");

const FALLBACK_ERROR = "Terminal request failed. Check the session before trying again.";

function writeControlLoss(message) {
  const lower = message.toLowerCase();
  if (
    lower.includes("does not control terminal") ||
    lower.includes("not the terminal controller") ||
    lower.includes("no longer in control")
  )
    return "occupied";
  if (
    lower.includes("is not a watcher") ||
    lower.includes("has no terminal") ||
    lower.includes("shell exited") ||
    lower.includes("shell failed")
  )
    return "observer";
  return null;
}

module.exports = function session({ threadId, cwd, tab, startIfEmpty }, call, interrupt, open) {
  const invoke = (name, fields = {}) =>
    call("command.invoke", "terminal." + name, { threadId, ...fields });
  let list = invoke("list");
  let sessions = [];
  let opening;
  let pendingScript = tab.scriptId && tab.terminalId == null ? tab.scriptId : null;
  let pendingPreview = pendingScript ? (tab.previewUrl ?? null) : null;
  let runningScript;
  let current;
  let error;
  let readError;
  let detached = false;

  function detach() {
    current?.pty.stop();
    current = null;
    readError = null;
  }

  function watch(info, requestInput = false, allowAutoClaim = true) {
    if (detached || (!requestInput && current?.pty.session.terminalId === info.terminalId)) return;
    detach();
    error = null;
    readError = null;
    const { terminalId } = info;
    if (tab.terminalId !== terminalId) open({ kind: "terminal", id: tab.id, terminalId });
    const claimIfFree =
      info.status === "running" && (requestInput || (allowAutoClaim && info.openedBy === "person"));
    let stream = call("stream.subscribe", "terminal.output", {
      threadId,
      terminalId,
      ...(claimIfFree ? { claimIfFree } : {}),
    });
    let attachmentId;
    let role;
    let control;
    let closing;
    let checking;
    let read;
    let menuRead;
    let dirty = false;
    const writes = new Set();

    function refresh() {
      if (read) dirty = true;
      else read = invoke("read", { terminalId, rows: 120 });
    }
    function release(next) {
      role = next;
      state.pending = null;
      state.draft = "";
      state.revision++;
    }
    const pty = {
      session: info,
      get access() {
        if (!stream || !attachmentId || control || closing || info.status !== "running")
          return undefined;
        return role;
      },
      get writable() {
        return this.access === "controller";
      },
      use() {
        if (current === state && pty.access === "observer") watch(info, true);
      },
      take() {
        if (current !== state || pty.access !== "occupied") return;
        error = null;
        const { cols, rows } = info;
        control = invoke("control", { terminalId, attachmentId, cols, rows });
      },
      stop() {
        if (stream) interrupt(stream);
        stream = null;
        delete info.history;
        delete info.cursor;
        release();
      },
      refreshSessions() {
        if (!menuRead && !opening && !closing) menuRead = { id: invoke("list"), title: info.title };
      },
      submit(value) {
        if (!this.writable || current !== state) return;
        error = null;
        writes.add(
          invoke("write", { terminalId, attachmentId, data: value.replace(/\r?\n/g, "\r") + "\r" }),
        );
      },
      requestEnd(confirm) {
        if (current === state && info.status === "exited") return open({ close: tab.id });
        if (!this.writable || current !== state || checking) return;
        if (confirm) state.confirmEnd = true;
        else checking = invoke("list");
      },
      end() {
        if (!this.writable || current !== state) return;
        menuRead = null;
        closing = invoke("close", { terminalId });
      },
      receive(frame) {
        const { id, result } = frame;
        if (id === checking) {
          checking = null;
          const latest = result?.terminals.find((s) => s.terminalId === terminalId);
          if (this.writable) {
            if (latest?.busy === false) this.end();
            else state.confirmEnd = true;
          }
          return true;
        }
        if (id === menuRead?.id) {
          const { title } = menuRead;
          menuRead = null;
          if (frame.error) {
            state.menuError = rpc.reason(frame.error, "Could not refresh terminal sessions.");
            return true;
          }
          state.menuError = null;
          sessions = result.terminals;
          const index = sessions.findIndex((s) => s.terminalId === terminalId);
          const latest = sessions[index];
          if (latest && info.title === title) info.title = latest.title;
          if (info.status === "running" && latest?.status !== "running") {
            info.status = latest?.status ?? "exited";
            release();
          }
          if (latest) sessions[index] = info;
          if (!sessions.length) state.menu = false;
          return true;
        }
        if (id === stream) {
          if (!frame.chunk) {
            stream = null;
            release();
            if (info.status === "running" && !closing)
              error = rpc.reason(frame.error, "Terminal disconnected. Reopen it to reconnect.");
            return true;
          }
          let needRead = false;
          for (const { item } of result) {
            switch (item.type) {
              case "snapshot":
                Object.assign(info, item.terminal);
                attachmentId = item.attachmentId;
                if (!claimIfFree) role = "observer";
                else if (item.role === "controller") role = "controller";
                else if (item.role === "observer") role = "occupied";
                else if (info.status === "running")
                  error = "Update the kernel to enable terminal input.";
                needRead = true;
                break;
              case "output":
                needRead = true;
                break;
              case "resized":
                info.cols = item.cols;
                info.rows = item.rows;
                needRead = true;
                break;
              case "controller":
                if (item.attachmentId === attachmentId) role = "controller";
                else release(item.attachmentId === null ? "observer" : "occupied");
                break;
              case "title":
                info.title = item.title;
                break;
              case "exited":
                release();
                info.status = "exited";
                if (!closing) needRead = true;
                break;
            }
          }
          if (needRead) refresh();
          return true;
        }
        if (id === read) {
          read = null;
          if (frame.error) {
            readError = rpc.reason(frame.error, FALLBACK_ERROR);
          } else {
            readError = null;
            info.history = result.text;
            info.cursor = result.cursor;
          }
          if (dirty) {
            dirty = false;
            refresh();
          }
          return true;
        }
        if (id === control) {
          control = null;
          if (frame.error) {
            if (role !== "controller") release(role === "occupied" ? "occupied" : "observer");
            error = rpc.reason(frame.error, FALLBACK_ERROR);
          }
          return true;
        }
        if (id === closing) {
          closing = null;
          if (frame.error) {
            error = rpc.reason(frame.error, FALLBACK_ERROR);
          } else {
            detach();
            open({ close: tab.id });
          }
          return true;
        }
        if (writes.delete(id)) {
          if (frame.error) {
            const message = rpc.reason(frame.error, FALLBACK_ERROR);
            error = message;
            if (role === "controller") {
              const lost = writeControlLoss(message);
              if (lost) release(lost);
            }
          }
          return true;
        }
        return false;
      },
    };
    const state = { pty, draft: "", revision: 0, focus: 0 };
    current = state;
  }

  return {
    threadId,
    tabId: tab.id,
    cwd,
    detach() {
      detached = true;
      detach();
    },
    receive(frame) {
      if (frame.id === list) {
        list = null;
        if (!frame.error) {
          sessions = frame.result.terminals;
          if (!current && !pendingScript) {
            const running = sessions.filter((s) => s.status === "running");
            const selected =
              tab.terminalId != null
                ? sessions.find((s) => s.terminalId === tab.terminalId)
                : (running.findLast((s) => s.openedBy === "person") ?? running.at(-1));
            if (selected) watch(selected);
          }
        }
      } else if (frame.id === opening) {
        opening = null;
        if (!frame.error) {
          if (pendingScript) {
            const scriptId = pendingScript;
            const previewUrl = pendingPreview;
            pendingScript = null;
            pendingPreview = null;
            sessions.push(frame.result);
            watch(frame.result, false, false);
            runningScript = invoke("runScript", {
              scriptId,
              terminalId: frame.result.terminalId,
              timeoutSeconds: 300,
            });
            if (previewUrl) open({ kind: "browser", url: previewUrl });
          } else if (current) open({ kind: "terminal", terminalId: frame.result.terminalId });
          else {
            sessions.push(frame.result);
            watch(frame.result);
          }
        }
      } else if (frame.id === runningScript) {
        runningScript = null;
        if (frame.error) error = rpc.reason(frame.error, "Could not run the script.");
        else if (current?.pty.session.status === "running" && current.pty.access === "observer")
          current.pty.use();
        return true;
      } else return current?.pty.receive(frame);
      if (frame.error) error = rpc.reason(frame.error, "Could not open the terminal.");
      return true;
    },
    render(input) {
      const create = () => {
        if (detached || opening || (list && !pendingScript)) return;
        error = null;
        opening = invoke("open", {
          cols: Math.min(1000, Math.max(1, Math.floor((input.width - 28) / 8))),
          rows: Math.min(500, Math.max(1, Math.floor((input.height - 90) / 21))),
        });
      };
      if (pendingScript && !opening && !current && !error) {
        create();
      } else if (startIfEmpty && !list) {
        startIfEmpty = false;
        if (!error && !sessions.length) create();
      }
      const problem = error ?? readError ?? current?.menuError;
      return motion({ w: "full", grow: 1, minH: 0 }, [
        problem
          ? label(problem, "control", {
              key: "terminal-error",
              color: "status-danger",
              pad: 12,
              wrap: true,
              enter: "none",
              exit: "none",
            })
          : null,
        current
          ? terminal({
              ...input,
              open,
              live: current.pty,
              state: current,
              sessions,
              select: (target) =>
                input.terminalIds?.includes(target.terminalId)
                  ? open({ kind: "terminal", terminalId: target.terminalId })
                  : watch(target),
              create: opening ? undefined : create,
            })
          : list || opening
            ? null
            : col({ key: "terminal-empty", grow: 1, w: "full", center: true }, [
                button({
                  key: "terminal-new",
                  title: "New terminal",
                  onPress: create,
                }),
              ]),
      ]);
    },
  };
};
