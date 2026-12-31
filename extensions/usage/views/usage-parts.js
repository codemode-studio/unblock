const { tokens } = require("./usage-limits");
const { amount, gridOf, startLabel, totalsOf, usd } = require("./usage-model");
const {
  agentIcon,
  box,
  col,
  hoverIntent,
  label,
  radius,
  row,
  sectionHeading,
  tooltip,
} = require("./view");

const PLOT = 170;
const AXIS = 48;
const LOW = 20;

const percent = (part) => (part * 100).toFixed(1).replace(/\.0$/, "") + "%";
const figure = (text, props) =>
  label(text, "control", { color: "text-strong", tabular: true, shrink: false, ...props });
const cell = (w, text, props) =>
  row({ w, justify: "end", shrink: false }, [figure(text, { truncate: true, ...props })]);
const nameLabel = (text) =>
  label(text, "control", { color: "text-strong", grow: 1, minW: 0, truncate: true });
const ink = ({ shade }) => ({ fill: "text-strong", opacity: shade });
const quiet = (isQuiet) => (isQuiet ? { color: "text-weaker" } : {});
const head = (w, title) => row({ w, justify: "end", shrink: false }, [label(title, "section")]);

const mark = ({ color, opacity }) =>
  box({ w: 8, h: 8, radius: 4, fill: color, opacity, shrink: false });
const logo = ({ id, driver, accentColor }, size = 16) =>
  agentIcon(driver, size, id, accentColor ?? null);

function meter({ left, pace }, { color, opacity }) {
  const bar = box({ key: "usage-meter", grow: 1, minW: 40, h: 14 }, [
    row({ pin: { left: 0, right: 0, top: 3 }, h: 8, radius: 4, clip: true, fill: "surface-3" }, [
      left > 0
        ? box({
            grow: left,
            h: 8,
            radius: 4,
            fill: left <= LOW ? "status-warning" : color,
            opacity: left <= LOW ? 1 : opacity,
          })
        : null,
      left < 100 ? box({ grow: 100 - left, h: 8 }) : null,
    ]),
    pace === null
      ? null
      : row({ pin: { left: 0, right: 0, top: 0 }, h: 14 }, [
          box({ grow: pace, h: 14 }),
          box({ w: 2, h: 14, radius: 1, fill: "text-strong", shrink: false }),
          box({ grow: 100 - pace, h: 14 }),
        ]),
  ]);
  return pace === null ? bar : tooltip({ text: pace + "% left at an even pace" }, [bar]);
}

function limitRow(key, leading, limit, agent, width) {
  const narrow = width < 460;
  return row({ key, w: "full", h: 32, gap: narrow ? 10 : 16, align: "center", shrink: false }, [
    row({ w: narrow ? 104 : 168, gap: 10, align: "center", shrink: false }, leading),
    meter(limit, agent),
    cell(64, limit.left + "% left", { color: limit.left ? "text-strong" : "status-danger" }),
    narrow ? null : cell(60, limit.resets ?? "", { color: "text-weaker" }),
  ]);
}

function chart({ history, agents, metric, lit, onLit, width }) {
  const { starts, at } = history;
  const heights = starts.map((start) => totalsOf(at.get(start), metric));
  const most = Math.max(0, ...heights.map(({ value }) => value));
  const grid = gridOf(most);
  const top = grid.at(-1) || 1;
  const each = (width - AXIS) / starts.length;
  const gap = each > 40 ? 12 : each > 14 ? 4 : 1;
  const w = Math.max(1, Math.min(24, Math.floor(each - gap)));
  const now = Date.now();
  const bars = starts.map((start, index) => {
    const { value, byAgent } = heights[index];
    const parts = agents.flatMap((agent) => {
      const h = Math.round(((byAgent.get(agent.id) ?? 0) / top) * PLOT);
      return byAgent.get(agent.id) > 0 ? [{ agent, h: Math.max(1, h) }] : [];
    });
    return hoverIntent(
      {
        id: "usage-bar-" + start,
        onHover: ({ inside }) => onLit(start, inside),
      },
      [
        col(
          {
            key: "usage-bar-" + start,
            label: startLabel(start, now) + ", " + amount(metric, value),
            grow: 1,
            minW: 0,
            h: PLOT,
            gap: 1,
            justify: "end",
            align: "center",
            radius: radius.xs,
            fill: lit === start ? "surface-hover" : undefined,
          },
          parts.toReversed().map(({ agent, h }) =>
            box({
              w,
              h,
              radius: Math.min(radius.xs, h / 2),
              fill: agent.color,
              opacity: agent.opacity * (lit && lit !== start ? 0.35 : 1),
              shrink: false,
            }),
          ),
        ),
      ],
    );
  });
  const edges = [starts[0], starts[Math.floor(starts.length / 2)], starts.at(-1)];
  return col({ key: "usage-chart", w: "full", gap: 6, shrink: false }, [
    box({ w: "full", h: PLOT }, [
      ...grid.map((value, index) => {
        const y = PLOT - Math.round((value / top) * PLOT);
        return row(
          {
            key: "usage-line-" + index,
            pin: { left: 0, right: 0, top: y - 7 },
            h: 14,
            align: "center",
          },
          [
            row({ w: AXIS, pr: 8, justify: "end", shrink: false }, [
              label(
                metric === "cost" ? usd(value, value > 0 && top < 10) : tokens(value),
                "count",
                {
                  tabular: true,
                },
              ),
            ]),
            box({ grow: 1, h: 1, fill: "border-weak" }),
          ],
        );
      }),
      row({ pin: { left: AXIS, right: 0, top: 0 }, h: PLOT }, bars),
    ]),
    row(
      { w: "full", pl: AXIS, justify: "between" },
      edges.map((start) => label(startLabel(start, now), "count", { tabular: true })),
    ),
  ]);
}

