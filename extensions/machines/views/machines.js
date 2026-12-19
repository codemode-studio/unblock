const {
  accessLevels,
  privateText,
  anchored,
  box,
  button,
  col,
  confirmDialog,
  copyText,
  dialogActions,
  feedback,
  icon,
  iconButton,
  iconTextButton,
  label,
  menu,
  menuDivider,
  menuItem,
  radius,
  row,
  segments,
  selectTrigger,
  windowDrag,
} = require("./view");
const { ago } = require("./time");

const levels = {
  "read-only": "Read only",
  "approval-required": "Ask for approval",
  "auto-accept-edits": "Accept edits",
  auto: "Approve for me",
  "full-access": "Full access",
};
const card = { radius: radius.panel, fill: "surface-1", shadow: "raised", shrink: false };
const errors = {
  pair: "Couldn’t generate a pairing code.",
  approve: "Couldn’t approve the request.",
  deny: "Couldn’t decline the request.",
  narrow: "Couldn’t change access.",
  forget: "Couldn’t forget the device.",
  unlink: "Couldn’t remove the link.",
};

function routeName(route) {
  if (route === "tailscale") return "Tailscale";
  if (route === "ssh") return "SSH";
  return route ? route[0].toUpperCase() + route.slice(1) : null;
}

function count(n, noun) {
  return n + " " + noun + (n === 1 ? "" : "s");
}

function tile(symbol) {
  return row(
    {
      w: 26,
      h: 26,
      center: true,
      shrink: false,
      radius: radius.md,
      fill: "bg-weak",
      shadow: "track",
    },
    [icon(symbol, "icon-strong", 14)],
  );
}

function rule() {
  return box({ w: "full", h: 1, shrink: false, fill: "border-weak" });
}

function fact(name, value, minH = 32) {
  return col({ w: "full", shrink: false }, [
    rule(),
    row({ w: "full", minH, gap: 12, align: "center" }, [
      row({ w: 52, shrink: false }, [label(name, "meta")]),
      ...value,
    ]),
  ]);
}

function identityText(key, data, style = "card") {
  return label(data.name, style, {
    key: key + "-name",
    color: "text-strong",
    truncate: true,
  });
}

function addressRows(addresses) {
  return (addresses ?? []).map(({ url }, index) =>
    label(url, "reference", { key: "machine-address-" + index, wrap: true }),
  );
}

function identity(item, inMap = false) {
  const accessMeta = !inMap && item.type === "link" ? accessLevels[item.data.level] : null;
  const subColor = item.expired
    ? "status-warning"
    : accessMeta?.warning
      ? "status-warning"
      : "text-weaker";
  return col({ grow: 1, minW: 0, gap: 2 }, [
    row({ w: "full", h: 18, shrink: false, gap: 6, align: "center" }, [
      identityText(item.key, item.data),
      box({ w: 6, h: 6, radius: 3, shrink: false, fill: item.color }),
    ]),
    accessMeta
      ? row({ w: "full", align: "center", gap: 5 }, [
          icon(accessMeta.symbol, accessMeta.warning ? "status-warning" : "icon-weak", 12),
          label(item.subtitle, "meta", { truncate: true, color: subColor }),
        ])
      : label(inMap ? item.activity : item.subtitle, "meta", {
          truncate: true,
          color: item.expired ? "status-warning" : "text-weaker",
        }),
  ]);
}

function removalOf({ type, data }) {
  return type === "link" && data.machine
    ? "Unlink machine"
    : type === "device"
      ? "Forget device"
      : null;
}

