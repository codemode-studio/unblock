const {
  agentIcon,
  anchored,
  box,
  button,
  col,
  divider,
  elapsed,
  emptyState,
  hoverActions,
  hoverIntent,
  icon,
  iconButton,
  label,
  menuItem,
  popover,
  radius,
  row,
  spin,
  stopMark,
  toolbarActions,
} = require("./view");
const { displayName, effortLabel, effortOf, entryOf } = require("./pickers");
const { ago, duration, seconds } = require("./time");

const LIVE = new Set(["pending", "running", "waiting"]);
const MENU_MOST = 5;
const DEEPEST_INDENT = 3;
const INDENT = 28;
const PREVIEW_CHARS = 280;
const NO_RESULT = /^Child task ended with status\b/;
const ended = { cancelled: "Stopped", interrupted: "Stopped", failed: "Failed" };

const isLive = ({ status, parked }) => LIVE.has(status) || !!parked;
const firstLine = (text) => text?.trim().split("\n", 1)[0] ?? "";

function titleOf({ title, prompt }) {
  const named = firstLine(title || prompt).replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/.exec(named)?.[1];
  if (!path) return named || "Subagent";
  return path.replace(/[_\s]+/g, " ").replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
}

function statusOf({ status, parked }) {
  if (status === "waiting" || parked) return "Waiting";
  return LIVE.has(status) ? "Running" : (ended[status] ?? "Done");
}

function toneOf({ status, parked }) {
  if (status === "failed") return "status-danger";
  if (status === "waiting" && !parked) return "status-warning";
  return LIVE.has(status) ? "text-interactive" : "text-weaker";
}

function time(key, subagent) {
  const style = { color: "text-weaker" };
  if (isLive(subagent)) return elapsed(key + "-time", subagent.startedAt, "control", style);
  const { startedAt, completedAt } = subagent;
  if (!startedAt || !completedAt) return null;
  const text = duration(seconds(startedAt, completedAt));
  return label(text, "control", {
    key: key + "-took",
    ...style,
    tabular: true,
    shrink: false,
  });
}

/** Text only where the mark beside it can't say it: a check and a spinner speak for themselves. */
function outcome(key, subagent) {
  const text = statusOf(subagent);
  if (text === "Running" || text === "Done") return null;
  return label(text, "control", {
    key: key + "-outcome",
    color: toneOf(subagent),
    shrink: false,
  });
}

function mark(key, subagent) {
  const { status, parked } = subagent;
  const tone = toneOf(subagent);
  const symbol =
    status === "failed"
      ? "failed"
      : status === "waiting" && !parked
        ? "attention"
        : parked
          ? "waiting"
          : ended[status]
            ? "stop"
            : "check";
  return box({ key: key + "-mark", w: 14, h: 14, center: true, shrink: false }, [
    isLive(subagent) && symbol === "check"
      ? spin({ id: key + "-spin", active: true }, [icon("spinner", "icon-base", 14)])
      : icon(symbol, tone, 14),
  ]);
}

function trailing(key, subagent) {
  return row({ key: key + "-status", gap: 8, align: "center", shrink: false }, [
    outcome(key, subagent),
    time(key, subagent),
    mark(key, subagent),
  ]);
}

/** The longest a time of so many seconds reads, so one that counts up stays in its room. */
const ROOMS = [
  [60, "00s"],
  [600, "0m 00s"],
  [3600, "00m 00s"],
  [Infinity, "0h 00m 00s"],
];
const LETTERS = { m: 11.5, h: 8, s: 7, " ": 3.5 };
const DIGIT = 8;

/**
 * A subagent's time and mark for a line of text, which leaves them a set `width`. While it works,
 * `changesIn` is how many seconds the time still fits.
 */
function inline(key, subagent) {
  const { startedAt, completedAt } = subagent;
  const passed = startedAt ? seconds(startedAt, new Date().toISOString()) : 0;
  const [limit, longest] = ROOMS.find(([end]) => passed < end);
  const live = isLive(subagent);
  const text = live ? longest : completedAt ? duration(seconds(startedAt, completedAt)) : "";
  const room = [...text].reduce((sum, letter) => sum + (LETTERS[letter] ?? DIGIT), 0);
  return {
    width: Math.ceil(room) + 24,
    changesIn: live && startedAt ? limit - passed : Infinity,
    node: row(
      {
        key,
        pl: 6,
        gap: 4,
        align: "center",
        shrink: false,
        label: titleOf(subagent) + ", " + statusOf(subagent),
      },
      [time(key, subagent), mark(key, subagent)],
    ),
  };
}

/** What the machines are called and their icons, by id, as the window last said. */
let computers = {};
const knowComputers = (known) => {
  computers = known ?? {};
};
const computerOf = ({ remoteChild }) => remoteChild && computers[remoteChild.environmentId];

