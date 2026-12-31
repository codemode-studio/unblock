const rpc = require("./rpc");
const createRoutines = require("./bot-routines");

const AGAIN_MS = 10_000;
const byAge = (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
const card = ({ id, name, avatar }) => ({ id, name, avatar });

/** What the window calls a bot: its own id on this machine, and its machine's link before it elsewhere. */
const windowId = (link, id) => (link ? link + "/" + id : id);

/** Where the threads a bot starts can run, on the machine it lives on or any. */
const threadPlaces = ({ title, symbol }) => [
  { value: "auto", title: "Auto", symbol: "machines", detail: "The machine with the most room" },
  { value: "home", title, symbol },
];

/**
 * The bots of this machine and of each one it links to at full access, live. A bot is read from and
 * changed at its home, the machine it lives on. The last list of a machine outlives the connection,
 * as cards: who its bots are, so they show while it is off.
 */
function createBotHomes({
  invoke,
  subscribe,
  unsubscribe,
  ctx,
  enabled,
  onListed,
  onFailed,
  onRoutineChanged,
}) {
  const homes = new Map();
  /** Whether this machine has said which machines it links to since the window opened. */
  let linked = false;
  let roster = null;
  let rosterFrom;
  /** The order last asked for, shown until the setting changes from what it was `over`. */
  let placed = null;
  let orderError = null;

  const savedOrder = () => ctx.preferences["bots.order"];
  const order = () => (placed && savedOrder() === placed.over ? placed.ids : savedOrder()) ?? [];

  const machineOf = (link) =>
    link ? { machine: ctx.machineIcons.idOf(link), name: homes.get(link).label } : ctx.localMachine;

  /** `ctx` as the views of a home's routines read it: its projects and its machine. */
  function contextOf(link) {
    if (!link) return ctx;
    return Object.create(ctx, {
      projects: { value: { get: (id) => ctx.projectById.get(link + "/" + id) } },
      projectsReady: { value: false },
      localMachine: { get: () => machineOf(link) },
    });
  }

  function add(link, label) {
    const at = (id, input) => invoke(id, input, undefined, link);
    const context = contextOf(link);
    const home = {
      link,
      label,
      ctx: context,
      invoke: at,
      items: [],
      loaded: false,
      away: false,
      activity: {},
      stream: null,
      /** Whether its stream has said anything, so one that only fails takes its bots off the list. */
      answered: false,
      models: { providers: null, error: null, key: null },
      routines: createRoutines({
        invoke: at,
        subscribe: (id, input) => subscribe(id, input, undefined, link),
        unsubscribe,
        ctx: context,
        onChanged: (automation) => onRoutineChanged(link, automation),
      }),
      machine: () => machineOf(link),
      icon: () => (link ? ctx.machineIcons.linked(link) : ctx.machineIcons.here()),
    };
    homes.set(link, home);
    return home;
  }
  const here = add(undefined);

  function stop(home) {
    if (home.stream) unsubscribe(home.stream);
    home.stream = null;
  }

  function listed(home, isSnapshot = false) {
    roster = null;
    if (home.items.some((bot) => bot.routines?.length) && (home.link || enabled("automations")))
      home.routines.follow();
    else home.routines.hide();
    onListed(home, isSnapshot);
  }

  function follow() {
    if (!enabled("bots")) return;
    for (const home of homes.values()) {
      if (home.stream || (home.link && !linked)) continue;
      home.answered = false;
      home.stream = subscribe("bots.all", {}, undefined, home.link);
    }
  }

  function put(home, bot) {
    const at = home.items.findIndex((each) => each.id === bot.id);
    home.items = at < 0 ? [...home.items, bot].toSorted(byAge) : home.items.with(at, bot);
    listed(home);
  }

  function remove(home, id) {
    home.items = home.items.filter((each) => each.id !== id);
    listed(home);
  }

  function change(home, frame) {
    if (!frame.chunk) {
      home.stream = null;
      if (!home.link) return onFailed(frame.error);
      if (!home.answered) {
        home.items = [];
        listed(home);
      }
      setTimeout(() => ctx.connected && follow(), AGAIN_MS);
      return;
    }
    home.answered = true;
    const isAway = Boolean(frame.away);
    if (home.away !== isAway) {
      home.away = isAway;
      roster = null;
    }
    for (const { item } of frame.result) {
      if (item._tag === "Snapshot") {
        home.loaded = true;
        home.items = item.documents.toSorted(byAge);
        listed(home, true);
      } else if (item._tag === "Put") put(home, item.document);
      else if (item._tag === "Deleted") remove(home, item.key);
    }
  }

  /** The homes whose bots the window lists. */
  const lists = () => [...homes.values()].filter(({ link }) => !link || enabled("machines"));

  function list() {
    const shown = lists();
    const placedAt = new Map(order().map((id, at) => [id, at]));
    const from = [ctx.localMachine?.name, shown.length, ...placedAt.keys()].join("|");
    if (roster && rosterFrom === from) return roster;
    rosterFrom = from;
    const named = new Map();
    for (const home of shown)
      for (const { name } of home.items) {
        if (!named.has(name)) named.set(name, new Set());
        named.get(name).add(home);
      }
    const at = ({ botId }) => placedAt.get(botId) ?? placedAt.size;
    const all = shown.flatMap((home) =>
      home.items.map((bot) => {
        const machine = home.machine()?.name;
        return {
          ...bot,
          id: windowId(home.link, bot.id),
          botId: bot.id,
          link: home.link,
          title: machine && named.get(bot.name).size > 1 ? `${bot.name} (${machine})` : bot.name,
          isAway: home.away,
          isCard: !home.loaded,
        };
      }),
    );
    roster = all.toSorted((a, b) => at(a) - at(b));
    return roster;
  }

  const find = (id) => list().find((bot) => bot.id === id);

  /** How a command names the machine of `home`: its link, or this one's id. */
  const keyOf = (home) => home.link ?? ctx.localMachine?.machine;

  /** The machines a bot can live on, as a menu lists them. */
  const machines = () =>
    lists().map((home) => ({
      home,
      key: home.link ?? "here",
      title: home.machine()?.name ?? "This machine",
      symbol: home.icon(),
      detail: home.away ? "Away" : undefined,
      disabled: home.away || !keyOf(home),
    }));

  function readModels(home) {
    if (!ctx.connected || home.models.key) return;
    home.models = { ...home.models, error: null, key: home.invoke("threads.providers", {}) };
  }

  return {
    here,
    at: (link) => homes.get(link),
    keyOf,
    machines,
    /** The home on the machine with that id. */
    on: (machine) => lists().find((home) => home.machine()?.machine === machine),
    list,
    find,
    windowId,
    /** Lists the bots in the order of `ids`, what the window calls them. */
    reorder(ids) {
      const wanted = [...new Set(ids.map((id) => find(id).botId))];
      orderError = null;
      placed = { ids: wanted, over: savedOrder(), key: invoke("bots.reorder", { ids: wanted }) };
    },
    toast: () =>
      orderError && {
        key: "bot-order-error",
        tone: "error",
        title: "Couldn’t reorder bots",
        message: orderError,
        dismiss() {
          orderError = null;
        },
      },
    put,
    remove,
    readModels,
    /** Follows every home's bots; `again` when this machine's bots extension was loaded again. */
    follow({ again = false } = {}) {
      if (again) stop(here);
      if (!enabled("bots")) for (const home of homes.values()) stop(home);
      follow();
    },
    linksChanged(links) {
      linked = true;
      const reached = new Map(
        links.flatMap(({ name, label, level, ended }) =>
          ended || level !== "full-access" ? [] : [[name, label || name]],
        ),
      );
      for (const home of homes.values()) {
        if (!home.link || reached.has(home.link)) continue;
        stop(home);
        homes.delete(home.link);
        home.items = [];
        listed(home);
      }
      for (const [link, label] of reached) {
        const home = homes.get(link) ?? add(link, label);
        if (home.label === label) continue;
        home.label = label;
        roster = null;
      }
      follow();
    },
    /** Takes what `threads.sidebar` says a machine's bots are doing. */
    setActivity(link, activity) {
      const home = homes.get(link);
      if (home) home.activity = activity ?? {};
    },
    setThread(id, threadId) {
      const bot = find(id);
      if (!bot || bot.threadId === threadId) return;
      const home = homes.get(bot.link);
      home.items = home.items.map((each) => (each.id === bot.botId ? { ...each, threadId } : each));
      roster = null;
    },
    receive(frame) {
      if (placed?.key && frame.id === placed.key) {
        placed.key = null;
        if (frame.error) {
          placed = null;
          orderError = rpc.reason(frame.error, "Try again.");
        }
        return true;
      }
      for (const home of homes.values()) {
        if (home.stream && frame.id === home.stream) change(home, frame);
        else if (home.models.key && frame.id === home.models.key)
          home.models = {
            providers: Array.isArray(frame.result) ? frame.result : home.models.providers,
            error: frame.error ? rpc.reason(frame.error, "Couldn’t read the models.") : null,
            key: null,
          };
        else if (!home.routines.receive(frame)) continue;
        return true;
      }
      return false;
    },
    disconnect() {
      placed = null;
      for (const home of homes.values()) {
        home.stream = null;
        home.models.key = null;
        home.routines.disconnect();
      }
    },
    /** This machine's bots. Those of the others are in the window's session. */
    remember: () => (here.loaded ? { bots: here.items, routines: here.routines.remember() } : null),
    recall(saved) {
      here.items = [...saved.bots];
      here.routines.recall(saved.routines);
      here.loaded = true;
      roster = null;
    },
    session: () =>
      [...homes.values()].flatMap(({ link, label, items }) =>
        link && items.length ? [{ link, label, bots: items.map(card) }] : [],
      ),
    restore(saved) {
      for (const { link, label, bots } of saved ?? []) {
        const home = homes.get(link) ?? (linked ? null : add(link, label));
        if (home && !home.loaded) home.items = bots;
      }
      roster = null;
    },
  };
}

module.exports = { createBotHomes, threadPlaces };
