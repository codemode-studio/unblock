const rpc = require("./rpc");

/** Hands a task to an agent in an ordinary thread, then opens that thread. */
module.exports = function createAgentRequest({ invoke, openThread }) {
  let pending = null;
  let error = null;

  return {
    busy: () => !!pending,
    error: () => error,
    dismiss: () => {
      error = null;
    },
    /** `text` is what the person asked, and `instructions` what the agent needs to do it. */
    start(text, instructions, { modelSelection, accessMode, onOpen }) {
      if (pending) return;
      error = null;
      pending = {
        text,
        instructions,
        onOpen,
        key: invoke("threads.create", { folder: null, modelSelection, accessMode }),
      };
    },
    receive(frame) {
      if (!pending || frame.id !== pending.key) return false;
      if (frame.error) {
        pending = null;
        error = rpc.reason(frame.error, "Couldn’t start the thread.");
      } else if (pending.threadId) {
        const { threadId, onOpen } = pending;
        pending = null;
        onOpen?.();
        openThread(threadId);
      } else {
        const { threadId } = frame.result;
        pending.threadId = threadId;
        pending.key = invoke("threads.send", {
          threadId,
          text: pending.text,
          instructions: pending.instructions,
        });
      }
      return true;
    },
    disconnect() {
      if (!pending) return;
      pending = null;
      error = "Connection lost. Check your threads before trying again.";
    },
  };
};