/** The machine a subagent went to, when that is another one than its parent's. */
function computer(subagent) {
  const on = computerOf(subagent);
  return on
    ? row({ gap: 5, align: "center", minW: 0, shrink: true }, [
        icon(on.icon, "icon-weak", 14),
        label(on.label, "control", { color: "text-weaker", minW: 0, truncate: true }),
      ])
    : null;
}

/** What opens the thread of a subagent that went to another machine. */
const openingOf = ({ remoteChild }) => ({
  openThread: remoteChild.threadId,
  openThreadOn: remoteChild.environmentId,
});

/** Whether a subagent has a thread to open, here or on the machine it went to. */
const opens = ({ childThreadId, remoteChild }) => !!childThreadId || !!remoteChild?.threadId;

function logo({ driver, providerInstanceId }, providers, size) {
  const provider = providers.find(({ id }) => id === providerInstanceId);
  return agentIcon(
    driver ?? provider?.driver,
    size,
    providerInstanceId ?? driver ?? null,
    provider?.accentColor,
  );
}

function modelOf(subagent, providers) {
  const { providerInstanceId, modelSelection, model, executedModel } = subagent;
  const slug = modelSelection?.model ?? model ?? executedModel;
  if (!slug) return null;
  const known = entryOf(providers, providerInstanceId, slug)?.model;
  const options = Object.fromEntries(
    (modelSelection?.options ?? []).map(({ id, value }) => [id, value]),
  );
  const effort = known && modelSelection && effortLabel(effortOf(known, options).selected);
  return [displayName(known, slug), effort].filter(Boolean).join(" · ");
}

