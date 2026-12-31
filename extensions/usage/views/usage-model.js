const { currentUsageWindow, percentUsed, readyProvider, tokens } = require("./usage-limits");
const { clock, dateLabel } = require("./time");

const TYPES = [
  { id: "input", title: "Input", shade: 0.62 },
  { id: "cacheRead", title: "Cache read", shade: 0.26 },
  { id: "cacheWrite", title: "Cache write", shade: 0.44 },
  { id: "output", title: "Output", shade: 1 },
];
const COLORS = {
  claudeAgent: "chart-orange",
  codex: "chart-blue",
  antigravity: "chart-teal",
  grok: "surface-inverse",
};
const MOST_MODELS = 8;

const sum = (list, of) => list.reduce((total, each) => total + of(each), 0);
const tokensOf = (row) => sum(TYPES, ({ id }) => row.tokens[id]);

function usd(amount, cents = true) {
  if (cents && amount > 0 && amount < 0.005) return "<$0.01";
  const [whole, part] = amount.toFixed(cents ? 2 : 0).split(".");
  return "$" + whole.replace(/\B(?=(\d{3})+$)/g, ",") + (part ? "." + part : "");
}

const amount = (metric, value) => (metric === "cost" ? usd(value) : tokens(value));

/** How long until `iso`, in its two largest units. */
function until(iso, now) {
  const minutes = Math.max(1, Math.ceil((Date.parse(iso) - now) / 60_000));
  const [hours, days] = [Math.floor(minutes / 60), Math.floor(minutes / 1440)];
  if (days) return days + "d " + (hours % 24) + "h";
  return hours ? hours + "h " + (minutes % 60) + "m" : minutes + "m";
}

/** What would be left of a limit used evenly until it resets. */
function paceOf({ resetsAt, windowDurationMins: length }, now) {
  if (!resetsAt || !length) return null;
  const left = (Date.parse(resetsAt) - now) / (length * 60_000);
  return left >= 0 && left <= 1 ? Math.round(left * 100) : null;
}

/**
 * The agents of `homes`, each with what is left of its limits. The lowest reading of a limit
 * counts, as machines on one account only differ in how recently they checked it.
 */
function agentsOf(homes, now) {
  const agents = new Map();
  const agentOf = (id, provider) => {
    const known = agents.get(id);
    if (known) {
      if (!known.driver) Object.assign(known, provider);
      return known;
    }
    const agent = { id, name: id, driver: id, limits: new Map(), problem: null, ...provider };
    agents.set(id, agent);
    return agent;
  };
  for (const home of homes)
    for (const provider of home.providers ?? []) {
      const { id, name, driver, accentColor, usageLimits: limits } = provider;
      const counted = home.agents?.some(({ agent }) => agent === id);
      if (!counted && (!readyProvider(provider) || !limits)) continue;
      const agent = agentOf(id, { name: name ?? id, driver, accentColor });
      if (!limits || !readyProvider(provider)) continue;
      agent.problem ??= limits.needsUsageAccess
        ? "Usage access required"
        : (limits.unavailable?.message ?? null);
      for (const window of limits.windows ?? []) {
        if (!currentUsageWindow(window, now)) continue;
        const left = 100 - percentUsed(window);
        if (left >= (agent.limits.get(window.id)?.left ?? 101)) continue;
        agent.limits.set(window.id, {
          id: window.id,
          title: window.label,
          left,
          pace: paceOf(window, now),
          resets: window.resetsAt ? until(window.resetsAt, now) : null,
        });
      }
    }
  for (const home of homes) for (const { agent } of home.agents ?? []) agentOf(agent);
  const used = new Set();
  return [...agents.values()].map((agent) => {
    const limits = [...agent.limits.values()];
    const color = COLORS[agent.driver] ?? "surface-inverse";
    const isShared = used.has(color);
    used.add(color);
    return {
      ...agent,
      limits,
      lowest: limits.length ? limits.reduce((a, b) => (b.left < a.left ? b : a)) : null,
      problem: limits.length ? null : agent.problem,
      color,
      /** A second account of the same agent keeps its color, fainter. */
      opacity: isShared ? 0.55 : 1,
      entries: homes.flatMap((home) => {
        const entry = home.agents?.find((each) => each.agent === agent.id);
        return entry ? [{ home, folders: entry.folders, allowed: entry.allowed }] : [];
      }),
    };
  });
}

