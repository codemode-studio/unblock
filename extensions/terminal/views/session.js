const rpc = require("./rpc");
const terminal = require("./terminal");
const { motion, col, label, button, progress } = require("./view");

module.exports = function session({ threadId, cwd, startIfEmpty }, call, interrupt) {
  const invoke = (name, fields = {}) =>
    call("command.invoke", "terminal." + name, { threadId, ...fields });
  let list = invoke("list");
  let sessions = [];
  let opening;
  let current;
  let error;
  let detached = false;

  function detach() {
    current?.pty.stop();
    current = null;
  }

  function watch(info, requestInput = false) {
    if (detached || (!requestInput && current?.pty.session.terminalId === info.terminalId)) return;
    detach();
    error = null;
    const { terminalId } = info;
    const claimIfFree = info.status === "running" && (requestInput || info.openedBy === "person");
    let stream = call("stream.subscribe", "terminal.output", {
      threadId,
      terminalId,
      ...(claimIfFree ? { claimIfFree } : {}),
    });
    let attachmentId;
    let role;
    let control;
    let closing;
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
        role = undefined;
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
      end() {
        if (!this.writable || current !== state) return;
        menuRead = null;
        closing = invoke("close", { terminalId });
      },
      receive(frame) {
        const { id, result } = frame;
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
          } else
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
                  refresh();
                  break;
                case "output":
                  refresh();
                  break;
                case "resized":
                  info.cols = item.cols;
                  info.rows = item.rows;
                  refresh();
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
                  if (!closing) refresh();
                  break;
              }
            }
          return true;
        }
        if (id === read) {
          read = null;
          if (!frame.error) {
            info.history = result.text;
            info.cursor = result.cursor;
          }
          if (dirty) {
            dirty = false;
            refresh();
          }
        } else if (id === control) control = null;
        else if (id === closing) {
          closing = null;
          if (!frame.error) {
            detach();
            list = invoke("list");
          }
        } else if (!writes.delete(id)) return false;
        if (frame.error) {
          release(role === "occupied" ? "occupied" : "observer");
          error = rpc.reason(
            frame.error,
            "Terminal request failed. Check the session before trying again.",
          );
        }
        return true;
      },
    };
    const state = { pty, draft: "", revision: 0 };
    current = state;
  }

  return {
    threadId,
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
          if (!current) {
            const running = sessions.filter((s) => s.status === "running");
            const selected = running.findLast((s) => s.openedBy === "person") ?? running.at(-1);
            if (selected) watch(selected);
          }
        }
      } else if (frame.id === opening) {
        opening = null;
        if (!frame.error) {
          sessions.push(frame.result);
          watch(frame.result);
        }
      } else return current?.pty.receive(frame);
      if (frame.error) error = rpc.reason(frame.error, "Could not open the terminal.");
      return true;
    },
    render(input) {
      const create = () => {
        if (detached || opening || list) return;
        error = null;
        opening = invoke("open", {
          cols: Math.max(1, Math.floor((input.width - 28) / 8)),
          rows: Math.max(1, Math.floor((input.height - 90) / 21)),
        });
      };
      if (startIfEmpty && !list) {
        startIfEmpty = false;
        if (!error && !sessions.length) create();
      }
      const problem = error ?? current?.menuError;
      return motion({ w: "full", grow: 1, minH: 0 }, [
        problem
          ? label(problem, "control", {
              key: "terminal-error",
              color: "status-danger",
              pad: 12,
              wrap: true,
            })
          : null,
        current
          ? terminal({
              ...input,
              live: current.pty,
              state: current,
              sessions,
              select: watch,
              create: opening ? undefined : create,
            })
          : col({ key: "terminal-empty", grow: 1, w: "full", center: true }, [
              list || opening
                ? progress("terminal-loading", opening ? "Starting terminal" : "Loading terminals")
                : button({
                    key: "terminal-new",
                    title: "New terminal",
                    onPress: create,
                  }),
            ]),
      ]);
    },
  };
};
