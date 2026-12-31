const ui = require("./view");
const { tokens } = require("./usage-limits");
const { box, button, chevron, col, icon, label, radius, row, tooltip } = ui;

const inset = 14;
const mapHeight = 220;
const chartHeight = 96;
const gap = 2;
const narrow = 400;
const states = new Map();

const groups = [
  { id: "setup", name: "Setup", color: "chart-teal" },
  { id: "tools", name: "Tools", color: "chart-blue" },
  { id: "conversation", name: "Conversation", color: "chart-orange" },
];
const symbols = {
  skills: "book",
  memory: "file",
  mcp: "mcp",
  tools: "configure",
  agents: "agent",
  prompt: "details",
  rest: "more",
  replies: "chat",
  thinking: "thought",
  messages: "account",
  attachments: "attach",
  summary: "restore",
  notices: "info",
};
const toolSymbols = [
  [/^(bash|exec|shell|local_shell|unified_exec|write_stdin)/i, "terminal"],
  [/^(read|view|notebookread)/i, "file"],
  [/^(edit|write|multiedit|notebookedit|apply_patch)/i, "edit"],
  [/^(grep|glob|toolsearch|search)/i, "search"],
  [/^web/i, "globe"],
  [/^(agent|task|spawn_agent)$/i, "agent"],
];
const symbolOf = ({ id, name }) =>
  symbols[id] ?? toolSymbols.find(([names]) => names.test(name))?.[1] ?? "hammer";

const bySize = (a, b) => b.tokens - a.tokens;
const total = (parts) => parts.reduce((sum, part) => sum + part.tokens, 0);

function stateOf(threadId) {
  if (!states.has(threadId))
    states.set(threadId, { chart: "added", open: new Set(["skills"]), lit: null });
  return states.get(threadId);
}

/** Places each of `items` in the box by its tokens, as close to square as they go. */
function squarify(items, x, y, w, h, out = []) {
  const sum = total(items);
  if (!items.length || !(sum > 0) || w <= 0 || h <= 0) return out;
  if (items.length === 1) return out.concat({ item: items[0], x, y, w, h });
  const wide = w >= h;
  const side = wide ? h : w;
  const area = (item) => (item.tokens / sum) * w * h;
  let count = 0;
  let filled = 0;
  let best = Infinity;
  for (; count < items.length; count++) {
    const next = filled + area(items[count]);
    const thick = next / side;
    let worst = 0;
    for (const item of items.slice(0, count + 1)) {
      const long = area(item) / thick;
      worst = Math.max(worst, long / thick, thick / long);
    }
    if (worst > best) break;
    filled = next;
    best = worst;
  }
  const thick = filled / side;
  let at = 0;
  for (const item of items.slice(0, count)) {
    const long = area(item) / thick;
    out.push(
      wide ? { item, x, y: y + at, w: thick, h: long } : { item, x: x + at, y, w: long, h: thick },
    );
    at += long;
  }
  const rest = items.slice(count);
  return wide
    ? squarify(rest, x + thick, y, w - thick, h, out)
    : squarify(rest, x, y + thick, w, h - thick, out);
}

/** Marks what is under the pointer, in the map and in the lists at once. */
const marks = (state, id, key, node) =>
  ui.hoverIntent(
    {
      id: key,
      onHover({ inside }) {
        if (inside) state.lit = id;
        else if (state.lit === id) state.lit = null;
      },
    },
    [node],
  );

