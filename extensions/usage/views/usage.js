const rpc = require("./rpc");
const { refreshCommand } = require("./providers");
const { readyProvider } = require("./usage-limits");
const { agentsOf, amount, historyOf, startLabel, totalsOf, usd } = require("./usage-model");
const {
  AXIS,
  LOW,
  PLOT,
  chart,
  figure,
  limitRow,
  logo,
  mark,
  modelTable,
  nameLabel,
  percent,
  split,
  stat,
} = require("./usage-parts");
const {
  anchored,
  box,
  button,
  col,
  dialog,
  feedback,
  icon,
  iconButton,
  label,
  menu,
  menuDivider,
  menuItem,
  radius,
  railItem,
  row,
  sectionHeading,
  segments,
  selectTrigger,
  settingsSwitch,
  syncStatus,
} = require("./view");

const AGAIN_MS = 10_000;
const RAIL = 200;
const PERIODS = ["24h", "7d", "30d", "90d"].map((key) => ({ key, title: key }));
const METRICS = [
  { key: "cost", title: "Cost" },
  { key: "tokens", title: "Tokens" },
];

const listed = (names) =>
  names.length < 2 ? (names[0] ?? "") : names.slice(0, -1).join(", ") + " and " + names.at(-1);
const pathOf = ({ entries }) => [...new Set(entries.flatMap(({ folders }) => folders))].join(", ");

const isUnanswered = ({ agents }) =>
  agents?.length > 0 && agents.every(({ allowed }) => allowed === undefined);