/** The first line of an agent's Markdown without its marks. */
function plainLine(text) {
  return firstLine(text)
    .slice(0, PREVIEW_CHARS)
    .replace(/^(?:#{1,6}|>|[-*+])\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|`/g, "");
}

/** The line a subagent last wrote: what it is doing, or how it ended unless someone stopped it. */
function said(subagent) {
  if (isLive(subagent)) return plainLine(subagent.progress);
  if (statusOf(subagent) === "Stopped" || NO_RESULT.test(subagent.result ?? "")) return "";
  return plainLine(subagent.result);
}

const waitingOn = (count) => "Waiting on " + count + " subagent" + (count > 1 ? "s" : "");

/** How many subagents run `runId` has at work with nothing of its own after them. */
function leftAtWork(items, runId) {
  let count = 0;
  for (const item of items.toReversed()) {
    if (item.runId !== runId) break;
    if (item.type === "assistant_message" && !item.streaming) continue;
    if (item.type !== "subagent") break;
    if (isLive(item)) count++;
  }
  return count;
}

const idOf = ({ subagentId, id }) => subagentId ?? id;

/** A turn item of a subagent with what its record knows besides, such as its model. */
function joined(item, records) {
  const known = records?.get(item.subagentId);
  const isOlder = Date.parse(item.updatedAt) < Date.parse(known?.updatedAt);
  const latest = isOlder ? { ...item, ...known } : { ...known, ...item };
  return { ...latest, title: item.title || known?.title, id: idOf(item) };
}

function stopButton(key, subagent, stop, size) {
  const busy = stop.busy(subagent);
  return iconButton({
    key: key + "-stop",
    title: busy ? "Stopping" : "Stop",
    ...(busy ? { symbol: "spinner", spinning: true } : { drawn: stopMark("icon-base") }),
    ...(size && { size }),
    onPress: busy ? undefined : () => stop.run(subagent),
  });
}

const canStop = (subagent, stop) => !!stop && isLive(subagent) && !!subagent.stoppable;

/** A subagent in the transcript of the thread that started it. */
function rowOf(item, { providers, records, open, stop, onHover }) {
  const subagent = joined(item, records);
  const title = titleOf(subagent);
  const key = "subagent-" + item.id;
  const press = opens(subagent) ? () => open(subagent) : undefined;
  const detail = subagent.status === "completed" ? "" : said(subagent);
  const drawn = row(
    {
      key,
      h: 28,
      mx: -8,
      px: 8,
      gap: 8,
      align: "center",
      radius: radius.md,
      role: press ? "button" : undefined,
      focusable: !!press,
      label: (press ? "Open subagent · " : "") + title + ", " + statusOf(subagent),
      hover: press ? "surface-hover" : undefined,
      onPress: press,
    },
    [
      logo(subagent, providers, 16),
      row({ grow: 1, minW: 0, gap: 8, align: "center" }, [
        label(title, "control", { color: "text-strong", minW: 0, truncate: true }),
        detail
          ? label(detail, "control", { color: "text-weaker", grow: 1, minW: 80, truncate: true })
          : null,
      ]),
      computer(subagent),
      trailing(key, subagent),
      canStop(subagent, stop) ? stopButton(key, subagent, stop, 22) : null,
    ],
  );
  return hoverIntent({ id: key, onHover }, [drawn]);
}

/** What the pointer shows over a subagent's row. */
function card(item, { providers, records }) {
  const subagent = joined(item, records);
  const model = modelOf(subagent, providers);
  const preview = said(subagent);
  return anchored(
    { key: "subagent-card", anchor: "subagent-" + item.id, side: "top", align: "start", gap: 6 },
    [
      popover({ key: "subagent-card-" + item.id, width: 300, role: undefined }, [
        label(titleOf(subagent), "card", { w: "full", wrap: true }),
        model
          ? row({ w: "full", gap: 8, align: "center" }, [
              logo(subagent, providers, 14),
              label(model, "control", { grow: 1, minW: 0, truncate: true }),
            ])
          : null,
        computer(subagent),
        row({ w: "full", gap: 8, align: "center" }, [
          mark("subagent-card", subagent),
          label(statusOf(subagent), "control", { color: toneOf(subagent) }),
          time("subagent-card", subagent),
        ]),
        preview
          ? label(preview, "control", { w: "full", color: "text-weaker", truncate: true })
          : null,
      ]),
    ],
  );
}

const startOf = ({ startedAt, updatedAt }) => Date.parse(startedAt ?? updatedAt) || 0;

/**
 * The subagents of `threadId` whose rows stay at its end while they are at work, as turn items. One
 * run `running` started is among them only if it is in `unplaced`, the ids of those the thread
 * opened without the place of. One in none of the loaded `pages` is made of its record.
 */
function outliving({ records, threadId, pages, unplaced, runs, running }) {
  const found = new Map();
  for (const record of records.values()) {
    const { id, runId, status, undone } = record;
    if (record.threadId !== threadId || !runId || !LIVE.has(status)) continue;
    if (undone || runs.get(runId)?.status === "rolled_back") continue;
    if (runId !== running || unplaced?.has(id))
      found.set(id, { ...record, type: "subagent", subagentId: id });
  }
  if (!found.size) return [];
  for (const page of pages)
    for (const item of page.values()) {
      if (item.type !== "subagent" || !found.has(idOf(item))) continue;
      if (LIVE.has(item.status)) found.set(idOf(item), item);
      else found.delete(idOf(item));
    }
  return [...found.values()].toSorted((a, b) => startOf(a) - startOf(b));
}

/** Those still at work first, then the ones started last. */
function ordered(records) {
  return [...records.values()].toSorted(
    (a, b) => Number(isLive(b)) - Number(isLive(a)) || startOf(b) - startOf(a),
  );
}

const hasWork = (rows) => rows.some(({ subagent }) => isLive(subagent));

/**
 * The subagents as rows, each followed by those it started, which are one deeper. One a provider
 * runs names its starter, any other is in its starter's thread. One whose starter isn't known
 * stands at the top, and one with a subagent still at work counts as at work. One of an undone turn
 * is left out with all it started once none of them is at work.
 */
function tree(records) {
  const all = ordered(records);
  const idOfThread = new Map(all.toReversed().map(({ childThreadId, id }) => [childThreadId, id]));
  const under = Map.groupBy(all, ({ parentNodeId, threadId }) =>
    records.has(parentNodeId) ? parentNodeId : (idOfThread.get(threadId) ?? null),
  );
  const rowsUnder = (id, depth) =>
    (under.get(id) ?? [])
      .map((subagent) => [{ subagent, depth }, ...rowsUnder(subagent.id, depth + 1)])
      .filter((rows) => hasWork(rows) || !rows[0].subagent.undone)
      .toSorted((a, b) => Number(hasWork(b)) - Number(hasWork(a)))
      .flat();
  return rowsUnder(null, 0);
}

/** The records of the subagents a thread still has after a rewind. */
const remaining = (records) =>
  new Map(tree(records).map(({ subagent }) => [subagent.id, subagent]));

function listed({ subagent, depth }, { providers, open, stop }) {
  const key = "subagents-" + subagent.id;
  const title = titleOf(subagent);
  const press = opens(subagent) ? () => open(subagent) : undefined;
  const about = [computerOf(subagent)?.label, modelOf(subagent, providers), said(subagent)]
    .filter(Boolean)
    .join(" · ");
  const at = !isLive(subagent) && Date.parse(subagent.completedAt ?? subagent.updatedAt);
  const status = trailing(key, subagent);
  return row(
    {
      key,
      w: "full",
      minH: 52,
      pl: 10 + INDENT * Math.min(depth, DEEPEST_INDENT),
      pr: 10,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hoverGroup: true,
      role: press ? "button" : undefined,
      focusable: !!press,
      label: title + ", " + statusOf(subagent),
      hover: press ? "surface-hover" : undefined,
      onPress: press,
    },
    [
      logo(subagent, providers, 18),
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(title, "control", { w: "full", color: "text-strong", truncate: true }),
        about ? label(about, "meta", { w: "full", color: "text-weaker", truncate: true }) : null,
      ]),
      col({ align: "end", gap: 2, shrink: false }, [
        canStop(subagent, stop)
          ? row({ key: key + "-actions", shrink: false }, [
              hoverActions(
                [status],
                () => [stopButton(key, subagent, stop, 22)],
                stop.busy(subagent),
              ),
            ])
          : status,
        at ? label(ago(at), "meta", { key: key + "-ago", color: "text-weaker" }) : null,
      ]),
    ],
  );
}

