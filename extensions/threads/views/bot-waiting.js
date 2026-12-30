const rpc = require("./rpc");

const AGAIN_MS = 10_000;

/** The link of the machine a bot is on, none for this one, and its id there, by what the window calls it. */
const linkOf = (bot) => (bot.includes("/") ? bot.slice(0, bot.indexOf("/")) : undefined);
const ownId = (bot) => bot.slice(bot.indexOf("/") + 1);

/** The messages this machine keeps for bots on others until they take them. */
function createWaiting({ call }) {
  let stream = null;
  let rows = null;
  let error = null;
  const changing = new Set();

  function ask(id, input) {
    error = null;
    changing.add(call("command.invoke", id, input));
  }

  function change(item) {
    if (item._tag === "Snapshot") rows = new Map(item.documents.map((row) => [row.id, row]));
    else if (item._tag === "Put") rows.set(item.document.id, item.document);
    else if (item._tag === "Deleted") rows.delete(item.key);
  }

  return {
    follow() {
      stream ??= call("stream.subscribe", "bots.waiting", {});
    },
    isKnown: () => rows !== null,
    has: (messageId) => rows.values().some((row) => row.messageId === messageId),
    /** What waits for the bot `ownId` at the machine `home`, but for the message `sending` now. */
    of: (home, id, sending) =>
      [...(rows?.values() ?? [])]
        .filter((row) => row.machine === home && row.bot === id && row.messageId !== sending)
        .toSorted((a, b) => a.at - b.at),
    error: () => error,
    dismiss() {
      error = null;
    },
    remove({ machine, bot, messageId }) {
      ask("bots.cancelWaiting", { machine, bot, messageId });
    },
    again({ machine, bot, messageId, text, mode, mentions }) {
      ask("bots.enqueue", {
        machine,
        bot,
        messageId,
        text,
        ...(mode && { mode }),
        ...(mentions && { mentions }),
      });
    },
    receive(frame) {
      if (stream && frame.id === stream) {
        if (frame.chunk) for (const { item } of frame.result) change(item);
        else {
          const ended = stream;
          setTimeout(() => {
            if (stream === ended) stream = null;
          }, AGAIN_MS);
        }
        return true;
      }
      if (!changing.delete(frame.id)) return false;
      if (frame.error) error = rpc.reason(frame.error, "Couldn’t change the waiting message.");
      return true;
    },
    offline() {
      stream = null;
      rows = null;
      changing.clear();
    },
  };
}

module.exports = { createWaiting, linkOf, ownId };
