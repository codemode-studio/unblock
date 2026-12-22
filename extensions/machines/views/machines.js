const {
  accessLevels,
  image,
  privateText,
  anchored,
  box,
  button,
  card,
  chip,
  col,
  confirmDialog,
  copyText,
  dialog,
  dialogActions,
  divider,
  feedback,
  fieldError,
  icon,
  iconButton,
  iconTextButton,
  input: textInput,
  label,
  menu,
  menuDivider,
  menuItem,
  popover: sharedPopover,
  radius,
  row,
  toolbarActions,
  toolbarLayout,
  segments,
  windowDrag,
  control,
} = require("./view");
const rpc = require("./rpc");
const { ago } = require("./time");

const levels = Object.fromEntries(
  Object.entries(accessLevels).map(([level, option]) => [level, option.title]),
);
const SHARED_ADDRESSES = 4;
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
  return divider();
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

function seconds(ms) {
  const s = Math.max(0, ms) / 1000;
  return (s < 10 ? s.toFixed(1) : String(Math.round(s))) + "s";
}

function levelFact(level, key) {
  const option = accessLevels[level];
  if (!option) return null;
  const tone = option.warning ? "status-warning" : "text-weaker";
  return row({ key, align: "center", gap: 5, minW: 0 }, [
    icon(option.symbol, tone, 12),
    label(option.title, "meta", { color: tone, shrink: false }),
    label("via SSH", "meta", { truncate: true }),
  ]);
}

function stepRow(id, name, doing, entry, state, record, form) {
  const failed = state === "failed";
  const glyph =
    state === "done"
      ? icon("check", entry?.skipped ? "text-weaker" : "status-success", 14)
      : failed
        ? icon("failed", "status-danger", 14)
        : state === "doing"
          ? box({ w: 7, h: 7, radius: 3.5, fill: "text-interactive", exit: "none" })
          : box({ w: 10, h: 10, radius: 5, border: "surface-3", borderWidth: 1, exit: "none" });
  const found =
    state !== "done"
      ? null
      : id === "link"
        ? levelFact(record.level, "machines-ssh-fact-" + id)
        : entry?.fact
          ? label(entry.fact, "meta", { key: "machines-ssh-fact-" + id, truncate: true })
          : null;
  const ended = entry?.endedAt;
  return col({ key: "machines-ssh-step-" + id, w: "full", py: 7, gap: 3, shrink: false }, [
    row({ w: "full", align: "center", gap: 10 }, [
      box(
        {
          key: "machines-ssh-glyph-" + id + "-" + state,
          w: 16,
          h: 16,
          center: true,
          shrink: false,
        },
        [glyph],
      ),
      label(state === "doing" ? doing : name, "control", {
        grow: 1,
        minW: 0,
        truncate: true,
        color: failed
          ? "status-danger"
          : state === "doing"
            ? "text-interactive"
            : state === "todo"
              ? "text-weaker"
              : "text-strong",
      }),
      entry && (state === "done" || failed)
        ? label(
            entry?.skipped ? "0s" : seconds((ended ?? entry.startedAt) - entry.startedAt),
            "meta",
            {
              shrink: false,
            },
          )
        : null,
    ]),
    found ? row({ w: "full", pl: 26, minW: 0 }, [found]) : null,
    failed
      ? row({ w: "full", pl: 26, pt: 3 }, [
          label(record.problem?.message ?? form.error ?? "", "control", {
            key: "machines-ssh-error",
            wrap: true,
            grow: 1,
            minW: 0,
          }),
        ])
      : null,
  ]);
}

