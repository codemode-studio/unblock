const {
  box,
  col,
  fadeScroll,
  icon,
  iconButton,
  island: shape,
  label,
  radius,
  row,
  spin,
  swap,
} = require("./view");
const dock = require("./dock");

const gap = 10;
const pillH = 36;
const inset = 14;
const askW = 520;
const listW = 440;
const longLine = 64;
const tones = { neutral: "icon-base", warning: "status-warning", danger: "status-danger" };

const corner = () => Math.round(radius.panel * 1.5);

function spinner(id) {
  return row({ key: "island-spinner", shrink: false }, [
    spin({ id, active: true }, [icon("spinner", "icon-base", 15)]),
  ]);
}

function shownText({ message, detail }) {
  return detail ? message + ". " + detail : message;
}

function leading({ lead, symbol, tone }) {
  return lead ? lead() : icon(symbol, tones[tone], 15);
}

function cap(state, { asks, open, toggle, alerts, queued, wide, most }) {
  const { key, tone, message, detail, time, dismiss } = state;
  const actions = (state.actions ?? []).filter(Boolean);
  const trailing = actions.length > 0 || !!dismiss;
  return row(
    {
      key,
      role: asks || tone === "neutral" ? "status" : "alert",
      label: shownText(state),
      ...(wide ? { w: listW } : {}),
      ...(most ? { maxW: most } : {}),
      h: pillH,
      minW: 0,
      shrink: true,
      pr: trailing ? 5 : 0,
      gap: 4,
      align: "center",
    },
    [
      row(
        {
          key: "island-toggle",
          ...(toggle
            ? {
                role: "button",
                label: (open ? "Hide " : "Show ") + "details",
                focusable: true,
                onPress: toggle,
              }
            : {}),
          h: "full",
          minW: 0,
          shrink: true,
          ...(wide ? { grow: 1 } : {}),
          pl: 14,
          pr: trailing ? 6 : 14,
          gap: 8,
          align: "center",
        },
        [
          leading(state),
          label(message, "control", {
            key: key + "-message",
            weight: 500,
            color: "text-strong",
            ...(detail && message.length <= longLine
              ? { shrink: false }
              : { minW: 0, shrink: true, truncate: true }),
          }),
          time ?? null,
          detail
            ? label(detail, "control", {
                key: key + "-detail",
                color: "text-weaker",
                minW: 0,
                shrink: true,
                truncate: true,
              })
            : null,
          alerts
            ? label(alerts + " more", "control", { color: "status-warning", shrink: false })
            : null,
          wide ? box({ grow: 1 }) : null,
          queued
            ? label(queued, "control", {
                key: "island-queued",
                pl: 4,
                color: "text-weaker",
                shrink: false,
                tabular: true,
              })
            : null,
          toggle
            ? row({ w: 12, h: 12, center: true, shrink: false, rotate: open ? 180 : 0 }, [
                icon("up", "icon-weak", 12),
              ])
            : null,
        ],
      ),
      ...actions,
      dismiss
        ? iconButton({
            key: state.dismissKey ?? key + "-dismiss",
            title: state.dismissTitle ?? "Dismiss",
            symbol: "close",
            size: 26,
            iconSize: 13,
            corner: 13,
            color: "icon-weak",
            onPress: dismiss,
          })
        : null,
    ],
  );
}

const rule = () => box({ w: "full", h: 1, fill: "border-weak", shrink: false });

function card(width, scrolled, actions, asked, queue) {
  const content = col({ w: "full", minH: 0, shrink: true, pad: inset, gap: 12 }, scrolled);
  return col({ key: "island-body", w: width, minH: 0, shrink: true }, [
    scrolled.length
      ? fadeScroll({ fade: 20, fromTop: true }, [
          asked
            ? col({ w: "full", minH: 0, shrink: true }, [
                swap({ id: asked.key, size: asked.step ?? "", fromTop: true }, [content]),
              ])
            : content,
        ])
      : null,
    scrolled.length && queue ? rule() : null,
    queue,
    actions ? box({ w: "full", px: inset, pb: inset, shrink: false }, [actions]) : null,
    rule(),
  ]);
}

function wayBack(top) {
  return row(
    {
      key: "scroll-to-end",
      role: "button",
      label: "Scroll to end",
      focusable: true,
      h: pillH,
      px: 14,
      gap: 8,
      align: "center",
      hover: "surface-hover",
      press: "surface-press",
    },
    [
      top ? leading(top) : null,
      label("Scroll to end", "control", { weight: 500, color: "text-strong" }),
      icon("arrow-down", "icon-base", 14),
    ],
  );
}

/**
 * The most urgent of `states`, which come most urgent first, as one pill over the composer. It opens
 * into its own details with the other states above them, then the messages in `queue`. A `request` is
 * always on top, opens itself and only counts them. A state's `follow` hears whether its details show.
 */
function island({ threadId, states, request, queue, opened, reopens = 0, list, maxW, room }) {
  const queued = queue?.count ? queue.count + " queued" : null;
  const [top, ...rest] = [
    request,
    ...states,
    queued && !request && !states.length
      ? { key: "queue-tray", symbol: "queue", message: queued }
      : null,
  ]
    .filter(Boolean)
    .map((state) => ({ tone: "neutral", ...state }));
  const asks = !!request;
  const lists = !!queued && !asks;
  if (!queued) opened.delete("queue");
  const group = top && (asks || top.tone !== "neutral" ? top.key : "work");
  const groups = lists ? ["queue", group] : [group];
  const toggled = groups.some((each) => opened.has(each));
  const others = rest.filter((state) => !asks || state.tone !== "neutral");
  const long = top && !asks && !top.children?.length && shownText(top).length > longLine;
  const own = [
    ...(top?.children ?? []),
    long ? label(shownText(top), "control", { color: "text-weak", wrap: true }) : null,
  ].filter(Boolean);
  const expandable = !!top && (asks || lists || own.length > 0 || others.length > 0);
  const open = expandable && ([top, ...rest].some((state) => state.open) || toggled !== asks);
  const shown = open ? [top, ...others] : [];
  for (const state of [top, ...rest]) state?.follow?.(shown.includes(state));
  const drawn = top
    ? [
        row({ key: "island-line", minW: 0 }, [
          cap(top, {
            asks,
            open,
            toggle: expandable
              ? () => {
                  if (toggled) for (const each of groups) opened.delete(each);
                  else opened.add(groups[0]);
                }
              : undefined,
            queued: top.key === "queue-tray" ? null : queued,
            wide: open && lists,
            most: open && !asks ? listW : null,
            alerts: others.filter((state) => state.tone !== "neutral").length,
          }),
        ]),
      ]
    : [];
  if (open)
    drawn.push(
      card(
        asks ? askW : listW,
        [
          others.length ? col({ gap: 2, mx: -4 }, others.toReversed().map(dock.item)) : null,
          ...own,
        ].filter(Boolean),
        asks ? top.footer : null,
        request,
        lists ? queue.list() : null,
      ),
    );
  return shape(
    {
      id: "island-" + threadId + "-" + reopens,
      corner: corner(),
      gap,
      line: pillH,
      most: maxW,
      room,
      cap: top?.key,
      body: open ? (lists ? "queue" : top.key) + "-" + others.map(({ key }) => key) : undefined,
      list: list ?? undefined,
    },
    [box({ radius: corner(), shadow: "floating" }), ...drawn, ...(list ? [wayBack(top)] : [])],
  );
}

module.exports = { island, spinner, pillH, gap };
