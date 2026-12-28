const {
  col,
  copyText,
  fadeScroll,
  icon,
  iconButton,
  label,
  radius,
  row,
  swap,
  toolbarActions,
  toolbarLayout,
  tooltip,
} = require("./view");

const inset = 20;
const maxH = 190;
const shortMessage = 48;
const tones = {
  neutral: { ink: "text-weak", symbol: "icon-weak" },
  warning: { ink: "status-warning", symbol: "status-warning" },
  danger: { ink: "status-danger", symbol: "status-danger" },
};

function trim(part) {
  return part.trim().replace(/\.$/, "");
}

function sentence(text) {
  const at = text.search(/\.\s/);
  if (at < 0) return { message: trim(text), detail: null };
  return { message: trim(text.slice(0, at + 1)), detail: trim(text.slice(at + 1)) || null };
}

function action({ key, title, raised = false, disabled = false, onPress, copy }) {
  const node = row(
    {
      key,
      role: "button",
      label: title,
      ...(disabled || (!onPress && !copy)
        ? { disabled: true }
        : { focusable: true, onPress: onPress ?? (() => {}) }),
      h: 26,
      px: 10,
      center: true,
      shrink: false,
      radius: 13,
      fill: raised ? (disabled ? "surface-press" : "surface-inverse") : undefined,
      hover: disabled ? undefined : raised ? "surface-inverse-hover" : "surface-hover",
      press: raised ? "surface-inverse-hover" : "surface-press",
    },
    [
      label(title, "control", {
        weight: 500,
        color: disabled ? "text-weaker" : raised ? "text-on-inverse" : "text-weak",
      }),
    ],
  );
  const wrapped = tooltip({ text: title }, [node]);
  return copy && !disabled
    ? copyText({ text: copy.text, onCopied: copy.onCopied }, [wrapped])
    : wrapped;
}

function item({
  key,
  tone = "neutral",
  symbol,
  lead,
  message,
  detail = null,
  time = null,
  messageKey = key + "-message",
  detailKey = key + "-detail",
  actions = [],
  dismiss,
  dismissKey = key + "-dismiss",
  dismissTitle = "Dismiss",
  children = null,
}) {
  const ink = tones[tone];
  const shown = actions.filter(Boolean);
  const trailing = shown.length > 0 || !!dismiss;
  return col(
    {
      key,
      role: tone === "neutral" ? "status" : "alert",
      label: detail ? message + ". " + detail : message,
      w: "full",
      shrink: false,
      enter: "none",
      exit: "none",
    },
    [
      row(
        {
          w: "full",
          h: 30,
          pl: 12,
          pr: trailing ? 4 : 12,
          gap: 6,
          align: "center",
          shrink: false,
        },
        [
          lead ? lead() : icon(symbol, ink.symbol, 14),
          row({ grow: 1, minW: 0, gap: 6, align: "center", clip: true }, [
            label(message, "meta", {
              key: messageKey,
              weight: 500,
              color: ink.ink,
              ...(detail && message.length <= shortMessage
                ? { shrink: false }
                : { minW: 0, shrink: true, truncate: true }),
            }),
            time,
            detail
              ? label(detail, "meta", {
                  key: detailKey,
                  color: "text-weak",
                  minW: 0,
                  truncate: true,
                })
              : null,
          ]),
          trailing
            ? toolbarActions([
                ...shown,
                dismiss
                  ? iconButton({
                      key: dismissKey,
                      title: dismissTitle,
                      symbol: "close",
                      size: 22,
                      iconSize: 12,
                      color: "icon-weak",
                      onPress: dismiss,
                    })
                  : null,
              ])
            : null,
        ],
      ),
      children?.filter(Boolean).length
        ? col({ w: "full", gap: 1, px: 4, pb: 4 }, children.filter(Boolean))
        : null,
    ],
  );
}

function queued({ key, text, muted = false, tag = null, actions = [] }) {
  return row(
    {
      key,
      w: "full",
      h: 28,
      pl: 8,
      pr: 3,
      gap: 8,
      align: "center",
      shrink: false,
      radius: radius.lg,
      hover: "surface-hover",
      hoverGroup: true,
    },
    [
      label(text, "control", {
        grow: 1,
        minW: 0,
        truncate: true,
        color: muted ? "text-weaker" : "text-strong",
      }),
      tag ? label(tag, "meta", { color: "text-weaker", shrink: false }) : null,
      row(
        {
          gap: toolbarLayout.gap,
          align: "center",
          shrink: false,
          revealOnHover: true,
          hoverTransition: 0.1,
        },
        actions.filter(Boolean),
      ),
    ],
  );
}

function more({ key, title, onPress }) {
  return row(
    {
      key,
      role: "button",
      label: title,
      focusable: true,
      onPress,
      h: 22,
      pl: 8,
      align: "center",
      shrink: false,
      radius: radius.lg,
    },
    [label(title, "meta", { color: "text-weaker" })],
  );
}

function dock(threadId, rows, maxW) {
  const shown = rows.filter(Boolean);
  return col({ key: "composer-dock-frame", w: "full", maxW, px: inset, shrink: false }, [
    col(
      shown.length
        ? {
            key: "composer-dock",
            w: "full",
            mb: 1,
            fill: "surface-1",
            corners: [radius.panel, radius.panel, 0, 0],
            shadow: "raised",
            shrink: false,
            enter: "none",
            exit: "none",
          }
        : { w: "full", exit: "none" },
      [
        swap({ id: "dock-" + threadId, state: shown.length ? "rows" : "empty" }, [
          shown.length
            ? fadeScroll({ fade: 20 }, [
                col(
                  {
                    key: "composer-dock-rows",
                    w: "full",
                    maxH,
                    corners: [radius.panel, radius.panel, 0, 0],
                    clip: true,
                  },
                  shown,
                ),
              ])
            : null,
        ]),
      ],
    ),
  ]);
}

module.exports = { action, dock, item, maxH, more, queued, sentence };