const stat = (key, value, title) =>
  col({ key, shrink: false }, [
    label(value, "title", { tabular: true }),
    label(title, "meta", { key: key + "-title" }),
  ]);

function split(types, metric) {
  const total = types.reduce((all, { value }) => all + value, 0);
  if (!total) return null;
  return col({ key: "usage-types", w: "full", gap: 8, shrink: false }, [
    sectionHeading({
      title: metric === "cost" ? "Cost by type" : "Tokens by type",
      variant: "settings",
    }),
    row(
      { w: "full", h: 8, gap: 2, radius: 4, clip: true },
      types.map((type) =>
        type.value > 0
          ? box({
              key: "usage-type-" + type.id,
              grow: type.value / total,
              minW: 2,
              h: 8,
              ...ink(type),
            })
          : null,
      ),
    ),
    row(
      { w: "full", gap: 12 },
      types.map((type) =>
        col({ grow: 1, minW: 0, gap: 2 }, [
          row({ w: "full", gap: 6, align: "center" }, [
            box({ w: 8, h: 8, radius: radius.xs, shrink: false, ...ink(type) }),
            label(type.title, "meta", { minW: 0, truncate: true }),
          ]),
          figure(amount(metric, type.value)),
        ]),
      ),
    ),
  ]);
}

function modelTable({ models, totals }, { metric, isAlone, width }) {
  const wide = width >= 560;
  const of = (model) => (metric === "cost" ? model.cost : model.tokens);
  const most = Math.max(...models.map(of)) || 1;
  return col({ key: "usage-models", w: "full", shrink: false }, [
    row({ w: "full", h: 28, gap: 12, align: "center" }, [
      label("Model", "section", { grow: 1, minW: 0 }),
      wide ? head(48, "Share") : null,
      head(88, "Cost"),
      head(60, "Tokens"),
    ]),
    ...models.map((model) =>
      row({ key: "usage-model-" + model.key, w: "full", h: 36, gap: 12, align: "center" }, [
        row({ grow: 1, minW: 0, gap: 10, align: "center" }, [
          isAlone ? null : model.agent ? logo(model.agent, 14) : box({ w: 14, h: 14 }),
          label(model.name, "control", {
            color: "text-strong",
            grow: 1,
            minW: 0,
            truncate: true,
          }),
        ]),
        wide
          ? row({ w: 160, shrink: false }, [
              box({
                w: Math.max(2, Math.round((of(model) / most) * 160)),
                h: 4,
                radius: 2,
                fill: model.agent?.color ?? "surface-4",
                opacity: model.agent?.opacity ?? 1,
              }),
            ])
          : null,
        wide
          ? cell(48, totals.value ? percent(of(model) / totals.value) : "0%", {
              color: "text-weaker",
            })
          : null,
        cell(
          88,
          model.unpriced && !model.cost ? "No price" : usd(model.cost),
          quiet(metric !== "cost" || (model.unpriced > 0 && !model.cost)),
        ),
        cell(60, tokens(model.tokens), quiet(metric === "cost")),
      ]),
    ),
  ]);
}

module.exports = {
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
};
