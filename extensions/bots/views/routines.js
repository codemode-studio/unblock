const { createTriggerKinds, projectNames, startsWhen } = require("./automation-triggers");

/** The automations of one machine, live: a bot's routines are among those of its machine. */
module.exports = function createRoutines({ invoke, subscribe, unsubscribe, ctx, onChanged }) {
  const kinds = createTriggerKinds(invoke);
  const name = projectNames(ctx);
  let all = new Map();
  let stream = null;

  const summarize = (automation) => startsWhen(automation, kinds, { name });
  const of = (bot) => (bot.routines ?? []).flatMap((id) => all.get(id) ?? []);

  function change(item) {
    if (item._tag === "Snapshot") {
      all = new Map(item.documents.map((each) => [each.id, each]));
      for (const each of item.documents) onChanged(each);
    } else if (item._tag === "Put") {
      all.set(item.document.id, item.document);
      onChanged(item.document);
    } else if (item._tag === "Deleted") all.delete(item.key);
  }

  return {
    kinds,
    summarize,
    of,
    find: (id) => all.get(id) ?? null,
    mentions: (bot) =>
      of(bot).map((each) => ({
        kind: "routine",
        id: each.id,
        name: each.name,
        detail: summarize(each),
        symbol: (each.triggers[0]?.kind ?? "schedule") === "events.topic" ? "automations" : "clock",
      })),
    follow() {
      if (stream) return;
      stream = subscribe("automations.all", {});
      kinds.load();
    },
    hide() {
      if (stream) unsubscribe(stream);
      stream = null;
    },
    receive(frame) {
      if (!stream || frame.id !== stream) return kinds.receive(frame);
      if (frame.chunk) for (const { item } of frame.result) change(item);
      else stream = null;
      return true;
    },
    remember: () => [...all.values()],
    recall(automations) {
      all = new Map(automations.map((each) => [each.id, each]));
    },
    disconnect() {
      stream = null;
      kinds.disconnect();
    },
  };
};