function modelName(homes, agent, model) {
  const slug = model.replace(/-\d{8}$/, "");
  for (const { providers } of homes) {
    const known = providers
      ?.find(({ id }) => id === agent)
      ?.models?.find((each) => each.slug === slug || each.aliases?.includes(slug));
    if (known) return known.name;
  }
  return slug;
}

/** What `rows` add up to. */
function totalsOf(rows, metric) {
  const of = metric === "cost" ? (row) => row.costUsd : tokensOf;
  const byAgent = new Map();
  for (const row of rows) byAgent.set(row.agent, (byAgent.get(row.agent) ?? 0) + of(row));
  const read = sum(rows, (row) => row.tokens.cacheRead);
  const sent = sum(rows, (row) => row.tokens.input + row.tokens.cacheWrite) + read;
  return {
    value: sum(rows, of),
    byAgent,
    hit: sent ? read / sent : null,
    saved: sum(rows, (row) => row.savedUsd),
  };
}

function modelsOf(homes, agents, rows, metric) {
  const models = new Map();
  for (const row of rows) {
    const name = modelName(homes, row.agent, row.model);
    const key = row.agent + "/" + name;
    const model = models.get(key) ?? {
      key,
      name,
      agent: agents.find(({ id }) => id === row.agent),
      cost: 0,
      tokens: 0,
      unpriced: 0,
    };
    model.cost += row.costUsd;
    model.tokens += tokensOf(row);
    model.unpriced += row.unpricedTokens;
    models.set(key, model);
  }
  const all = [...models.values()].toSorted((a, b) => b[metric] - a[metric] || b.tokens - a.tokens);
  if (all.length <= MOST_MODELS + 1) return all;
  const rest = all.slice(MOST_MODELS);
  return [
    ...all.slice(0, MOST_MODELS),
    {
      key: "rest",
      name: rest.length + " other models",
      agent: null,
      cost: sum(rest, ({ cost }) => cost),
      tokens: sum(rest, (model) => model.tokens),
      unpriced: sum(rest, ({ unpriced }) => unpriced),
    },
  ];
}

/** The history of `agents` over `period`, or null before any machine has answered. */
function historyOf(homes, agents, period, metric) {
  const ids = new Set(agents.map(({ id }) => id));
  const reads = homes.flatMap((home) => {
    const read = home.history.get(period);
    return read ? [{ home, read }] : [];
  });
  if (!reads.length) return null;
  const starts = [...new Set(reads.flatMap(({ read }) => read.starts))].toSorted();
  const counts = ({ agents: listed }, agent) =>
    ids.has(agent) && listed?.some((each) => each.agent === agent && each.allowed);
  const rows = reads.flatMap(({ home, read }) =>
    read.rows.filter((row) => counts(home, row.agent)),
  );
  const at = new Map(starts.map((start) => [start, []]));
  for (const row of rows) at.get(row.at)?.push(row);
  const field = metric === "cost" ? "costByType" : "tokens";
  return {
    starts,
    at,
    rows,
    readAt: Math.min(...reads.map(({ read }) => read.readAt)),
    hasPrices: reads.some(({ read }) => read.pricesAt !== undefined),
    totals: totalsOf(rows, metric),
    types: TYPES.map((type) => ({ ...type, value: sum(rows, (row) => row[field][type.id]) })),
    models: modelsOf(homes, agents, rows, metric),
    unread: sum(
      reads.flatMap(({ home, read }) => read.agents.filter(({ agent }) => counts(home, agent))),
      ({ unreadFiles }) => unreadFiles,
    ),
  };
}

/** An hour is an instant, and a day is a date. */
function startLabel(start, now) {
  if (start.length > 10) return clock(new Date(start));
  const [year, month, day] = start.split("-").map(Number);
  return dateLabel({ year, month: month - 1, day }, now);
}

/** The gridlines of a chart whose tallest bar is `most`, from zero up. */
function gridOf(most) {
  if (!(most > 0)) return [0];
  const scale = 10 ** Math.floor(Math.log10(most));
  const step = [0.2, 0.5, 1, 2, 5].map((part) => part * scale).find((size) => size * 4 >= most);
  return Array.from({ length: Math.ceil(most / step - 1e-9) + 1 }, (_, index) => index * step);
}

module.exports = {
  agentsOf,
  amount,
  gridOf,
  historyOf,
  startLabel,
  totalsOf,
  usd,
};
