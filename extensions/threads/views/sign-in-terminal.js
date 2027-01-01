const rpc = require("./rpc");
const terminal = require("./terminal");
const { dialog, iconButton } = require("./view");

const WIDTH = 760;
const HEIGHT = 380;

let serial = 0;

/** An agent's own sign-in program, in a terminal over the page. `target` is where it runs. */
module.exports = function signInTerminal({ invoke, onExit, onFailure }) {
  let current = null;
  /** The calls that close a terminal, and those still opening one that nobody waits for. */
  const closing = new Map();

  function forget() {
    if (!current) return;
    if (current.id) terminal.forget(current.id);
    current = null;
  }

  function run(provider, methodId, target) {
    close();
    current = {
      provider,
      methodId,
      target,
      opening: invoke(target, "terminal.openSignIn", {
        instanceId: provider.id,
        ...(methodId ? { methodId } : {}),
        cols: Math.floor((WIDTH - 28) / 8),
        rows: Math.floor((HEIGHT - 20) / 18),
      }),
    };
  }

  function end(target, { threadId, terminalId }) {
    closing.set(invoke(target, "terminal.close", { threadId, terminalId }), null);
  }

  function close() {
    if (current?.input) end(current.target, current.input);
    else if (current?.opening) closing.set(current.opening, current.target);
    forget();
  }

  function started({ threadId, terminalId }) {
    const machine = current.target?.remote ? current.target.machine : null;
    const input = { threadId, terminalId };
    const at = (relay, kind, name, fields = input) =>
      machine
        ? { id: relay, input: { machine, [kind]: "terminal." + name, input: fields } }
        : { id: "terminal." + name, input: fields };
    Object.assign(current, {
      opening: null,
      input,
      id: `${threadId}-${terminalId}-${++serial}`,
      source: {
        shows: `${threadId}-${terminalId}`,
        stream: at("machines.watch", "stream", "output", { ...input, claimIfFree: true }),
        write: at("machines.call", "command", "write"),
        resize: at("machines.call", "command", "resize"),
        control: at("machines.call", "command", "control"),
      },
    });
  }

  function heard(told) {
    if (!current || told.status !== "exited" || current.exited) return;
    current.exited = true;
    const { provider } = current;
    const signedIn = told.exitCode === 0;
    if (signedIn) close();
    onExit(provider, signedIn);
  }

  return {
    run,
    close,
    forget,
    receive(frame) {
      if (closing.has(frame.id)) {
        const target = closing.get(frame.id);
        closing.delete(frame.id);
        if (frame.result?.terminalId) end(target, frame.result);
        return true;
      }
      if (!current?.opening || frame.id !== current.opening) return false;
      if (frame.error) {
        const { provider } = current;
        forget();
        onFailure(provider, rpc.reason(frame.error, "The terminal couldn’t open."));
      } else started(frame.result);
      return true;
    },
    render() {
      if (!current) return null;
      const { provider, methodId, target, id, source } = current;
      return dialog(
        {
          key: "provider-sign-in-terminal",
          modalKey: "provider-sign-in-terminal-modal",
          title: "Sign in to " + provider.name,
          width: WIDTH,
          height: HEIGHT + 53,
          headerDivider: true,
          flush: true,
          focusReturn: "provider-sign-in",
          trailingHeader: iconButton({
            key: "provider-sign-in-terminal-close",
            title: "Close",
            symbol: "close",
            color: "icon-weak",
            onPress: close,
          }),
        },
        id
          ? [
              terminal.view({
                id,
                source,
                width: WIDTH,
                height: HEIGHT,
                browser: false,
                typing: true,
                name: "Sign in to " + provider.name,
                onState: heard,
                restartTitle: "Try again",
                restart: () => run(provider, methodId, target),
                close,
              }),
            ]
          : [],
      );
    },
  };
};
