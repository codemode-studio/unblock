const rpc = require("./rpc");

/** What a person can do about the move of a bot: cancel it, take the bot back or dismiss why it failed. */
module.exports = function createBotMoving({ call }) {
  const asked = new Map();
  const errors = new Map();

  const ask = (command, { id, home, botId }) => {
    errors.delete(id);
    asked.set(call("command.invoke", command, { machine: home, bot: botId }), id);
  };
  const isAsking = ({ id }) => asked.values().some((each) => each === id);

  return {
    /** What the island says while `bot` is on its way. */
    state(bot, connected) {
      const { label, isAway, isUnlinked } = bot.moving;
      const act = (key, title, command) => ({
        key,
        title,
        disabled: !connected || isAsking(bot),
        onPress: () => ask(command, bot),
      });
      if (isUnlinked)
        return {
          key: "bot-move-unlinked",
          symbol: "unlink",
          reason: `${label} is no longer linked. ${bot.name} may already live there.`,
          action: act("bot-move-restore", "Restore", "bots.restoreMove"),
        };
      return {
        key: "bot-moving",
        isBusy: true,
        reason: `Moving to ${label}.` + (isAway ? " It isn’t answering." : ""),
        action: act("bot-move-cancel", "Cancel", "bots.cancelMove"),
      };
    },
    /** Why the last move of `bot`, or what was asked about it, failed. */
    error(bot) {
      if (!bot) return null;
      const reason = errors.get(bot.id);
      if (reason) return { key: "bot-move-error", reason, dismiss: () => errors.delete(bot.id) };
      if (!bot.moveFailed) return null;
      const { why, label } = bot.moveFailed;
      return {
        key: "bot-move-failed",
        reason: `Couldn’t move to ${label}. ${why}`,
        dismiss: () => !isAsking(bot) && ask("bots.cancelMove", bot),
      };
    },
    receive(frame) {
      const id = asked.get(frame.id);
      if (!id) return false;
      asked.delete(frame.id);
      if (frame.error) errors.set(id, rpc.reason(frame.error, "Couldn’t change the move."));
      return true;
    },
    offline() {
      asked.clear();
    },
  };
};