module.exports = function createPage({ invoke, subscribe, ctx }) {
  let machine = null;
  let links = [];
  const devices = new Map();
  const requests = new Map();
  let statusKey = null;
  let linksKey = null;
  let accessKey = null;
  let pending = null;
  let error = null;
  let tab = "machines-list";
  let panel = null;
  let options = null;
  let removing = null;

  function dismiss() {
    panel = null;
    options = null;
    removing = null;
  }

  function refresh() {
    dismiss();
    error = null;
    if (!ctx.connected) return;
    statusKey = invoke("machines.status", {});
    linksKey = invoke("machines.links", {});
    if (!accessKey) accessKey = subscribe("machines.access", {});
  }

  function start() {
    tab = "machines-list";
    refresh();
  }

  function disconnect() {
    dismiss();
    statusKey = linksKey = accessKey = pending = null;
    machine = null;
    links = [];
    requests.clear();
    devices.clear();
    error = null;
  }

  function run(action, input) {
    if (pending || !ctx.connected) return;
    error = null;
    pending = { id: invoke("machines." + action, input), action, input, panel };
  }

  function access(event) {
    switch (event._tag) {
      case "Snapshot":
        requests.clear();
        devices.clear();
        for (const d of event.devices) devices.set(d.id, d);
        for (const r of event.requests) requests.set(r.id, r);
        break;
      case "RequestAdded":
        requests.set(event.request.id, event.request);
        break;
      case "RequestEnded":
        requests.delete(event.id);
        if (panel?.item?.type === "request") dismiss();
        break;
      case "DeviceChanged":
        devices.set(event.device.id, event.device);
        if (panel?.item?.type === "device" && panel.item.data.id === event.device.id) {
          if (panel.item.data.level !== event.device.level) dismiss();
          else panel.item.data = event.device;
        }
        break;
      case "DeviceRemoved":
        devices.delete(event.id);
        if (panel?.item?.type === "device") dismiss();
        break;
    }
  }

  function receive(frame) {
    if (frame.id === statusKey) {
      statusKey = null;
      if (frame.error) error = { message: "Couldn’t read this machine.", retry: true };
      else machine = frame.result;
      return true;
    }
    if (frame.id === linksKey) {
      linksKey = null;
      if (frame.error) error = { message: "Couldn’t list linked machines.", retry: true };
      else links = frame.result.links;
      return true;
    }
    if (frame.id === accessKey) {
      if (frame.chunk) {
        for (const { item } of frame.result) access(item);
      } else {
        accessKey = null;
        error = { message: "Couldn’t follow paired devices and requests.", retry: true };
      }
      return true;
    }
    if (frame.id !== pending?.id) return false;
    const { action, input, panel: target } = pending;
    pending = null;
    if (frame.error) {
      error = { message: errors[action] };
      dismiss();
    } else if (action === "pair") {
      if (panel === target) panel.pairing = frame.result;
    } else {
      if (action === "unlink") {
        links = links.filter((l) => l.name !== input.name);
        if (frame.result.there === "unreachable")
          error = {
            message: "Link removed here. Forget this machine on the other computer too.",
          };
      }
      if (panel === target) dismiss();
    }
    return true;
  }

  function select(anchor, item) {
    options = null;
    panel =
      panel?.anchor === anchor
        ? null
        : { anchor, item, level: "read-only", kind: "client", visible: new Set() };
  }

  function panelSecret(key, title, text, style = "reference", wrap = false) {
    return privateText({
      key,
      title,
      text,
      style,
      wrap,
      revealed: panel.visible.has(key),
      onPress() {
        if (!panel.visible.delete(key)) panel.visible.add(key);
      },
    });
  }

  function accessFact(kind, current) {
    const all = Object.keys(levels);
    const closeMenu = () => {
      if (panel) panel.choosing = false;
    };
    return fact(
      "Access",
      [
        box({ grow: 1 }),
        selectTrigger({
          key: "machines-level",
          title: "Access",
          valueText: levels[panel.level],
          valueColor: panel.level === "full-access" ? "status-warning" : undefined,
          open: !!panel.choosing,
          onPress: () => {
            panel.choosing = !panel.choosing;
          },
        }),
        panel.choosing
          ? anchored(
              {
                anchor: "machines-level",
                side: "bottom",
                align: "end",
                gap: 4,
                onDismiss: closeMenu,
                focusReturn: "machines-level",
              },
              [
                menu(
                  { key: "machines-level-menu", width: 200, label: "Access" },
                  all
                    .slice(0, current ? all.indexOf(current) : all.length)
                    .filter((level) => kind !== "link" || level !== "auto")
                    .map((level) =>
                      menuItem({
                        key: "machines-level-" + level,
                        symbol: accessLevels[level]?.symbol,
                        title: levels[level],
                        marked: panel.level === level,
                        warning: level === "full-access",
                        onPress: () => {
                          panel.level = level;
                          panel.choosing = false;
                        },
                      }),
                    ),
                ),
              ],
            )
          : null,
      ],
      44,
    );
  }

  function pairContent() {
    const { pairing, visible, kind, level } = panel;
    if (!pairing)
      return [
        segments(
          [
            { key: "pair-client", title: "Device" },
            { key: "pair-link", title: "Machine" },
          ],
          "pair-" + kind,
          (key) => {
            panel.kind = key === "pair-link" ? "link" : "client";
            panel.level = "read-only";
          },
          "pair-kind",
        ),
        accessFact(kind),
        kind === "link"
          ? label(
              "Agents on the linked machine can run commands here at this access level.",
              "meta",
              { wrap: true },
            )
          : null,
        dialogActions([
          button({
            key: "machines-generate",
            title: "Generate code",
            primary: true,
            disabled: !!pending || !ctx.connected,
            onPress: () => run("pair", { kind, level }),
          }),
        ]),
      ];
    if (pairing.expiresAt <= Date.now()) return [label("Pairing code expired.", "control")];
    const expiry = new Date(pairing.expiresAt);
    const addresses = pairing.addresses?.length
      ? pairing.addresses
      : pairing.url
        ? [{ url: pairing.url }]
        : [];
    const pairingAccess = accessLevels[pairing.level];
    return [
      row({ key: "pairing-summary", w: "full", align: "center", gap: 6 }, [
        pairingAccess
          ? icon(pairingAccess.symbol, pairingAccess.warning ? "status-warning" : "icon-weak", 13)
          : null,
        label(
          levels[pairing.level] +
            " · Expires at " +
            expiry.getHours() +
            ":" +
            String(expiry.getMinutes()).padStart(2, "0"),
          "meta",
          { grow: 1, color: pairingAccess?.warning ? "status-warning" : "text-weaker" },
        ),
      ]),
      panelSecret("machines-reveal-code", "pairing code", pairing.code, "reference", true),
      ...addressRows(addresses),
      !addresses.length
        ? label("Enable a route in Machines settings to connect.", "meta", { wrap: true })
        : null,
      visible.has("machines-reveal-code")
        ? copyText({ text: pairing.code }, [
            button({
              key: "machines-copy-code",
              title: "Copy pairing code",
              compact: true,
              onPress: () => {
                panel.visible.delete("machines-reveal-code");
              },
            }),
          ])
        : null,
    ];
  }

  function requestContent(request) {
    const route = routeName(request.route);
    return [
      label(request.name, "card", { key: "machine-request-name", color: "text-strong" }),
      col({ w: "full", shrink: false }, [
        fact("Phrase", [
          panelSecret("machine-reveal-phrase", "phrase", request.phrase, "reference"),
        ]),
        route ? fact("Route", [label(route, "meta", { color: "text-strong" })]) : null,
        accessFact("client"),
      ]),
      label("Approve only if the phrase matches the one on the device.", "meta", {
        wrap: true,
        color: "text-weak",
      }),
      dialogActions([
        button({
          key: "machine-approve",
          title: "Approve",
          primary: true,
          compact: true,
          disabled: !panel.visible.has("machine-reveal-phrase") || !!pending || !ctx.connected,
          onPress: () => run("approve", { request: request.id, level: panel.level }),
        }),
      ]),
    ];
  }

  function removal() {
    if (!removing) return null;
    const { item, anchor } = removing;
    const link = item.type === "link";
    return confirmDialog({
      key: "machine-removal",
      title: (link ? "Unlink " : "Forget ") + item.data.name + "?",
      message: link
        ? "This ends calls in progress and removes the link."
        : "This ends the device’s connections. Pair it again to restore access.",
      confirmKey: "machine-confirm",
      confirmTitle: removalOf(item),
      confirmSymbol: null,
      cancelKey: "machine-cancel",
      disabled: !!pending || !ctx.connected,
      focusReturn: anchor,
      onCancel: () => {
        removing = null;
      },
      onConfirm: () => {
        removing = null;
        if (link) run("unlink", { name: item.data.name });
        else run("forget", { device: item.data.id });
      },
    });
  }

  function details(item) {
    const { type, data } = item;
    const device = type === "device";
    const link = type === "link";
    const remove = removalOf(item);
    const busy = !!pending || !ctx.connected;
    return [
      row({ w: "full", align: "center", gap: 8 }, [
        col({ grow: 1, minW: 0, gap: 4 }, [
          label(data.name, "card", { key: "machine-details-name", color: "text-strong" }),
          link && data.label !== data.name
            ? label(data.label, "meta", { key: "machine-label" })
            : null,
        ]),
      ]),
      ...addressRows(data.addresses),
      data.level
        ? (() => {
            const accessMeta = accessLevels[data.level];
            return row({ align: "center", gap: 6 }, [
              accessMeta
                ? icon(accessMeta.symbol, accessMeta.warning ? "status-warning" : "icon-base", 14)
                : null,
              label(levels[data.level], "control", {
                color: accessMeta?.warning ? "status-warning" : "text-weak",
              }),
            ]);
          })()
        : null,
      item.activity ? label(item.activity, "meta") : null,
      device && data.level !== "read-only" && data.status === "active"
        ? [
            accessFact(data.kind, data.level),
            label("Changing access ends current connections.", "meta", { wrap: true }),
            button({
              key: "machine-narrow",
              title: "Reduce access",
              disabled: busy,
              onPress: () => run("narrow", { device: data.id, level: panel.level }),
            }),
          ]
        : [],
      remove
        ? dialogActions([
            button({
              key: "machine-remove",
              title: remove,
              danger: true,
              disabled: busy,
              onPress: () => {
                const anchor = panel.anchor;
                dismiss();
                removing = { item, anchor };
              },
            }),
          ])
        : null,
    ].flat();
  }

  function popover(height) {
    if (!panel) return null;
    const { anchor, item } = panel;
    const request = item?.type === "request";
    const title = !item
      ? "Pair"
      : request
        ? "Pairing request"
        : item.type === "device"
          ? "Device details"
          : item.type === "link"
            ? "Machine link"
            : "This computer";
    return anchored(
      {
        anchor,
        side: tab === "machines-map" && item ? "right" : "bottom",
        align: "end",
        gap: 6,
        focusReturn: anchor,
        onDismiss: dismiss,
      },
      [
        col(
          {
            key: "machine-popover",
            role: "dialog",
            label: title,
            w: 300,
            maxH: height - 96,
            radius: radius.panel,
            fill: "surface-floating",
            shadow: "overlay",
          },
          [
            col(
              {
                w: "full",
                maxH: height - 96,
                pad: 14,
                gap: 10,
                scrollY: true,
                radius: radius.panel,
              },
              [
                request
                  ? null
                  : row({ key: "machine-title", w: "full", align: "center" }, [
                      label(title, "card", { grow: 1 }),
                      iconButton({
                        key: "machine-close",
                        symbol: "close",
                        title: "Close",
                        onPress: dismiss,
                        size: 22,
                      }),
                    ]),
                col(
                  {
                    key: panel.pairing ? "pairing" : anchor,
                    gap: 10,
                    w: "full",
                    shrink: false,
                  },
                  !item ? pairContent() : request ? requestContent(item.data) : details(item),
                ),
              ],
            ),
          ],
        ),
      ],
    );
  }

  function requestRow(data, index) {
    const key = "machine-request-" + index;
    return row({ ...card, key, w: "full", align: "center", pl: 14, pr: 10, py: 10, gap: 10 }, [
      tile("machines"),
      col({ grow: 1, minW: 0, gap: 2 }, [
        label(data.name + " wants to connect", "card", {
          key: key + "-name",
          color: "text-strong",
          truncate: true,
        }),
        label(
          [
            routeName(data.route),
            data.expiresAt
              ? "expires in " + Math.max(1, Math.ceil((data.expiresAt - Date.now()) / 60000)) + "m"
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
          "meta",
          { truncate: true },
        ),
      ]),
      data.phrase
        ? button({
            key: key + "-decline",
            title: "Decline",
            disabled: !!pending || !ctx.connected,
            onPress: () => run("deny", { request: data.id }),
          })
        : null,
      data.phrase
        ? button({
            key: key + "-review",
            title: "Review",
            primary: true,
            onPress: () => select(key + "-review", { type: "request", data }),
          })
        : null,
    ]);
  }

  function optionsButton(item) {
    const key = item.key + "-options";
    return iconButton({
      key,
      title: "Connection options",
      symbol: "more",
      size: 22,
      pressed: options === key || panel?.anchor === key,
      onPress: () => {
        const open = options === key;
        dismiss();
        options = open ? null : key;
      },
    });
  }

  function optionsMenu(item) {
    const key = item.key + "-options";
    if (options !== key) return null;
    const remove = removalOf(item);
    return anchored(
      {
        anchor: key,
        side: "bottom",
        align: "end",
        gap: 6,
        focusReturn: key,
        onDismiss: () => {
          options = null;
        },
      },
      [
        menu({ key: "machine-menu", width: 172, label: "Connection options" }, [
          menuItem({
            key: "machine-details",
            title: "Details",
            symbol: "details",
            height: 28,
            onPress: () => select(key, item),
          }),
          remove ? menuDivider() : null,
          remove
            ? menuItem({
                key: "machine-menu-remove",
                title: remove,
                symbol: "close",
                danger: true,
                height: 28,
                disabled: !!pending || !ctx.connected,
                onPress: () => {
                  dismiss();
                  removing = { item, anchor: key };
                },
              })
            : null,
        ]),
      ],
    );
  }

  function machineCard(item, width) {
    return col({ ...card, key: item.key, w: width, pt: 12, px: 14, gap: 10 }, [
      row({ w: "full", align: "center", gap: 8 }, [
        tile(item.icon),
        identity(item),
        item.route && width >= 280
          ? row(
              {
                h: 20,
                shrink: false,
                px: 7,
                radius: radius.sm,
                fill: "surface-hover",
                shadow: "ring",
                align: "center",
              },
              [label(item.route, "meta", { size: 11, lineHeight: 14, color: "text-weak" })],
            )
          : null,
        optionsButton(item),
        optionsMenu(item),
      ]),
      col({ w: "full" }, [
        rule(),
        row({ w: "full", h: 35, gap: 10, align: "center" }, [
          label(item.activity, "meta", {
            color: item.expired ? "status-warning" : "text-strong",
            truncate: true,
          }),
          item.last ? label(item.last, "meta", { truncate: true }) : null,
        ]),
      ]),
    ]);
  }

  function deviceRow(item, width) {
    const { data } = item;
    return col({ key: item.key + "-row", w: "full", shrink: false }, [
      row({ key: item.key, h: 39, w: "full", align: "center", px: 2, gap: 10 }, [
        icon(item.icon),
        row({ w: Math.min(220, width * 0.32), minW: 0 }, [identityText(item.key, data, "control")]),
        width >= 520
          ? label(
              (data.pairedBy === "approval" ? "Approved" : "Pairing code") +
                (levels[data.level] ? " · " + levels[data.level] : ""),
              "meta",
              { grow: 1, truncate: true },
            )
          : box({ grow: 1 }),
        label(item.activity, "meta", {
          truncate: true,
          color: item.expired ? "status-warning" : "text-weaker",
        }),
        optionsButton(item),
        optionsMenu(item),
      ]),
      rule(),
    ]);
  }

  function list(machines, clients, width) {
    const pad = width < 640 ? 14 : 32;
    const available = Math.min(980, width - 2 * pad);
    const columns = Math.min(3, Math.max(1, Math.floor((available + 12) / 312)));
    const cardWidth = Math.floor((available - 12 * (columns - 1)) / columns);
    const rows = [];
    for (let i = 0; i < machines.length; i += columns)
      rows.push(
        row(
          { w: "full", gap: 12, shrink: false },
          machines.slice(i, i + columns).map((item) => machineCard(item, cardWidth)),
        ),
      );
    return col(
      {
        key: "machines-body",
        grow: 1,
        w: "full",
        minH: 0,
        align: "center",
        scrollY: true,
        px: pad,
        pt: 28,
        pb: 32,
        enter: "none",
        exit: "none",
      },
      [
        col({ w: "full", maxW: 980, shrink: false, gap: 28 }, [
          ...Array.from(requests.values()).map(requestRow),
          rows.length
            ? col({ key: "machine-rows", w: "full", gap: 12, shrink: false }, rows)
            : null,
          clients.length
            ? col({ key: "device-rows", w: "full", gap: 4, shrink: false }, [
                row({ h: 26, align: "center", px: 2, gap: 8 }, [
                  label("Devices", "control"),
                  label(String(clients.length), "meta"),
                ]),
                ...clients.map((item) => deviceRow(item, available)),
              ])
            : null,
        ]),
      ],
    );
  }

  function mapNode(item, width) {
    const key = item.key + "-node";
    return row(
      {
        ...card,
        key,
        w: width,
        h: 56,
        px: 12,
        radius: radius.panel,
        gap: 10,
        align: "center",
        role: "button",
        label: "Connection details",
        focusable: true,
        hover: "surface-2",
        onPress: () => select(key, item),
      },
      [icon(item.icon), identity(item, true)],
    );
  }

  function map(local, peers, width) {
    const stacked = width < 620;
    const wide = width >= 1080;
    const nodeWidth = stacked ? 220 : Math.min(220, Math.floor((width - 216) / 2));
    const root = [
      row(
        {
          ...card,
          w: 150,
          h: 48,
          radius: 24,
          px: 16,
          gap: 10,
          align: "center",
        },
        [icon("panel"), label("This app", "card")],
      ),
      row({ w: Math.min(294, Math.max(124, width - 420)), center: true }, [
        box({ grow: 1, h: 1, fill: "status-success" }),
        row(
          {
            w: 124,
            h: 24,
            center: true,
            radius: 12,
            border: "status-success",
            borderWidth: 1,
            fill: "bg-weak",
          },
          [label("This computer", "meta", { color: "text-strong" })],
        ),
        box({ grow: 1, h: 1, fill: "status-success" }),
      ]),
    ];
    const branch = (item, index) => {
      const color = item.expired
        ? "status-warning"
        : item.offline
          ? "text-weaker"
          : "text-interactive";
      const single = peers.length === 1;
      const key = item.key + "-edge";
      return row({ w: "full", h: 100, align: "center", shrink: false }, [
        !single
          ? box({
              pin: {
                left: 0,
                top: index === 0 ? 50 : 0,
                bottom: index === peers.length - 1 ? 50 : 0,
              },
              w: 1,
              fill: "border-strong",
            })
          : null,
        box({ w: 20, h: 1, fill: color }),
        row(
          {
            key,
            h: 22,
            px: 8,
            gap: 4,
            radius: 11,
            border: color,
            borderWidth: 1,
            fill: "bg-weak",
            center: true,
            focusable: true,
            role: "button",
            label: "Access details",
            onPress: () => select(key, item),
          },
          [
            accessLevels[item.data.level]
              ? icon(accessLevels[item.data.level].symbol, color, 11)
              : null,
            label(levels[item.data.level], "meta", { color, size: 11, lineHeight: 14 }),
          ],
        ),
        box({ grow: 1, minW: 4, h: 1, fill: color }),
        icon(item.type === "link" ? "right" : "left", color, 12),
        mapNode(item, nodeWidth),
      ]);
    };
    return col(
      {
        key: "machines-network",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        align: "center",
        py: 16,
        enter: "none",
        exit: "none",
      },
      [
        box({ grow: 1 }),
        local
          ? stacked
            ? col({ w: "full", align: "center", shrink: false }, [
                mapNode(local, nodeWidth),
                peers.length ? box({ w: 1, h: 24, fill: "border-strong" }) : null,
                ...peers.map((item) =>
                  col({ align: "center", shrink: false, gap: 6, pb: 16 }, [
                    row({ align: "center", gap: 4 }, [
                      accessLevels[item.data.level]
                        ? icon(
                            accessLevels[item.data.level].symbol,
                            item.expired ? "status-warning" : "text-interactive",
                            12,
                          )
                        : null,
                      label(levels[item.data.level], "meta", {
                        color: item.expired ? "status-warning" : "text-interactive",
                      }),
                    ]),
                    icon(item.type === "link" ? "down" : "link", "icon-base", 12),
                    mapNode(item, nodeWidth),
                  ]),
                ),
              ])
            : row({ align: "center", shrink: false }, [
                ...(wide || !peers.length ? root : []),
                mapNode(local, nodeWidth),
                peers.length ? box({ w: 24, h: 1, fill: "border-strong" }) : null,
                peers.length
                  ? col({ w: nodeWidth + 156, align: "start" }, peers.map(branch))
                  : null,
              ])
          : null,
        box({ grow: 1 }),
      ],
    );
  }

  function render(chrome) {
    const width = chrome.width - (chrome.headerInset > 20 ? 16 : 288);
    const local = machine
      ? {
          type: "local",
          key: "machine-local",
          data: machine,
          icon: "machines",
          color: "status-success",
          route: "This computer",
          subtitle:
            machine.listen?._tag === "Listening"
              ? "Listening"
              : machine.addresses?.length
                ? "Routes available"
                : "No active routes",
          activity: count(ctx.threads.size, "thread") + " · " + count(links.length, "link"),
        }
      : null;
    const remote = links.map((link, index) => {
      const expired = link.status === "expired" || !!link.ended;
      const route = link.addresses?.[0]?.route;
      return {
        key: "machine-link-" + index,
        type: "link",
        data: link,
        icon: "machines",
        expired,
        offline: link.status === "unreachable",
        color: expired
          ? "status-warning"
          : link.status === "reachable"
            ? "status-success"
            : "icon-weaker",
        route: route === "tailscale" ? "Tailscale" : route === "ssh" ? "SSH" : "Linked",
        subtitle: levels[link.level],
        activity: expired
          ? "Link expired"
          : link.status === "unreachable"
            ? "Unreachable"
            : link.status === "reachable"
              ? "Reachable"
              : "Linked machine",
        last: link.lastReachedAt ? ago(link.lastReachedAt) : null,
      };
    });
    const clients = Array.from(devices.values()).map((data, index) => {
      const expired = data.status === "expired";
      return {
        key: "machine-device-" + index,
        type: "device",
        data,
        icon: data.kind === "link" ? "machines" : "phone",
        expired,
        color: expired ? "status-warning" : data.connections ? "status-success" : "icon-weaker",
        activity: expired ? "Expired" : data.connections ? "Active now" : ago(data.lastUsedAt),
      };
    });
    const compact = width - chrome.headerInset < 460;
    return col(
      {
        key: "page-machines",
        w: "full",
        h: "full",
        grow: 1,
        minW: 0,
        minH: 0,
        clip: true,
        radius: radius.panel,
        exit: "none",
      },
      [
        windowDrag([
          row(
            {
              key: "page-machines-header",
              w: "full",
              h: 48,
              pl: chrome.headerInset,
              pr: 12,
              gap: 8,
              align: "center",
              shrink: false,
            },
            [
              icon("machines"),
              compact ? null : label("Machines", "card"),
              segments(
                [
                  { key: "machines-list", title: "List" },
                  { key: "machines-map", title: "Map" },
                ],
                tab,
                (next) => {
                  dismiss();
                  tab = next;
                },
              ),
              box({ grow: 1 }),
              iconTextButton({
                key: "machines-pair",
                title: "Pair",
                symbol: "plus",
                primary: true,
                disabled: !!pending || !ctx.connected,
                onPress: () => select("machines-pair"),
              }),
            ],
          ),
        ]),
        rule(),
        error
          ? feedback("machines-error", error.message, {
              action:
                error.retry && ctx.connected
                  ? button({
                      key: "machines-retry",
                      title: "Retry",
                      compact: true,
                      onPress: refresh,
                    })
                  : null,
              dismiss: () => {
                error = null;
              },
            })
          : null,
        tab === "machines-list"
          ? list(local ? [local, ...remote] : remote, clients, width)
          : map(local, [...remote, ...clients], width),
        popover(chrome.height),
        removal(),
      ],
    );
  }

  return { start, receive, disconnect, render };
};
