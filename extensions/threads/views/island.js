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

function cap(state, { asks, open, toggle, queued, alerts }) {
  const { key, tone, message, detail, time, dismiss } = state;
  const actions = (state.actions ?? []).filter(Boolean);
  const trailing = actions.length > 0 || !!dismiss;
  return row(
    {
      key,
      role: asks || tone === "neutral" ? "status" : "alert",
      label: shownText(state),
      h: pillH,
      minW: 0,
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
          queued
            ? label(queued + " queued", "control", { color: "text-weaker", shrink: false })
            : null,
          alerts
            ? label(alerts + " more", "control", { color: "status-warning", shrink: false })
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

function card(width, scrolled, actions, asked) {
  const content = col({ w: "full", minH: 0, shrink: true, pad: inset, gap: 12 }, scrolled);
  return col({ key: "island-body", w: width, minH: 0, shrink: true }, [
    fadeScroll({ fade: 20, fromTop: true }, [
      asked
        ? col({ w: "full", minH: 0, shrink: true }, [
            swap({ id: asked.key, size: asked.step ?? "", fromTop: true }, [content]),
          ])
        : content,
    ]),
    actions ? box({ w: "full", px: inset, pb: inset, shrink: false }, [actions]) : null,
    box({ w: "full", h: 1, fill: "border-weak", shrink: false }),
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
 * into its own details with the other states above them. A `request` is always on top and opens itself.
 */
function island({ threadId, states, request, opened, reopens = 0, queued = 0, list, maxW, room }) {
  const [top, ...rest] = [request, ...states]
    .filter(Boolean)
    .map((state) => ({ tone: "neutral", ...state }));
  const asks = !!request;
  const group = top && (asks || top.tone !== "neutral" ? top.key : "work");
  const others = rest.filter((state) => !asks || state.tone !== "neutral");
  const long = top && !asks && shownText(top).length > longLine;
  const own = [
    ...(top?.children ?? []),
    long ? label(shownText(top), "control", { color: "text-weak", wrap: true }) : null,
  ].filter(Boolean);
  const expandable = !!top && (asks || own.length > 0 || others.length > 0);
  const open =
    expandable && ([top, ...rest].some((state) => state.open) || opened.has(group) !== asks);
  const drawn = top
    ? [
        cap(top, {
          asks,
          open,
          toggle: expandable
            ? () => {
                if (opened.has(group)) opened.delete(group);
                else opened.add(group);
              }
            : undefined,
          queued: (open && !asks) || top.key === "queue-tray" ? 0 : queued,
          alerts: others.filter((state) => state.tone !== "neutral").length,
        }),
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
      body: open ? top.key + "-" + others.map(({ key }) => key) : undefined,
      list: list ?? undefined,
    },
    [box({ radius: corner(), shadow: "floating" }), ...drawn, ...(list ? [wayBack(top)] : [])],
  );
}

module.exports = { island, spinner, pillH, gap };
