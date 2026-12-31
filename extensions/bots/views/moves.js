const rpc = require("./rpc");
const { confirmDialog } = require("./view");

const quoted = (names) =>
  names
    .map((name) => "“" + name + "”")
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");

/** What the window calls a bot: its machine's link, unless it is on this one, and its id there. */
const BOT = /^(?:([^/]+)\/)?(bot-[^/]+)$/;

/**
 * Moves bots between the machines of `homes`, and finds those that moved: each of `watched`, what
 * the window calls the bots it still needs, is followed from machine to machine until one lists it.
 */
module.exports = function createBotMoves({
  homes,
  invoke,
  isLaptop,
  watched,
  onArrived,
  onOutOfReach,
}) {
  let asked = null;
  /** The bots that their machine no longer lists, and the last one known to have had each. */
  const lost = new Map();

  /** Why a routine of `bot` does less where it goes. */
  function routinesText(bot, to) {
    const routines = homes
      .at(bot.link)
      .routines.of(bot)
      .filter(({ enabled }) => enabled !== false);
    const hooked = routines.filter(({ triggers }) => triggers.some((t) => t.kind === "webhook"));
    const names = quoted(hooked.map(({ name }) => name));
    const off =
      hooked.length === 1
        ? ` ${names} arrives turned off, because its webhook address changes.`
        : hooked.length
          ? ` ${names} arrive turned off, because their webhook addresses change.`
          : "";
    const sleeps =
      routines.length > hooked.length && isLaptop(to)
        ? ` Routines wait while ${to.title} sleeps.`
        : "";
    return off + sleeps;
  }

  function start(bot) {
    asked.error = null;
    asked.key = invoke("bots.move", {
      machine: homes.keyOf(homes.at(bot.link)),
      bot: bot.botId,
      to: homes.keyOf(asked.to.home),
    });
  }

  function find(entry) {
    const { id, link, machine, botId, label } = entry;
    const home = machine ? homes.on(machine) : homes.at(link);
    if (!home) return machine && onOutOfReach(id, label);
    const there = homes.windowId(home.link, botId);
    if (homes.find(there)) {
      lost.delete(id);
      return onArrived(id, there);
    }
    if (entry.key || entry.isKnown || !home.loaded || home.away) return;
    entry.key = home.invoke("bots.whereabouts", { bot: botId });
  }

  function found(entry, { result, error }) {
    entry.key = null;
    const { state, machine, label, bot: botId } = error ? {} : result;
    const isNews = state === "moved" && !entry.passed.has(machine);
    entry.isKnown = !isNews;
    if (isNews) {
      entry.passed.add(machine);
      Object.assign(entry, { machine, label, botId });
      find(entry);
    } else if (state !== "here" && state !== "moving") onOutOfReach(entry.id);
  }

  return {
    /** Asks before moving `bot` to `to`, one of `homes.machines()`. */
    ask(bot, to) {
      asked = { bot: bot.id, to, key: null, error: null };
    },
    dialog(bot, canMove) {
      if (asked?.bot !== bot.id || bot.moving) return null;
      const { to, key, error } = asked;
      return confirmDialog({
        key: "bot-move-dialog",
        title: "Move " + bot.name + " to " + to.title + "?",
        message:
          error ??
          (bot.routines?.length
            ? "Its chat, memory and routines move too."
            : "Its chat and memory move too.") + routinesText(bot, to),
        confirmTitle: "Move",
        danger: false,
        disabled: !!key,
        confirmDisabled: !canMove,
        focusReturn: "bot-options",
        onCancel: () => {
          asked = null;
        },
        onConfirm: () => start(bot),
      });
    },
    /** Looks for the watched bots that are gone from their machine. */
    follow() {
      const ids = new Set(watched());
      for (const id of lost.keys()) if (!ids.has(id)) lost.delete(id);
      for (const id of ids) {
        const [, link, botId] = BOT.exec(id) ?? [];
        if (!botId || homes.find(id)) lost.delete(id);
        else if (!lost.has(id) && homes.at(link)?.loaded)
          lost.set(id, { id, link, botId, key: null, passed: new Set() });
      }
      lost.forEach(find);
    },
    receive(frame) {
      const entry = lost.values().find(({ key }) => key && key === frame.id);
      if (entry) found(entry, frame);
      else if (asked?.key && frame.id === asked.key) {
        asked.key = null;
        if (frame.error) asked.error = rpc.reason(frame.error, "Couldn’t move the bot.");
        else asked = null;
      } else return false;
      return true;
    },
    disconnect() {
      lost.clear();
      if (!asked?.key) return;
      asked.key = null;
      asked.error = "Connection lost. Try again.";
    },
  };
};
