const {
  agentIcon,
  anchored,
  box,
  button,
  col,
  divider,
  elapsed,
  emptyState,
  hoverIntent,
  icon,
  iconButton,
  label,
  menuItem,
  popover,
  radius,
  row,
  spin,
  toolbarActions,
} = require("./view");
const { displayName, effortLabel, effortOf, entryOf } = require("./pickers");
const { ago, duration, seconds } = require("./time");

const LIVE = new Set(["pending", "running", "waiting"]);
const MENU_MOST = 5;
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
  return label(text, "control", { ...style, tabular: true, shrink: false });
}

/** Text only where the mark beside it can't say it: a check and a spinner speak for themselves. */
function outcome(subagent) {
  const text = statusOf(subagent);
  if (text === "Running" || text === "Done") return null;
  return label(text, "control", { color: toneOf(subagent), shrink: false });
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
  return box({ w: 14, h: 14, center: true, shrink: false }, [
    isLive(subagent) && symbol === "check"
      ? spin({ id: key + "-spin", active: true }, [icon("spinner", "icon-base", 14)])
      : icon(symbol, tone, 14),
  ]);
}

function trailing(key, subagent) {
  return row({ gap: 8, align: "center", shrink: false }, [
    outcome(subagent),
    time(key, subagent),
    mark(key, subagent),
  ]);
}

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

/** The line a subagent last wrote: what it is doing, or how it ended unless someone stopped it. */
function said(subagent) {
  if (isLive(subagent)) return firstLine(subagent.progress);
  return statusOf(subagent) === "Stopped" ? "" : firstLine(subagent.result);
}

/** A turn item of a subagent with what its record knows besides, such as its model. */
function joined(item, records) {
  const known = records?.get(item.subagentId);
  return { ...known, ...item, title: item.title || known?.title, id: item.subagentId ?? item.id };
}

/** A subagent in the transcript of the thread that started it. */
function rowOf(item, { providers, records, open, onHover }) {
  const subagent = joined(item, records);
  const title = titleOf(subagent);
  const key = "subagent-" + item.id;
  const press = subagent.childThreadId ? () => open(subagent) : undefined;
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
      trailing(key, subagent),
    ],
  );
  return hoverIntent({ id: key, onHover }, [drawn]);
}

/** What the pointer shows over a subagent's row. */
function card(item, { providers, records }) {
  const subagent = joined(item, records);
  const model = modelOf(subagent, providers);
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
        row({ w: "full", gap: 8, align: "center" }, [
          mark("subagent-card", subagent),
          label(statusOf(subagent), "control", { color: toneOf(subagent) }),
          time("subagent-card", subagent),
        ]),
      ]),
    ],
  );
}

const startOf = ({ startedAt, updatedAt }) => Date.parse(startedAt ?? updatedAt) || 0;

/** Those still at work first, then the ones started last. */
function ordered(records) {
  return [...records.values()].toSorted(
    (a, b) => Number(isLive(b)) - Number(isLive(a)) || startOf(b) - startOf(a),
  );
}

function listed(subagent, providers, open) {
  const key = "subagents-" + subagent.id;
  const title = titleOf(subagent);
  const press = subagent.childThreadId ? () => open(subagent) : undefined;
  const about = [modelOf(subagent, providers), said(subagent)].filter(Boolean).join(" · ");
  const at = !isLive(subagent) && Date.parse(subagent.completedAt ?? subagent.updatedAt);
  return row(
    {
      key,
      w: "full",
      minH: 52,
      px: 10,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.lg,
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
        trailing(key, subagent),
        at ? label(ago(at), "meta", { color: "text-weaker" }) : null,
      ]),
    ],
  );
}

/** Every subagent of a thread, for its side panel. */
function list(records, { providers, open, loading, error, retry }) {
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
  return col(
    { key: "subagents", w: "full", grow: 1, minH: 0, scrollY: true, pad: 8, gap: 2 },
    ordered(records).map((subagent) => listed(subagent, providers, open)),
  );
}

/** The line over a subagent's own thread in the side panel. */
function strip({ title, subagent, providers, back, openMain }) {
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

/** The first few subagents as entries of a menu, and one that shows the rest. */
function menuItems(records, { providers, open, openList }) {
  const all = ordered(records);
  return [
    ...all.slice(0, MENU_MOST).map((subagent) => {
      const key = "details-subagent-" + subagent.id;
      return menuItem({
        key,
        leading: logo(subagent, providers, 15),
        title: titleOf(subagent),
        height: 34,
        readOnly: !subagent.childThreadId,
        trailing: [trailing(key, subagent)],
        onPress: subagent.childThreadId ? () => open(subagent) : undefined,
      });
    }),
    all.length > MENU_MOST
      ? menuItem({
          key: "details-subagents",
          title: "Show all " + all.length,
          height: 34,
          onPress: openList,
        })
      : null,
  ];
}

module.exports = { card, isLive, list, logo, menuItems, ordered, rowOf, strip, titleOf };