module.exports = function createPage({ invoke, subscribe, ctx, openSettings }) {
  let machine = null;
  let links = [];
  const devices = new Map();
  const requests = new Map();
  let statusKey = null;
  let linksKey = null;
  let accessKey = null;
  let routesKey = null;
  let hostsKey = null;
  const hosts = new Map();
  let pending = null;
  let shared = null;
  let error = null;
  let tab = "machines-list";
  let panel = null;
  let options = null;
  let removing = null;
  let renewal;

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

  function start(target) {
    tab = "machines-list";
    refresh();
    if (target?.link) {
      select("machines-add");
      panel.name = target.link;
    }
  }

  function disconnect() {
    dismiss();
    statusKey = linksKey = accessKey = routesKey = hostsKey = pending = null;
    hosts.clear();
    machine = null;
    shared = null;
    links = [];
    requests.clear();
    devices.clear();
    error = null;
  }

  function run(action, input) {
    if (pending || !ctx.connected) return;
    error = null;
    if (panel) panel.error = null;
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
        if (event.invitationId && shared?.invitationId === event.invitationId) {
          shared = null;
          if (panel?.pairing?.invitationId === event.invitationId) dismiss();
        }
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
    const handled = apply(frame);
    if (handled) shareLink();
    return handled;
  }

  function apply(frame) {
    if (frame.id === routesKey && routesKey) {
      if (!frame.chunk) routesKey = null;
      else if (machine) {
        const routes = frame.result.at(-1)?.item;
        if (routes) {
          machine.routes = routes;
          machine.addresses = [
            ...machine.addresses.filter((entry) => entry.route === "direct"),
            ...routes.flatMap((route) => route.status.addresses ?? []),
          ];
          if (panel?.route === "tail" || panel?.route === "dns") panel.error = null;
        }
      }
      return true;
    }
    if (frame.id === statusKey) {
      statusKey = null;
      if (frame.error) {
        if (panel?.enabling) {
          panel.enabling = false;
          panel.error = "Couldn’t read the new address. Close Share and refresh Machines.";
        } else error = { message: "Couldn’t read this machine.", retry: true };
      } else {
        machine = frame.result;
        if (panel?.enabling) {
          panel.enabling = false;
          if (!routeOptions().find((entry) => entry.id === panel.route)?.address)
            panel.error =
              machine.listen?._tag === "Failed"
                ? machine.listen.message
                : "No address available on this network.";
        }
      }
      return true;
    }
    if (frame.id === linksKey) {
      linksKey = null;
      if (frame.error) error = { message: "Couldn’t list linked machines.", retry: true };
      else {
        links = frame.result.links;
        if (panel?.item?.type === "link") dismiss();
      }
      return true;
    }
    if (frame.id === hostsKey) {
      if (!frame.chunk) hostsKey = null;
      else
        for (const { item } of frame.result) {
          if (item._tag === "Snapshot") {
            hosts.clear();
            for (const document of item.documents) hosts.set(document.host, document);
          } else if (item._tag === "Put") hosts.set(item.document.host, item.document);
          else hosts.delete(item.key);
        }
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
    if (action === "configure") {
      if (frame.error) {
        if (panel === target) {
          panel.enabling = false;
          panel.error = "Couldn’t change network sharing.";
        }
      } else if (target.route === "tail" || target.route === "dns") {
        target.enabling = false;
      } else statusKey = invoke("machines.status", {});
      return true;
    }
    if (frame.error) {
      if (action === "placement") {
        error = { message: "Couldn’t change where Auto starts threads." };
        return true;
      }
      if (panel === target && !target?.item && target) {
        target.error =
          action === "provision"
            ? rpc.reason(frame.error, "Couldn’t set up that machine.")
            : action === "link"
              ? rpc.reason(frame.error, "Couldn’t connect. Ask for a fresh link and try again.")
              : action === "revokeInvitation"
                ? "Couldn’t revoke the link."
                : errors[action];
        return true;
      }
      error = {
        message:
          action === "provision"
            ? rpc.reason(frame.error, "Couldn’t set up that machine.")
            : errors[action],
      };
      dismiss();
    } else if (action === "pair") {
      shared = frame.result;
      if (panel === target) {
        panel.pairing = frame.result;
        panel.copied = null;
        clearTimeout(renewal);
        renewal = setTimeout(shareLink, Math.max(0, frame.result.expiresAt - Date.now()));
      }
    } else if (action === "revokeInvitation") {
      shared = null;
      if (panel === target) {
        panel.pairing = null;
        if (panel.replace) run("pair", { level: panel.level });
        else panel.stopped = true;
      }
    } else if (action === "link") {
      refresh();
    } else if (action === "provision") {
      if (panel === target) panel.done = frame.result;
      linksKey = invoke("machines.links", {});
    } else {
      if (action === "unlink") {
        linksKey = null;
        links = links.filter((l) => l.name !== input.name);
        if (frame.result.there === "unreachable" && !frame.result.retryUntil)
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
      panel?.anchor === anchor ? null : { anchor, item, level: "read-only", visible: new Set() };
    if (panel && anchor === "machines-ssh") panel.level = "full-access";
    if (panel && anchor === "machines-pair" && shared?.expiresAt > Date.now()) {
      panel.pairing = shared;
      panel.level = shared.level;
    }
    shareLink();
  }

  function shareRoute() {
    const entries = routeOptions();
    return (
      entries.find((r) => r.id === panel.route) ??
      entries.find((r) => r.address && r.id !== "host") ??
      entries.find((r) => r.address) ??
      entries[0]
    );
  }

  function shareLink() {
    if (panel?.anchor !== "machines-pair" || panel.stopped || panel.error) return;
    if (pending || !ctx.connected || !shareRoute().address) return;
    const invitation = panel.pairing;
    if (!(invitation?.expiresAt > Date.now())) return run("pair", { level: panel.level });
    if (invitation.level === panel.level) return;
    if (!invitation.invitationId) {
      panel.error = "This kernel can’t revoke links. Wait for the current link to expire.";
      return;
    }
    panel.replace = true;
    run("revokeInvitation", { invitationId: invitation.invitationId });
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

  function accessFact(current, linkable = false) {
    const all = Object.keys(accessLevels);
    const choices = all
      .slice(0, current ? all.indexOf(current) : all.length)
      .filter((level) => !linkable || level !== "auto")
      .map((key) => {
        const { title, symbol, warning } = accessLevels[key];
        return { key, title, symbol, warning };
      });
    return row({ w: "full", align: "center", gap: 10, shrink: false }, [
      label("Access", "meta"),
      segments(
        choices,
        panel.level,
        (level) => {
          if (panel.anchor === "machines-pair") {
            panel.level = level;
            panel.error = null;
            panel.stopped = false;
            shareLink();
          } else if (!pending) panel.level = level;
        },
        "machines-level",
        true,
      ),
    ]);
  }

  function routeOptions() {
    const addresses = machine?.addresses ?? [];
    const definitions = [
      ["host", "This computer", "Only on this device", "machines"],
      ["lan", "Local network", "Same Wi-Fi or Ethernet", "globe"],
      ["tail", "Tailscale IP", "Private network", "link"],
      ["dns", "Tailscale name", "MagicDNS", "code"],
    ];
    const routes = definitions.map(([id, title, hint, symbol]) => ({ id, title, hint, symbol }));
    for (const entry of addresses) {
      const host = /^wss?:\/\/(\[[^\]]+\]|[^/:]+):\d+\/ws$/.exec(entry.url)?.[1];
      if (!host) continue;
      const id =
        entry.route === "tailscale"
          ? /^[\d.]+$|^\[/.test(host)
            ? "tail"
            : "dns"
          : /^(?:127\.|localhost$|\[::1\]$)/.test(host)
            ? "host"
            : entry.route === "direct"
              ? "lan"
              : entry.route;
      let choice = routes.find((r) => r.id === id && !r.address);
      if (!choice) {
        choice = { id: id + "-" + routes.length, title: routeName(entry.route), symbol: "link" };
        routes.push(choice);
      }
      choice.address = entry;
      choice.hint = host;
    }
    return routes;
  }

  function shareDialog(chrome) {
    const adding = panel.anchor === "machines-add";
    const title = !adding
      ? "Share " + machine.name
      : panel.name
        ? "Link " + panel.name
        : "Add machine";
    const busy = !!pending || !!panel.enabling || !ctx.connected;
    const close = () => {
      if (!pending) dismiss();
    };
    const width = Math.min(688, chrome.width - 40);
    const form = panel;
    const invitation = panel.pairing;
    const valid = invitation && invitation.expiresAt > Date.now();
    const changed = valid && invitation.level !== panel.level;
    const entries = routeOptions();
    const current = shareRoute();
    const endpoint = current.address?.url;
    const tail = current.id === "tail" || current.id === "dns";
    const settingId = tail ? "tailscale.expose" : "machines.listen";
    const config = ctx.localSetting(settingId)?.value;
    const routeStatus = machine?.routes?.find((r) => r.id === "tailscale")?.status;
    const canEnable =
      config && (!config.enabled || (current.id === "lan" && config.host === "127.0.0.1"));
    const enableTitle = tail
      ? "Enable Tailscale"
      : current.id === "lan"
        ? "Enable local network"
        : "Enable sharing";
    function enable() {
      if (!canEnable || busy) return;
      const value = { ...config, enabled: true };
      if (!tail) value.host = current.id === "host" ? "127.0.0.1" : "0.0.0.0";
      form.route = current.id;
      if (tail && !routesKey) routesKey = subscribe("machines.routes", {});
      form.enabling = true;
      pending = {
        id: invoke("settings.set", { id: settingId, value, layer: "user" }),
        action: "configure",
        panel: form,
      };
    }
    const others =
      current.id === "host"
        ? []
        : entries.filter((r) => r.address && r.id !== "host" && r.id !== current.id);
    const urls = [endpoint, ...others.map((r) => r.address.url)].slice(0, SHARED_ADDRESSES);
    const link =
      valid && !changed && endpoint
        ? "unblock://pair?" +
          urls.map((url) => "url=" + encodeURIComponent(url)).join("&") +
          "#" +
          invitation.code
        : null;
    const until = valid ? new Date(invitation.expiresAt) : null;
    const waiting = endpoint && !link && !form.error && !form.stopped;
    function connect() {
      if (busy) return;
      run("link", { link: (form.text ?? "").trim() });
    }
    const copy = (id, name, text, symbol) =>
      copyText({ text }, [
        button({
          key: "machines-copy-" + id,
          title: form.copied === id ? "Copied" : name,
          compact: true,
          showTitle: true,
          symbol: form.copied === id ? "check" : symbol,
          onPress: () => {
            form.copied = id;
          },
        }),
      ]);
    const routes = col({ grow: 1, minW: 0, gap: 5 }, [
      ...entries.map(({ id, title: name, symbol, hint, address }) =>
        row(
          {
            key: "machines-route-" + id,
            role: "radio",
            label: name,
            selected: current.id === id,
            focusable: !busy,
            onPress: !busy
              ? () => {
                  form.route = id;
                  form.error = null;
                  form.copied = null;
                }
              : undefined,
            w: "full",
            h: 32,
            align: "center",
            px: 10,
            gap: 7,
            radius: radius.md,
            border: current.id === id ? "icon-base" : "border-weak",
            borderWidth: 1,
            hover: "surface-hover",
          },
          [
            icon(symbol, address ? "icon-base" : "icon-weak", 14),
            label(name, "meta", { color: address ? "text-strong" : "text-weaker", shrink: false }),
            label(hint, "meta", { grow: 1, minW: 0, truncate: true }),
            current.id === id ? icon("check", "icon-strong", 13) : null,
          ],
        ),
      ),
      box({ h: 2 }),
      link || waiting
        ? row(
            {
              w: "full",
              h: 36,
              fill: "bg-base",
              radius: radius.md,
              pl: 10,
              pr: 4,
              align: "center",
              gap: toolbarLayout.groupGap,
            },
            [
              label("unblock://pair?url=" + endpoint + "#…", "reference", {
                grow: 1,
                minW: 0,
                truncate: true,
              }),
              link
                ? toolbarActions([
                    copy("link", "Copy link", link, "copy"),
                    copy("code", "Copy code", invitation.code),
                  ])
                : null,
            ],
          )
        : row({ w: "full", align: "center", gap: toolbarLayout.groupGap }, [
            label(
              !endpoint
                ? canEnable
                  ? current.id === "lan"
                    ? "Listen on all network interfaces."
                    : "Sharing is off."
                  : tail && routeStatus?._tag === "Unavailable"
                    ? routeStatus.message
                    : tail && routeStatus?._tag === "Off" && routesKey
                      ? "Starting Tailscale…"
                      : "No address available."
                : "One use · 5 minutes",
              "meta",
              { grow: 1, minW: 0, wrap: true },
            ),
            toolbarActions([
              endpoint
                ? button({
                    key: "machines-generate",
                    title: "Create link",
                    symbol: "link",
                    showTitle: true,
                    primary: true,
                    compact: true,
                    disabled: busy,
                    onPress: () => {
                      form.error = null;
                      form.stopped = false;
                      shareLink();
                    },
                  })
                : button({
                    key: "machines-network-settings",
                    title: canEnable ? enableTitle : "Network settings",
                    disabled: busy,
                    compact: true,
                    onPress: canEnable
                      ? enable
                      : () => {
                          dismiss();
                          openSettings("machines", machine);
                        },
                  }),
            ]),
          ]),
    ]);
    const size = width >= 600 ? 188 : 145;
    const qr = box(
      {
        key: "machines-qr",
        w: size,
        h: size,
        shrink: false,
        fill: "bg-base",
        radius: radius.lg,
        clip: true,
        center: true,
      },
      [
        link
          ? image({ src: "qr:" + link, size, radius: radius.lg }, [icon("link")])
          : waiting
            ? null
            : icon("lock", "icon-weak", 22),
      ],
    );
    return dialog(
      {
        modalKey: "machines-share",
        key: "machine-popover",
        title,
        width: adding ? Math.min(width, 460) : width,
        maxH: chrome.height - 40,
        focusReturn: form.anchor,
        closeKey: "machine-close",
        onDismiss: close,
        trailingHeader: [
          valid
            ? label(
                "Expires at " +
                  until.getHours() +
                  ":" +
                  String(until.getMinutes()).padStart(2, "0"),
                "meta",
                { shrink: false },
              )
            : null,
          valid && invitation.invitationId
            ? button({
                key: "machines-revoke",
                title: "Revoke",
                compact: true,
                danger: true,
                disabled: busy,
                onPress: () => {
                  form.replace = false;
                  run("revokeInvitation", { invitationId: invitation.invitationId });
                },
              })
            : null,
        ],
        scrollY: true,
        footer: adding
          ? [
              button({
                key: "machines-connect",
                title: "Connect",
                primary: true,
                compact: true,
                disabled: busy || !form.text,
                onPress: connect,
              }),
            ]
          : undefined,
      },
      adding
        ? [
            textInput({
              id: "machine-invite",
              name: "Pairing link",
              placeholder: "Paste a pairing link",
              transient: true,
              value: form.text ?? "",
              autoFocus: true,
              keepText: true,
              error: form.error,
              onChange: ({ text }) => {
                form.text = text;
                form.error = null;
              },
              onSubmit: connect,
              onEscape: close,
            }),
          ]
        : [
            accessFact(undefined, true),
            width < 510
              ? col({ w: "full", gap: 10, align: "center" }, [routes, qr])
              : row({ w: "full", gap: 16, align: "center", shrink: false }, [routes, qr]),
            fieldError("machines-share-error", form.error),
          ],
    );
  }

  const SETUP_STEPS = [
    ["check", "Check", "Checking"],
    ["send", "Send Unblock", "Sending Unblock"],
    ["start", "Start", "Starting Unblock"],
    ["link", "Link", "Linking"],
  ];
  const DONE_WORD = { fresh: "is linked", update: "is updated", current: "is current" };

  function sshDialog(chrome) {
    const form = panel;
    const host = (form.text ?? "").trim();
    const running = !!pending && pending.panel === form;
    const busy = running || !ctx.connected;
    const latest = form.host ? hosts.get(form.host) : undefined;
    const record = latest && latest.updatedAt >= (form.startedAt ?? 0) ? latest : undefined;
    function setUp() {
      if (busy || !host || pending) return;
      form.host = host;
      form.done = null;
      form.error = null;
      form.startedAt = Date.now();
      if (!hostsKey) hostsKey = subscribe("ssh.hosts", {});
      pending = {
        id: invoke("ssh.provision", { host, level: form.level }),
        action: "provision",
        panel: form,
      };
    }
    const started = running || form.done || form.error;
    const ran = record?.run ?? [];
    const failedStep =
      !running && !form.done ? (record?.problem?.step ?? (form.error ? "check" : null)) : null;
    const change = record?.change;
    const title = form.done
      ? form.host + " " + (DONE_WORD[change] ?? "is linked")
      : running
        ? (change === "update" ? "Updating " : "Setting up ") + form.host
        : form.error
          ? (change === "update" ? "Update " : "Set up ") + form.host
          : "Set up over SSH";
    const final = record?.problem?.reason === "platform";
    const steps = started
      ? col(
          { key: "machines-ssh-steps", w: "full", shrink: false },
          SETUP_STEPS.map(([id, name, doing]) => {
            const entry = ran.find((each) => each.step === id);
            const state =
              failedStep === id
                ? "failed"
                : entry?.endedAt !== undefined
                  ? "done"
                  : entry
                    ? running
                      ? "doing"
                      : "todo"
                    : running && !record && id === "check"
                      ? "doing"
                      : "todo";
            return stepRow(id, name, doing, entry, state, record ?? { level: form.level }, form);
          }),
        )
      : null;
    return dialog(
      {
        modalKey: "machines-ssh",
        key: "machine-popover",
        title,
        leadingHeader: form.done ? icon("passed", "status-success", 14) : undefined,
        width: Math.min(460, chrome.width - 40),
        maxH: chrome.height - 40,
        focusReturn: form.anchor,
        closeKey: "machine-close",
        onDismiss: dismiss,
        scrollY: true,
        footer: [
          form.done
            ? button({
                key: "machines-ssh-done",
                title: "Done",
                primary: true,
                compact: true,
                onPress: dismiss,
              })
            : running
              ? button({
                  key: "machines-ssh-close",
                  title: "Close",
                  compact: true,
                  onPress: dismiss,
                })
              : final
                ? button({
                    key: "machines-ssh-close",
                    title: "Close",
                    compact: true,
                    onPress: dismiss,
                  })
                : button({
                    key: "machines-ssh-start",
                    title: form.error ? "Try again" : "Set up",
                    primary: true,
                    compact: true,
                    disabled: busy || !host,
                    onPress: setUp,
                  }),
        ],
      },
      [
        started
          ? running
            ? row({ w: "full", pb: 4 }, [levelFact(form.level, "machines-ssh-level")])
            : null
          : textInput({
              id: "machines-ssh-host",
              name: "SSH host",
              placeholder: "A host from your SSH config, or user@address",
              transient: true,
              value: form.text ?? "",
              autoFocus: true,
              keepText: true,
              onChange: ({ text }) => {
                form.text = text;
                form.error = null;
              },
              onSubmit: setUp,
              onEscape: dismiss,
            }),
        started ? null : accessFact(undefined, true),
        steps,
        !started ? fieldError("machines-ssh-error", form.error) : null,
      ],
    );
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
        accessFact(),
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
            accessFact(data.level, data.kind === "link"),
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

  function popover(chrome) {
    const height = chrome.height;
    if (!panel) return null;
    const { anchor, item } = panel;
    if (!item) return anchor === "machines-ssh" ? sshDialog(chrome) : shareDialog(chrome);
    const request = item.type === "request";
    const title = request
      ? "Pairing request"
      : item.type === "device"
        ? "Device details"
        : item.type === "link"
          ? "Machine link"
          : "This computer";
    return sharedPopover(
      {
        key: "machine-popover",
        anchor,
        side: tab === "machines-map" && item ? "right" : "bottom",
        align: "end",
        width: 372,
        maxH: height - 96,
        scrollY: true,
        label: title,
        focusReturn: anchor,
        onDismiss: dismiss,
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
              }),
            ]),
        col(
          {
            key: panel.pairing ? "pairing" : anchor,
            gap: 10,
            w: "full",
            shrink: false,
          },
          request ? requestContent(item.data) : details(item),
        ),
      ],
    );
  }

  function requestRow(data, index) {
    const key = "machine-request-" + index;
    return card({ key }, [
      row({ w: "full", align: "center", pl: 14, pr: 10, py: 10, gap: 10 }, [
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
                ? "expires in " +
                  Math.max(1, Math.ceil((data.expiresAt - Date.now()) / 60000)) +
                  "m"
                : null,
            ]
              .filter(Boolean)
              .join(" · "),
            "meta",
            { truncate: true },
          ),
        ]),
        data.phrase
          ? toolbarActions([
              button({
                key: key + "-decline",
                title: "Decline",
                disabled: !!pending || !ctx.connected,
                onPress: () => run("deny", { request: data.id }),
              }),
              button({
                key: key + "-review",
                title: "Review",
                primary: true,
                onPress: () => select(key + "-review", { type: "request", data }),
              }),
            ])
          : null,
      ]),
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

  const WEIGHTS = [
    ["prefer", "Prefer"],
    ["normal", "Normal"],
    ["chosen", "Only when chosen"],
  ];

  /** Whether Auto may start new threads on the machine linked as `name`. */
  function placementItems(name) {
    const setting = ctx.localSetting("threads.placement");
    const weights = setting?.value;
    if (!weights) return [];
    const current = weights[name] ?? "chosen";
    return [
      menuDivider(),
      row({ key: "machine-menu-auto", px: 8, h: 24, align: "center" }, [
        label("Auto placement", "meta"),
      ]),
      ...WEIGHTS.map(([weight, title]) =>
        menuItem({
          key: "machine-menu-weight-" + weight,
          title,
          marked: current === weight,
          height: 28,
          disabled: !!pending || !ctx.connected,
          onPress: () => {
            options = null;
            if (pending || current === weight) return;
            pending = {
              id: invoke("settings.set", {
                id: "threads.placement",
                value: { ...weights, [name]: weight },
                layer: setting.layer === "space" ? "space" : "user",
              }),
              action: "placement",
            };
          },
        }),
      ),
    ];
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
          ...(item.type === "link" ? placementItems(item.data.name) : []),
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
    return card({ key: item.key, w: width }, [
      col({ w: "full", pt: 12, px: 14, gap: 10 }, [
        row({ w: "full", align: "center", gap: 8 }, [
          tile(item.icon),
          identity(item),
          item.route && width >= 280 ? chip({ text: item.route, tone: "subtle" }) : null,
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
    return card(
      {
        key,
        w: width,
        label: "Connection details",
        onPress: () => select(key, item),
      },
      [
        row({ w: "full", h: 56, px: 12, gap: 10, align: "center" }, [
          icon(item.icon),
          identity(item, true),
        ]),
      ],
    );
  }

  function map(local, peers, width) {
    const stacked = width < 620;
    const wide = width >= 1080;
    const nodeWidth = stacked ? 220 : Math.min(220, Math.floor((width - 216) / 2));
    const root = [
      row(
        {
          w: 150,
          h: 48,
          radius: 24,
          fill: "surface-1",
          shadow: "raised",
          shrink: false,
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
              links.length
                ? iconButton({
                    key: "machines-refresh",
                    title: "Check linked machines",
                    symbol: "reload",
                    size: control.h,
                    disabled: !!linksKey || !!pending || !ctx.connected,
                    onPress: () => {
                      dismiss();
                      error = null;
                      linksKey = invoke("machines.links", { refresh: true });
                    },
                  })
                : null,
              button({
                key: "machines-ssh",
                title: "Set up over SSH",
                symbol: "terminal",
                showTitle: !compact,
                disabled: !!pending || !ctx.connected,
                onPress: () => select("machines-ssh"),
              }),
              iconTextButton({
                key: "machines-pair",
                title: "Share",
                symbol: "link",
                primary: true,
                disabled: !!pending || !ctx.connected || !machine,
                onPress: () => select("machines-pair"),
              }),
              button({
                key: "machines-add",
                title: "Add machine",
                symbol: "plus",
                showTitle: !compact,
                disabled: !!pending || !ctx.connected,
                onPress: () => select("machines-add"),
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
        popover(chrome),
        removal(),
      ],
    );
  }

  return { start, refresh, receive, disconnect, render };
};