function tile(state, { item, x, y, w, h }, color) {
  const width = w - gap;
  const height = h - gap;
  if (width < 2 || height < 2) return null;
  const lines = width < 44 || height < 28 ? 0 : width >= 56 && height >= 50 ? 2 : 1;
  const fits = lines > 0 && (width >= 92 || item.name.length * 6.6 <= width - 16);
  const part = state.lit?.startsWith("part-") ? state.lit : null;
  const id = "part-" + item.id;
  return marks(
    state,
    id,
    "context-tile-" + item.id,
    box(
      {
        key: "context-tile-" + item.id,
        pin: { left: x, top: y },
        w: width,
        h: height,
        opacity: part && part !== id ? 0.4 : 1,
      },
      [
        tooltip({ text: item.name + " · " + tokens(item.tokens) }, [
          box(
            {
              key: "context-tile-face-" + item.id,
              label: item.name + ", " + tokens(item.tokens) + " tokens",
              w: width,
              h: height,
              radius: Math.min(radius.md, width / 2, height / 2),
              clip: true,
            },
            [
              box({
                pin: { left: 0, top: 0, right: 0, bottom: 0 },
                fill: color,
                opacity: 0.34,
              }),
              fits
                ? col(
                    {
                      w: width,
                      h: height,
                      px: 8,
                      py: lines === 2 ? 7 : 0,
                      justify: lines === 2 ? "between" : "center",
                    },
                    [
                      label(item.name, "meta", { color: "text-strong", truncate: true }),
                      lines === 2
                        ? label(tokens(item.tokens), "meta", {
                            color: "text-strong",
                            weight: 600,
                            tabular: true,
                            truncate: true,
                          })
                        : null,
                    ],
                  )
                : width >= 22 && height >= 22
                  ? row({ w: width, h: height, center: true }, [
                      icon(symbolOf(item), "icon-strong", 14, "hammer"),
                    ])
                  : null,
            ],
          ),
        ]),
      ],
    ),
  );
}

function map(state, shown, width) {
  const placed = squarify(
    shown.map((group) => ({ ...group, tokens: total(group.parts) })).toSorted(bySize),
    0,
    0,
    width + gap,
    mapHeight + gap,
  );
  return box(
    { key: "context-map", w: width, h: mapHeight, shrink: false },
    placed.flatMap(({ item: { color, parts }, x, y, w, h }) =>
      squarify(parts, x, y, w, h).map((place) => tile(state, place, color)),
    ),
  );
}

const hitOf = ({ inputTokens, cachedTokens }) =>
  inputTokens > 0 && cachedTokens != null ? Math.floor((cachedTokens / inputTokens) * 100) : null;

function stat(key, figure, name, detail) {
  return row({ key, gap: 8, align: "center", shrink: false }, [
    label(figure, "title", { tabular: true, shrink: false }),
    col({ shrink: false }, [
      label(name, "meta", { weight: 500, color: "text-weak" }),
      label(detail, "meta", { tabular: true }),
    ]),
  ]);
}