/** What the agents have left, and what they used, on this machine and the ones it links to. */
module.exports = function createUsage({ invoke, subscribe, unsubscribe, ctx, open, close }) {
  const homes = new Map();
  let isOpen = false;
  let machine = null;
  let agentId = null;
  let metric = "cost";
  let period = "30d";
  let shownPeriod = period;
  let menuOpen = false;
  let lit = null;
  let error = null;
  /** The agents a person left out before answering. */
  let without = new Set();
  const answers = new Set();
  const checks = new Set();

  function add(link, title) {
    const home = {
      link,
      title,
      isAway: false,
      /** Whether its kernel has no history to give, as one from before there was any. */
      isOld: false,
      providers: null,
      agents: null,
      timeZone: null,
      streams: { providers: null, agents: null },
      history: new Map(),
      read: null,
    };
    homes.set(link, home);
    return home;
  }
  const here = add(undefined, null);
  const nameOf = (home) => (home.link ? home.title : (ctx.localMachine?.name ?? "This machine"));
  const reached = () => [...homes.values()].filter(({ isAway }) => !isAway);
  const chosen = () =>
    machine && homes.has(machine.link) ? [homes.get(machine.link)] : [...homes.values()];

  function placeHomes() {
    const links = (ctx.links ?? []).filter(({ level, ended }) => !ended && level === "full-access");
    const names = new Set(links.map(({ name }) => name));
    for (const home of homes.values()) {
      if (!home.link || names.has(home.link)) continue;
      stop(home);
      homes.delete(home.link);
      if (machine?.link === home.link) machine = null;
    }
    for (const { name, label: title } of links) {
      const home = homes.get(name) ?? add(name, title || name);
      home.title = title || name;
    }
  }

  function follow() {
    if (!isOpen || !ctx.connected) return;
    placeHomes();
    for (const home of homes.values()) {
      home.streams.providers ??= subscribe("threads.providerChanges", {}, undefined, home.link);
      home.streams.agents ??= subscribe("usage.agents", {}, undefined, home.link);
    }
  }

  function stop(home) {
    for (const stream of Object.values(home.streams)) if (stream) unsubscribe(stream);
    home.streams = { providers: null, agents: null };
    home.read = null;
  }

  function read(home, fresh = false) {
    const counted = home.agents?.some(({ allowed }) => allowed);
    const timeZone = here.timeZone ?? home.timeZone;
    if (!ctx.connected || !counted) {
      home.read = null;
      if (!counted) home.history.clear();
      return;
    }
    const input = { period, timeZone, ...(fresh ? { fresh } : {}) };
    home.read = { key: invoke("usage.read", input, undefined, home.link), period };
  }

  function heardAgents(home, { timeZone, agents }) {
    const before = JSON.stringify([home.agents, home.timeZone]);
    const zone = here.timeZone;
    Object.assign(home, { timeZone, agents, isOld: false });
    if (before !== JSON.stringify([agents, timeZone])) read(home);
    if (home !== here || zone === timeZone) return;
    for (const other of homes.values()) if (other.link) read(other);
  }

  function heard(home, kind, frame) {
    if (!frame.chunk) {
      home.streams[kind] = null;
      if (kind === "agents" && home.link && !home.agents) home.isOld = true;
      setTimeout(follow, AGAIN_MS);
      return;
    }
    home.isAway = Boolean(frame.away);
    const latest = frame.result.at(-1)?.item;
    if (!latest) return;
    if (kind === "providers") home.providers = latest;
    else heardAgents(home, latest);
  }

  function heardRead(home, frame) {
    const { period: of } = home.read;
    home.read = null;
    if (frame.error) {
      error = nameOf(home) + ": " + rpc.reason(frame.error, "The history couldn’t be read.");
      return;
    }
    home.history = new Map(
      [...home.history].filter(([, { readAt }]) => readAt === frame.result.readAt),
    );
    home.history.set(of, frame.result);
  }

  function answer(entries, allowed) {
    const byHome = Map.groupBy(entries, ({ home }) => home);
    for (const [home, each] of byHome) {
      const agents = each.map(({ agent }) => agent);
      answers.add(invoke("usage.allow", { agents, allowed }, undefined, home.link));
    }
  }

  function refresh() {
    error = null;
    for (const home of chosen()) {
      if (home.isAway) continue;
      const commands = new Set(
        (home.providers ?? []).filter(readyProvider).map(refreshCommand).filter(Boolean),
      );
      for (const command of commands) checks.add(invoke(command, {}, undefined, home.link));
      read(home, true);
    }
  }

  function pick(change) {
    change();
    menuOpen = false;
    lit = null;
    error = null;
  }

  function choosePeriod(next) {
    period = next;
    lit = null;
    for (const home of homes.values()) read(home);
  }

  function machineSelector(width) {
    if (homes.size === 1 && !ctx.links?.some(({ ended }) => !ended)) return [];
    const home = machine && homes.get(machine.link);
    const name = home ? nameOf(home) : "All machines";
    const iconOf = ({ link }) => (link ? ctx.machineIcons.linked(link) : ctx.machineIcons.here());
    const item = (each) =>
      menuItem({
        key: "usage-machine-" + (each.link ?? "here"),
        symbol: iconOf(each),
        title: nameOf(each),
        detail: each.isAway
          ? "Away"
          : each.isOld
            ? "Update needed"
            : isUnanswered(each)
              ? "Not counted"
              : undefined,
        marked: home === each,
        onPress: () => pick(() => (machine = { link: each.link })),
      });
    const refused = (ctx.links ?? []).filter(({ name: link, ended }) => !ended && !homes.has(link));
    return [
      selectTrigger({
        key: "usage-machine",
        symbol: home ? iconOf(home) : "machines",
        title: "Machine",
        valueText: name,
        valueNode:
          width < 420
            ? false
            : label(name, "control", { color: "text-strong", maxW: 152, truncate: true }),
        open: menuOpen,
        onPress: () => (menuOpen = !menuOpen),
      }),
      menuOpen
        ? anchored(
            {
              anchor: "usage-machine",
              side: "bottom",
              align: "end",
              gap: 4,
              focusReturn: "usage-machine",
              onDismiss: () => (menuOpen = false),
            },
            [
              menu({ key: "usage-machine-menu", width: 240, label: "Machine" }, [
                menuItem({
                  key: "usage-machine-all",
                  symbol: "machines",
                  title: "All machines",
                  marked: !home,
                  onPress: () => pick(() => (machine = null)),
                }),
                menuDivider(),
                ...[...homes.values()].map(item),
                ...refused.map(({ name: link, label: title }) =>
                  menuItem({
                    key: "usage-machine-" + link,
                    symbol: ctx.machineIcons.linked(link),
                    title: title || link,
                    detail: "Requires full access",
                    disabled: true,
                  }),
                ),
              ]),
            ],
          )
        : null,
    ];
  }

  const problemRow = (key, leading, agent) =>
    row({ key, w: "full", h: 32, gap: 10, align: "center", shrink: false }, [
      ...leading,
      label(agent.problem, "meta", {
        color: "status-warning",
        grow: 1,
        minW: 0,
        truncate: true,
        textAlign: "end",
      }),
      button({
        key: key + "-open",
        title: "Open settings",
        compact: true,
        onPress: () => open("providers"),
      }),
    ]);

  function limits(agents, agent, width) {
    const rows = agent
      ? agent.problem
        ? [problemRow("usage-problem-" + agent.id, [], agent)]
        : agent.limits.map((limit) =>
            limitRow("usage-limit-" + limit.id, [nameLabel(limit.title)], limit, agent, width),
          )
      : agents.flatMap((each) => {
          const leading = [logo(each), nameLabel(each.name)];
          if (each.problem) return [problemRow("usage-problem-" + each.id, leading, each)];
          return each.lowest
            ? [limitRow("usage-lowest-" + each.id, leading, each.lowest, each, width)]
            : [];
        });
    if (!rows.length) return null;
    return col({ key: "usage-limits", w: "full", shrink: false }, [
      sectionHeading({ title: agent ? "Limits" : "Lowest limits", variant: "settings" }),
      ...rows,
    ]);
  }

  function ask(agents, width) {
    const offered = agents.flatMap((agent) =>
      agent.entries
        .filter(({ home, allowed }) => allowed === undefined && !home.isAway)
        .map(({ home }) => ({ home, agent: agent.id })),
    );
    const asked = agents.filter(({ id }) => offered.some(({ agent }) => agent === id));
    const places = [...new Set(offered.map(({ home }) => home))].map(nameOf);
    const wanted = offered.filter(({ agent }) => !without.has(agent));
    const isBusy = answers.size > 0 || !ctx.connected;
    return row({ key: "usage-ask", w: "full", pt: 16, justify: "center", shrink: false }, [
      col({ w: Math.min(440, width), gap: 12 }, [
        col({ w: "full", gap: 4 }, [
          label("Count your agents’ history?", "card", { wrap: true }),
          label(
            "Unblock would read the sessions each agent saved on " +
              listed(places) +
              ", including the ones you ran outside Unblock.",
            "prose",
            { wrap: true },
          ),
        ]),
        col(
          { w: "full" },
          asked.map((agent) =>
            row({ key: "usage-ask-" + agent.id, w: "full", h: 48, gap: 12, align: "center" }, [
              logo(agent, 18),
              col({ grow: 1, minW: 0 }, [
                label(agent.name, "setting", { truncate: true }),
                label(pathOf(agent), "reference", { truncate: true }),
              ]),
              settingsSwitch({
                key: "usage-ask-switch-" + agent.id,
                title: agent.name,
                checked: !without.has(agent.id),
                disabled: isBusy,
                onPress() {
                  without = new Set(without);
                  if (!without.delete(agent.id)) without.add(agent.id);
                },
              }),
            ]),
          ),
        ),
        row({ w: "full", justify: "end", gap: 4 }, [
          button({
            key: "usage-ask-no",
            title: "Don’t allow",
            compact: true,
            disabled: isBusy,
            onPress: () => answer(offered, false),
          }),
          button({
            key: "usage-ask-yes",
            title: "Allow",
            compact: true,
            primary: true,
            disabled: isBusy || !wanted.length,
            onPress() {
              answer(wanted, true);
              answer(
                offered.filter((each) => !wanted.includes(each)),
                false,
              );
            },
          }),
        ]),
      ]),
    ]);
  }

  /** An agent whose history isn't counted on some of the machines shown. */
  function allowRow(agent, isAlone) {
    const missing = agent.entries.filter(({ home, allowed }) => !allowed && !home.isAway);
    if (!missing.length) return null;
    const isEverywhere = missing.length === agent.entries.length;
    const title = isAlone
      ? isEverywhere
        ? "Count its history"
        : "Count its history on " + listed(missing.map(({ home }) => nameOf(home)))
      : agent.name;
    return row(
      { key: "usage-allow-" + agent.id, w: "full", h: 48, gap: 12, align: "center", shrink: false },
      [
        isAlone ? null : logo(agent, 18),
        col({ grow: 1, minW: 0 }, [
          label(title, "setting", { truncate: true }),
          label(pathOf({ entries: missing }), "reference", { truncate: true }),
        ]),
        button({
          key: "usage-allow-" + agent.id + "-yes",
          title: "Allow",
          compact: true,
          disabled: answers.size > 0 || !ctx.connected,
          onPress: () =>
            answer(
              missing.map(({ home }) => ({ home, agent: agent.id })),
              true,
            ),
        }),
      ],
    );
  }

  function legend(agents, totals, width) {
    const perRow = Math.max(1, Math.floor(width / 168));
    const item = (agent) => {
      const isCounted = agent.entries.some(({ allowed }) => allowed);
      const value = isCounted ? amount(metric, totals.byAgent.get(agent.id) ?? 0) : "Not counted";
      return row(
        {
          key: "usage-legend-" + agent.id,
          role: "button",
          label: agent.name + ", " + value,
          focusable: true,
          onPress: () => pick(() => (agentId = agent.id)),
          maxW: Math.floor(width / perRow),
          minW: 0,
          h: 26,
          px: 8,
          gap: 6,
          align: "center",
          radius: radius.lg,
          hover: "surface-hover",
          press: "surface-press",
        },
        [
          mark(isCounted ? agent : { color: "surface-3", opacity: 1 }),
          label(agent.name, "control", { minW: 0, truncate: true }),
          figure(value, { color: isCounted ? "text-strong" : "text-weaker" }),
        ],
      );
    };
    const rows = Array.from({ length: Math.ceil(agents.length / perRow) }, (_, index) =>
      agents.slice(index * perRow, (index + 1) * perRow),
    );
    return col(
      { key: "usage-legend", w: "full", pl: AXIS - 8, shrink: false },
      rows.map((each, index) =>
        row({ key: "usage-legend-row-" + index, w: "full" }, each.map(item)),
      ),
    );
  }

  function notes(shown, history) {
    const lines = [
      ...shown
        .filter(({ isAway }) => isAway)
        .map((home) => ({ key: "away-" + home.link, text: nameOf(home) + " is away." })),
      ...shown
        .filter(({ isOld, isAway }) => isOld && !isAway)
        .map((home) => ({
          key: "old-" + home.link,
          text: "Update Unblock on " + nameOf(home) + " to count its agents.",
        })),
      history?.unread
        ? {
            key: "unread",
            text:
              history.unread === 1
                ? "1 session couldn’t be read."
                : history.unread + " sessions couldn’t be read.",
          }
        : null,
    ].filter(Boolean);
    if (!lines.length) return null;
    return col(
      { w: "full", gap: 4, shrink: false },
      lines.map(({ key, text }) => label(text, "meta", { key: "usage-note-" + key, wrap: true })),
    );
  }

  function historySection(shown, agents, agent, width) {
    const listedAgents = (agent ? [agent] : agents).filter(({ entries }) => entries.length);
    if (!listedAgents.length) return notes(shown, null);
    const entries = listedAgents.flatMap((each) => each.entries);
    const isCounted = entries.some(({ allowed }) => allowed);
    if (shown.some(({ history }) => history.has(period))) shownPeriod = period;
    const history = isCounted ? historyOf(shown, listedAgents, shownPeriod, metric) : null;
    const heading = sectionHeading({
      title: "History",
      variant: "settings",
      action: isCounted
        ? [
            segments(METRICS, metric, (next) => (metric = next), "usage-metric", true),
            segments(PERIODS, period, choosePeriod, "usage-period", true),
          ]
        : null,
    });
    const section = (children) =>
      col({ key: "usage-history", w: "full", gap: 16, pt: 8, shrink: false }, [
        heading,
        ...children,
        notes(shown, history),
      ]);
    if (!isCounted) {
      const isAsked = entries.some(({ allowed }) => allowed !== undefined);
      if (!agent && !isAsked) return section([ask(listedAgents, width)]);
      return section([
        col(
          { w: "full", shrink: false },
          listedAgents.map((each) => allowRow(each, !!agent)),
        ),
      ]);
    }
    if (!history) return section([box({ h: PLOT + 80 })]);
    if (metric === "cost" && !history.hasPrices && history.rows.length)
      return section([
        feedback("usage-prices", "The prices couldn’t be downloaded.", {
          action: button({
            key: "usage-prices-again",
            title: "Retry",
            compact: true,
            onPress: refresh,
          }),
        }),
      ]);
    if (!history.rows.length)
      return section([
        row({ w: "full", h: 120, center: true }, [label("Nothing in this period", "meta")]),
        agent ? allowRow(agent, true) : null,
      ]);
    const isLit = lit && history.at.has(lit);
    const totals = isLit ? totalsOf(history.at.get(lit), metric) : history.totals;
    return section([
      row({ key: "usage-totals", w: "full", gap: 32, shrink: false }, [
        stat(
          "usage-total",
          amount(metric, totals.value),
          isLit ? startLabel(lit, Date.now()) : metric === "cost" ? "At API prices" : "Tokens",
        ),
        stat("usage-hit", totals.hit === null ? "–" : percent(totals.hit), "Cache hit"),
        history.hasPrices
          ? stat("usage-saved", usd(totals.saved, false), "Saved by the cache")
          : null,
      ]),
      chart({
        history,
        agents: listedAgents,
        metric,
        lit,
        onLit: (start, isInside) => {
          if (isInside) lit = start;
          else if (lit === start) lit = null;
        },
        width,
      }),
      agent ? null : legend(listedAgents, totals, width - AXIS + 8),
      split(history.types, metric),
      modelTable(history, { metric, isAlone: !!agent, width }),
      agent ? allowRow(agent, true) : null,
    ]);
  }

  function render(chrome) {
    const width = Math.min(1016, Math.max(320, chrome.width - 48));
    const height = Math.min(704, Math.max(240, chrome.height - 48));
    const main = width - RAIL;
    const content = main - 72;
    const shown = chosen();
    const agents = agentsOf(shown, Date.now());
    const agent = agents.find(({ id }) => id === agentId) ?? null;
    const isSyncing = checks.size > 0 || shown.some((home) => home.read);
    const readAt = shown.flatMap(({ history }) => history.get(period)?.readAt ?? []);
    const nav = (each) =>
      railItem({
        key: "usage-agent-" + (each?.id ?? "all"),
        title: each?.name ?? "All agents",
        leading: each ? logo(each) : icon("usage", agent ? "icon-base" : "text-strong", 16),
        trailing: each?.lowest
          ? label(each.lowest.left + "%", "meta", {
              tabular: true,
              color: each.lowest.left <= LOW ? "status-warning" : "text-weaker",
            })
          : null,
        active: (each?.id ?? null) === (agent?.id ?? null),
        onPress: () => pick(() => (agentId = each?.id ?? null)),
      });
    const isKnown = shown.some(({ providers, agents: found }) => providers || found);
    const body = [
      limits(agents, agent, content),
      historySection(shown, agents, agent, content),
      agent && !agent.limits.length && !agent.problem && !agent.entries.length
        ? label("No usage reported", "meta")
        : null,
    ];
    return dialog(
      {
        key: "page-usage",
        label: "Usage",
        width,
        height,
        focusReturn: "usage",
        onDismiss: close,
        header: null,
        flush: true,
        railDivider: false,
        rail: col(
          { key: "usage-rail", w: RAIL, h: "full", px: 12, fill: "bg-base", shrink: false },
          [
            row({ w: "full", h: 62, px: 9, align: "center", shrink: false }, [
              label("Usage", "settingGroup"),
            ]),
            col({ w: "full", grow: 1, minH: 0, gap: 2, pb: 12, scrollY: true }, [
              nav(null),
              ...agents.map(nav),
            ]),
          ],
        ),
      },
      [
        col({ key: "usage-main", grow: 1, minW: 0, h: "full", px: 30 }, [
          row({ key: "usage-header", mx: 6, h: 68, gap: 8, align: "center", shrink: false }, [
            label(agent?.name ?? "All agents", "title", {
              key: "usage-title",
              grow: 1,
              minW: 0,
              truncate: true,
            }),
            syncStatus({
              key: "usage",
              syncedAt: readAt.length ? Math.min(...readAt) : null,
              syncing: isSyncing,
              compact: main < 560,
              onRefresh: ctx.connected ? refresh : undefined,
            }),
            ...machineSelector(main),
            iconButton({
              key: "usage-close",
              title: "Close",
              symbol: "close",
              size: 32,
              iconSize: 14,
              corner: radius.lg,
              onPress: close,
            }),
          ]),
          ctx.connected
            ? feedback("usage-error", error, { dismiss: () => (error = null) })
            : feedback("usage-error", "Connection lost"),
          col(
            {
              key: "usage-body",
              w: "full",
              grow: 1,
              minH: 0,
              px: 6,
              pb: 36,
              gap: 16,
              scrollY: true,
            },
            isKnown && !agents.length
              ? [
                  row({ w: "full", h: 120, center: true }, [label("No usage reported", "meta")]),
                  notes(shown, null),
                ]
              : body,
          ),
        ]),
      ],
    );
  }

  return {
    start() {
      if (!isOpen) {
        machine = agentId = lit = error = null;
        menuOpen = false;
        without = new Set();
        for (const home of reached()) if (home.agents) read(home);
      }
      isOpen = true;
      follow();
    },
    hide() {
      isOpen = false;
      for (const home of homes.values()) stop(home);
      checks.clear();
    },
    linksChanged: follow,
    receive(frame) {
      if (checks.delete(frame.id)) return true;
      if (answers.delete(frame.id)) {
        if (frame.error) error = rpc.reason(frame.error, "The answer couldn’t be saved.");
        return true;
      }
      for (const home of homes.values()) {
        const kind = Object.keys(home.streams).find((each) => home.streams[each] === frame.id);
        if (frame.id && kind) heard(home, kind, frame);
        else if (home.read && frame.id === home.read.key) heardRead(home, frame);
        else continue;
        return true;
      }
      return false;
    },
    disconnect() {
      answers.clear();
      checks.clear();
      for (const home of homes.values()) {
        home.streams = { providers: null, agents: null };
        home.read = null;
      }
    },
    render,
  };
};