/** Every subagent under a thread, for its side panel. */
function list(records, { loading, error, retry, ...actions }) {
  if (!records.size) {
    if (loading) return box({ grow: 1 });
    return emptyState({
      symbol: "agent",
      title: error ? "Couldn’t load the subagents" : "No subagents yet",
      detail: error,
      action: error
        ? button({ key: "subagents-retry", title: "Try again", onPress: retry })
        : undefined,
    });
  }
  return col({ key: "subagents", w: "full", grow: 1, minH: 0, scrollY: true, pad: 8, gap: 2 }, [
    error
      ? row({ key: "subagents-error", w: "full", px: 10, py: 4, gap: 10, align: "center" }, [
          label(error, "control", { color: "text-weak", grow: 1, minW: 0, wrap: true }),
          button({ key: "subagents-retry", title: "Try again", compact: true, onPress: retry }),
        ])
      : null,
    ...tree(records).map((entry) => listed(entry, actions)),
  ]);
}

/** The line over a subagent's own thread in the side panel. */
function strip({ title, subagent, providers, back, openMain, stop }) {
  return col({ key: "subagent-strip", w: "full", shrink: false }, [
    row({ w: "full", h: 40, pl: 8, pr: 8, gap: 8, align: "center", shrink: false }, [
      iconButton({ key: "subagent-back", title: back.title, symbol: "left", onPress: back.run }),
      subagent ? logo(subagent, providers, 16) : null,
      label(subagent ? titleOf(subagent) : title, "control", {
        key: "subagent-title",
        color: "text-strong",
        weight: 500,
        grow: 1,
        minW: 0,
        truncate: true,
      }),
      subagent ? trailing("subagent-strip", subagent) : null,
      toolbarActions([
        subagent && canStop(subagent, stop) ? stopButton("subagent-strip", subagent, stop) : null,
        iconButton({
          key: "subagent-open-main",
          title: "Open in main view",
          symbol: "open-file",
          onPress: openMain,
        }),
      ]),
    ]),
    divider(),
  ]);
}

/** What a thread its provider runs shows in the composer's place. */
function bar({ subagent, providers, openParent, stop }) {
  const model = modelOf(subagent, providers);
  return row({ w: "full", h: 28, gap: 10, align: "center" }, [
    logo(subagent, providers, 16),
    model
      ? label(model, "control", { color: "text-strong", weight: 500, minW: 0, truncate: true })
      : null,
    openParent && subagent.status ? trailing("subagent-bar", subagent) : null,
    box({ grow: 1 }),
    label("Runs on its own", "control", { color: "text-weaker", minW: 0, truncate: true }),
    openParent
      ? toolbarActions([
          canStop(subagent, stop) ? stopButton("subagent-bar", subagent, stop) : null,
          button({
            key: "subagent-bar-parent",
            title: "Open parent",
            showTitle: true,
            compact: true,
            quiet: true,
            onPress: openParent,
          }),
        ])
      : null,
  ]);
}

/** The first few subagents a thread started as entries of a menu, and one that shows them all. */
function menuItems(records, { providers, open, openList }) {
  const started = tree(records).filter(({ depth }) => !depth);
  const shown = started.slice(0, MENU_MOST);
  return [
    ...shown.map(({ subagent }) => {
      const key = "details-subagent-" + subagent.id;
      return menuItem({
        key,
        leading: logo(subagent, providers, 15),
        title: titleOf(subagent),
        height: 34,
        readOnly: !opens(subagent),
        trailing: [trailing(key, subagent)],
        onPress: opens(subagent) ? () => open(subagent) : undefined,
      });
    }),
    records.size > shown.length
      ? menuItem({
          key: "details-subagents",
          title: "Show all " + records.size,
          height: 34,
          onPress: openList,
        })
      : null,
  ];
}

module.exports = {
  bar,
  card,
  idOf,
  inline,
  openingOf,
  opens,
  isLive,
  knowComputers,
  leftAtWork,
  list,
  outliving,
  logo,
  menuItems,
  ordered,
  remaining,
  rowOf,
  said,
  strip,
  titleOf,
  waitingOn,
};