/** How long the prompt cache still holds, in the largest unit that fits. */
function expiry(at, now) {
  const minutes = Math.ceil((Date.parse(at) - now) / 60_000);
  if (minutes <= 0) return "Expired";
  return "Expires in " + (minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h");
}

function head({ use, held, now, compact, width }) {
  const last = held?.compacted ? null : held?.turns.at(-1);
  const hit = last && hitOf(last);
  const expiresAt = use?.promptCacheExpiresAt ?? held?.cacheExpiresAt;
  return row({ key: "context-head", w: "full", h: 36, gap: 20, align: "center", shrink: false }, [
    use
      ? stat(
          "context-used",
          use.maxTokens > 0
            ? Math.round(Math.min(1, use.usedTokens / use.maxTokens) * 100) + "%"
            : tokens(use.usedTokens),
          "Context",
          use.maxTokens > 0 ? tokens(use.usedTokens) + " / " + tokens(use.maxTokens) : "tokens",
        )
      : null,
    hit == null
      ? null
      : stat(
          "context-cache",
          hit + "%",
          "Cache hit",
          expiresAt ? expiry(expiresAt, now) : tokens(last.cachedTokens) + " cached",
        ),
    box({ grow: 1 }),
    compact
      ? button({
          key: "context-compact",
          title: "Compact",
          symbol: "restore",
          showTitle: width >= narrow,
          compact: true,
          disabled: !compact.run,
          tooltip: "Replace the conversation so far with a summary",
          tooltipSide: "bottom",
          onPress: compact.run,
        })
      : null,
  ]);
}

function bars(kind, turn, top) {
  const px = (count) => Math.max(count > 0 ? 2 : 0, Math.round((count / top) * chartHeight));
  const hit = hitOf(turn);
  const bar = (fill, h, corner, opacity) =>
    h > 0 ? box({ w: "full", maxW: 24, h, fill, radius: corner, opacity, shrink: false }) : null;
  if (kind === "cache") return [bar("chart-blue", px(hit ?? 0), radius.xs)];
  const added = px(turn.addedTokens ?? 0);
  if (kind === "added") return [bar("chart-blue", added, radius.xs)];
  const kept = px(turn.usedTokens ?? 0) - added - gap;
  return [
    bar("chart-blue", added, radius.xs),
    kept > 0 ? box({ h: gap, shrink: false }) : null,
    bar("chart-blue", kept, 0, 0.32),
  ];
}

const divider = (key) =>
  tooltip({ text: "Compacted" }, [
    col(
      { key, w: 16, h: chartHeight, gap: 4, align: "center", shrink: false, label: "Compacted" },
      [box({ w: 1, grow: 1, fill: "border-base" }), icon("restore", "icon-weaker", 12)],
    ),
  ]);

const textOf = ({ text }) => text.trim().replace(/\s+/g, " ") || "Message without text";

function chart(state, { turns, compacted }, kind, jumpTo) {
  const largest = (of) => Math.max(1, ...turns.map(of));
  const top =
    kind === "cache"
      ? 100
      : 1.04 * largest((turn) => (kind === "added" ? turn.addedTokens : turn.usedTokens) ?? 0);
  return col({ key: "context-chart", w: "full", shrink: false }, [
    row({ w: "full", h: chartHeight, gap, align: "end" }, [
      ...turns.flatMap((turn, index) => {
        const id = "turn-" + turn.runId;
        const hit = hitOf(turn);
        const jump = turn.itemId ? () => jumpTo(turn.itemId) : undefined;
        const column = marks(
          state,
          id,
          "context-" + id,
          col(
            {
              key: "context-" + id,
              role: "button",
              label: [
                textOf(turn),
                ...(turn.addedTokens == null ? [] : ["added " + tokens(turn.addedTokens)]),
                ...(turn.usedTokens == null ? [] : [tokens(turn.usedTokens) + " in context"]),
                ...(hit == null ? [] : ["cache hit " + hit + "%"]),
              ].join(", "),
              ...(jump ? { onPress: jump, focusable: true } : { disabled: true }),
              grow: 1,
              minW: 0,
              h: chartHeight,
              justify: "end",
              align: "center",
              radius: radius.xs,
              hover: "surface-hover",
            },
            bars(kind, turn, top),
          ),
        );
        return turn.compacted && index > 0 ? [divider("context-cut-" + index), column] : [column];
      }),
      compacted ? divider("context-cut-last") : null,
    ]),
    box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
  ]);
}

const kinds = [
  { key: "added", title: "Added", of: (turn) => turn.addedTokens },
  { key: "total", title: "Total", of: (turn) => turn.usedTokens },
  { key: "cache", title: "Cache hit", of: hitOf },
];

function turnBar(state, { turns }, offered, kind, width) {
  const lit = turns.find(({ runId }) => state.lit === "turn-" + runId);
  const hit = lit && hitOf(lit);
  const figure = (text) => label(text, "meta", { tabular: true, shrink: false });
  return row({ key: "context-turns", w: "full", gap: 12, align: "center", shrink: false }, [
    row({ grow: 1, minW: 0, gap: width < narrow ? 6 : 12, align: "center" }, [
      lit
        ? label(textOf(lit), "meta", { color: "text-strong", grow: 1, minW: 0, truncate: true })
        : label(offered.length > 1 ? "By turn" : offered[0].title + " by turn", "section", {
            truncate: true,
          }),
      lit?.addedTokens != null && (width >= narrow || kind !== "cache")
        ? figure("+" + tokens(lit.addedTokens))
        : null,
      hit != null && (width >= narrow || kind === "cache") ? figure(hit + "% cached") : null,
    ]),
    offered.length > 1
      ? ui.segments(
          offered,
          kind,
          (key) => {
            state.chart = key;
          },
          "context-chart-kind",
          true,
        )
      : null,
  ]);
}

function line(props, name, count, { symbol, open, inner } = {}) {
  return row(
    {
      w: "full",
      h: inner ? 28 : 30,
      pl: inner ? 34 : 8,
      pr: 8,
      gap: 10,
      align: "center",
      shrink: false,
      radius: radius.md,
      ...(props.onPress
        ? { role: "button", focusable: true, hover: "surface-hover", press: "surface-press" }
        : {}),
      label: name + ", " + tokens(count) + " tokens",
      ...props,
    },
    [
      symbol ? icon(symbol, "icon-weaker", 16, "hammer") : null,
      row({ grow: 1, minW: 0, gap: 6, align: "center" }, [
        label(name, "control", {
          color: inner ? "text-weak" : "text-strong",
          minW: 0,
          truncate: true,
        }),
        open === undefined ? null : chevron(open),
      ]),
      label(tokens(count), "control", {
        color: inner ? "text-weaker" : "text-weak",
        tabular: true,
        shrink: false,
      }),
    ],
  );
}

function partRows(state, part, openFile) {
  const id = "part-" + part.id;
  const items = part.items ?? [];
  const open = items.length > 0 ? state.open.has(part.id) : undefined;
  const key = "context-part-" + part.id;
  const heading = marks(
    state,
    id,
    key,
    line(
      {
        key,
        fill: state.lit === id ? "surface-hover" : undefined,
        ...(open === undefined
          ? {}
          : {
              onPress() {
                if (!state.open.delete(part.id)) state.open.add(part.id);
              },
            }),
      },
      part.name,
      part.tokens,
      { symbol: symbolOf(part), open },
    ),
  );
  if (!open) return [heading];
  return [
    heading,
    ...items.map(({ name, tokens: count, path }, index) => {
      const itemKey = key + "-" + index;
      return line(
        { key: itemKey, ...(path ? { onPress: () => openFile(path, itemKey) } : {}) },
        name,
        count,
        { inner: true },
      );
    }),
    part.more
      ? line({ key: key + "-more" }, part.more + " more", Math.max(0, part.tokens - total(items)), {
          inner: true,
        })
      : null,
  ];
}

function section(state, { id, name, color, parts }, openFile) {
  return col({ key: "context-" + id, w: "full", pt: 12, shrink: false }, [
    row({ w: "full", h: 28, px: 8, gap: 8, align: "center", shrink: false }, [
      box({ w: 8, h: 8, radius: 4, fill: color, shrink: false }),
      label(name, "section", { grow: 1 }),
      label(tokens(total(parts)), "section", { tabular: true, shrink: false }),
    ]),
    ...parts.flatMap((part) => partRows(state, part, openFile)),
  ]);
}

/**
 * What fills the context of a thread: `use` is how full it is now, null when that isn't known, and
 * `held` what the last read found, null until the first one.
 */
module.exports = (input) => {
  const { threadId, use, held, error, retry, jumpTo, openFile } = input;
  const width = Math.max(240, Math.round(input.width ?? 520));
  const failure = error
    ? row({ key: "context-failure", w: "full", pt: 12, shrink: false }, [
        ui.feedback("context-error", error, {
          action: button({
            key: "context-retry",
            title: "Try again",
            compact: true,
            onPress: retry,
          }),
        }),
      ])
    : null;
  const turns = held?.turns ?? [];
  if (!use && !turns.length) {
    if (failure) return col({ w: "full", px: inset }, [failure]);
    return held ? ui.emptyState({ symbol: "context", title: "Nothing in context yet" }) : null;
  }
  const state = stateOf(threadId);
  const offered = kinds.filter(({ of }) => turns.some((turn) => of(turn) != null));
  const kind = (offered.find(({ key }) => key === state.chart) ?? offered[0])?.key;
  const shown = groups
    .map((group) => ({
      ...group,
      parts: (held?.parts ?? []).filter((part) => part.group === group.id).toSorted(bySize),
    }))
    .filter(({ parts }) => parts.length > 0);
  return col(
    { key: "context-view", w: "full", grow: 1, minH: 0, scrollY: true, px: inset, pt: 14, pb: 24 },
    [
      head({ ...input, width }),
      failure,
      shown.length
        ? col({ key: "context-parts", w: "full", pt: 12, gap: 6, shrink: false }, [
            map(state, shown, width - 2 * inset),
            label("Estimated", "count"),
          ])
        : null,
      offered.length
        ? col({ w: "full", pt: 12, gap: 10, shrink: false }, [
            turnBar(state, held, offered, kind, width),
            chart(state, held, kind, jumpTo),
          ])
        : null,
      ...shown.map((group) => section(state, group, openFile)),
    ],
  );
};
