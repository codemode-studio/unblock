const {
  accessLevels,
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
  panZoom,
  canvasAction,
  connector,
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
  openUrl,
  pageHeader,
  popover: sharedPopover,
  popoverFacts,
  radius,
  row,
  syncStatus,
  settingsControls,
  toolbarActions,
  toolbarLayout,
  segments,
  windowDrag,
  tooltip,
} = require("./view");
const rpc = require("./rpc");
const { ago } = require("./time");
const createSync = require("./sync");

const levels = Object.fromEntries(
  Object.entries(accessLevels).map(([level, option]) => [level, option.title]),
);
const SHARED_ADDRESSES = 4;
const DIALED_ADDRESSES = 8;
const INVITATION_CHARS = 1_000;
const LOCAL_NETWORK = "machines.local-network";
const CODE_CHARS = 6;
const CARD_WIDTH = 300;
const CARD_GAP = 12;
const SEARCH_AGAIN = 4_000;
const errors = {
  pair: "Couldn’t generate a pairing code.",
  approve: "Couldn’t approve the request.",
  deny: "Couldn’t decline the request.",
  narrow: "Couldn’t change access.",
  forget: "Couldn’t forget the device.",
  unlink: "Couldn’t remove the link.",
};

function pairingLink(urls, code) {
  return (
    "unblock://pair?" + urls.map((url) => "url=" + encodeURIComponent(url)).join("&") + "#" + code
  );
}

/** The addresses a pairing link dials, or undefined unless the kernel would dial every one of them. */
function invitationHosts(text) {
  const [, query, code] = /^unblock:\/\/pair\?([^#\s]+)#([a-z0-9-]+)$/.exec(text) ?? [];
  if (!code || text.length > INVITATION_CHARS) return;
  const hosts = [];
  for (const part of query.split("&")) {
    let url;
    try {
      url = part.startsWith("url=") && decodeURIComponent(part.slice(4));
    } catch {
      return;
    }
    const host = /^wss?:\/\/((?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):[0-9]{1,5})\/ws$/.exec(url)?.[1];
    if (!host) return;
    hosts.push(host);
  }
  return hosts.length <= DIALED_ADDRESSES ? hosts : undefined;
}

/** What was typed or pasted as a short code reads: no lookalikes, and a space in the middle. */
function shortCodeText(text) {
  const code = text
    .toUpperCase()
    .replace(/[^2-9A-HJKMNP-Z]/g, "")
    .slice(0, CODE_CHARS);
  return code.length > 3 ? code.slice(0, 3) + " " + code.slice(3) : code;
}

function setCode(form, text) {
  form.code = shortCodeText(text);
  form.codeVersion = (form.codeVersion ?? 0) + 1;
}

const keyOf = ({ route, dnsName, addresses }) => route + " " + (dnsName ?? addresses[0]);

function hostOf(url) {
  return /^wss?:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(url ?? "")?.[1] ?? "";
}

function routeName(route) {
  if (route === "tailscale") return "Tailscale";
  if (route === "ssh") return "SSH";
  return route ? route[0].toUpperCase() + route.slice(1) : null;
}

const isIp = (host) => /^[\d.]+$|^\[/.test(host);

function isTailscale({ route, url }) {
  const host = hostOf(url).toLowerCase();
  return (
    route === "tailscale" ||
    (route === "given" &&
      (host.endsWith(".ts.net") ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host) ||
        host.startsWith("[fd7a:115c:a1e0:")))
  );
}

/** How a machine is reached, in a word. */
function pairingMethod(address) {
  if (!address || (address.route === "given" && !isTailscale(address))) return "Linked";
  if (isTailscale(address)) return "Tailscale";
  return address.route === "direct" ? "Local network" : routeName(address.route);
}

const tailscaleTitle = (url) => (/^wss:/i.test(url) ? "Tailscale HTTPS" : "Tailscale HTTP");

function addressTitle(address) {
  const host = hostOf(address.url);
  if (isTailscale(address)) return isIp(host) ? "Tailscale IP" : tailscaleTitle(address.url);
  if (/^(?:127\.|localhost$|\[::1\]$)/.test(host)) return "This computer";
  if (address.route === "direct") return "Local network";
  return address.route === "given" ? "Pairing link" : routeName(address.route);
}

/** The address as a person knows it: the socket it opens is plain HTTP or HTTPS underneath. */
const shownAddress = (url) => url.replace(/^ws/i, "http").replace(/\/ws$/, "");

const line = (left, top, w, tint, arrow, dashed = false) =>
  connector({ pin: { left, top }, w, h: 1, tint, arrow, dashed });

function count(n, noun, many = noun + "s") {
  return n + " " + (n === 1 ? noun : many);
}

function tile(symbol, size = 26) {
  return row(
    {
      w: size,
      h: size,
      center: true,
      shrink: false,
      radius: radius.md,
      fill: "bg-weak",
      shadow: "track",
    },
    [icon(symbol, "icon-strong", size === 26 ? 14 : 20)],
  );
}

function rule() {
  return divider();
}

function fact(name, value) {
  return row({ w: "full", gap: 12, align: "center" }, [
    row({ w: 76, shrink: false }, [label(name, "meta")]),
    ...value,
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
  return (addresses ?? []).map((address, index) =>
    col({ w: "full", gap: 2, shrink: false }, [
      label(addressTitle(address), "meta"),
      label(shownAddress(address.url), "reference", {
        key: "machine-address-" + index,
        color: "text-strong",
        wrap: true,
        w: "full",
      }),
    ]),
  );
}

function identity(item, text) {
  return col({ grow: 1, minW: 0, gap: 2 }, [
    row({ w: "full", h: 18, shrink: false, align: "center" }, [
      identityText(item.key, item.data),
      tooltip({ text: item.status ?? item.subtitle }, [
        row({ key: item.key + "-status", w: 18, h: 18, shrink: false, center: true }, [
          box({ w: 6, h: 6, radius: 3, fill: item.color }),
        ]),
      ]),
    ]),
    item.notice
      ? tooltip({ text: item.notice.failed ? item.notice.text : "" }, [
          label(item.notice.text, "meta", {
            key: item.key + "-notice",
            truncate: true,
            color: item.notice.failed ? "status-danger" : "text-weaker",
          }),
        ])
      : item.expired || text
        ? label(item.expired ? item.activity : text, "meta", {
            truncate: true,
            color: item.expired ? "status-warning" : "text-weaker",
          })
        : null,
  ]);
}

function removalOf({ type, data }) {
  return type === "link" && data.machine
    ? "Unlink machine"
    : type === "device"
      ? "Forget device"
      : null;
}

/** How far taking Unblock off a machine set up over SSH is, or why it stopped. */
function uninstallNotice(host) {
  if (host?.step === "remove") return { text: "Removing Unblock" };
  return host?.problem?.step === "remove" ? { text: host.problem.message, failed: true } : null;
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
          label(record?.problem?.message ?? form.error ?? "", "control", {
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
  let checkKey = null;
  let checkedAt = null;
  let linkedKey = null;
  let linksStale = false;
  let checksLinks = false;
  let ownCheck = null;
  let accessKey = null;
  let routesKey = null;
  let hostsKey = null;
  const hosts = new Map();
  const uninstalls = new Map();
  const cancelledSignIns = new Map();
  let pending = null;
  let error = null;
  let tab = "list";
  let panel = null;
  let options = null;
  let removing = null;
  let uninstalling = null;
  let renewal;
  let shortCode = null;
  let codeKey = null;
  let nearby = null;
  let nearbyKey = null;
  let blocked;
  let searching;
  const read = { links: false, devices: false };
  const sync = createSync({
    invoke,
    ctx,
    tile,
    dismiss,
    thisComputer: () => ownName() ?? "",
    fail: (message) => {
      error = { message };
    },
  });

  /** What Settings calls this computer, once its settings are read. */
  function ownName() {
    return machine && (ctx.localSetting?.("machines.name")?.value ?? machine.name);
  }

  const iconOf = ctx.machineIcons.of;

  function detectLinked() {
    for (const link of links) if (link.status === "reachable") ctx.machineIcons.detect(link);
  }

  /** A closed Share stops being found and ends its code and its link. */
  function leavePanel() {
    clearTimeout(renewal);
    clearTimeout(searching);
    cancelSignIn(panel);
    if (panel?.anchor === "machines-pair" && panel.pairing) endInvitation(panel.pairing);
  }

  function codeStatus(invitation) {
    return shortCode && shortCode.invitationId === invitation?.invitationId
      ? shortCode.status
      : "open";
  }

  function endInvitation({ invitationId }) {
    if (invitationId && ctx.connected) invoke("machines.revokeInvitation", { invitationId });
  }

  function dismiss() {
    leavePanel();
    panel = null;
    options = null;
    removing = uninstalling = null;
  }

  function refresh() {
    dismiss();
    error = null;
    if (!ctx.connected) return;
    statusKey = invoke("machines.status", {});
    linksKey = invoke("machines.links", {});
    checksLinks = true;
    if (!accessKey) accessKey = subscribe("machines.access", {});
    if (!linkedKey) linkedKey = subscribe("machines.linked", {});
    if (!hostsKey) hostsKey = subscribe("ssh.hosts", {});
  }

  let arrived = null;
  let arrivals = 0;

  function start(target) {
    tab = "list";
    refresh();
    sync.close();
    if (target?.link) {
      select("machines-add");
      panel.wanted = target.link;
    }
    if (target?.setup && panel?.anchor !== "machines-add") select("machines-add");
    arrived = target?.invitation ?? null;
  }

  /** Fills in a link that arrived, once what was already under way here has its answer. */
  function takeInvitation() {
    if (!arrived || pending) return;
    dismiss();
    select("machines-add");
    panel.method = "link";
    panel.invitation = arrived;
    panel.linkFromOutside = true;
    panel.version = ++arrivals;
    arrived = null;
  }

  function disconnect() {
    dismiss();
    cancelledSignIns.clear();
    sync.disconnect();
    read.links = read.devices = false;
    arrived = null;
    statusKey = linksKey = linkedKey = accessKey = routesKey = hostsKey = pending = null;
    linksStale = checksLinks = false;
    checkedAt = null;
    codeKey = nearbyKey = shortCode = nearby = null;
    clearTimeout(searching);
    hosts.clear();
    uninstalls.clear();
    machine = null;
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
        read.devices = true;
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
        if (event.invitationId && panel?.pairing?.invitationId === event.invitationId) {
          panel.pairing = null;
          dismiss();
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
    if (sync.receive(frame)) return true;
    if (panel?.providersKey && frame.id === panel.providersKey) {
      panel.providersKey = null;
      panel.providers = frame.result?.providers ?? [];
      return true;
    }
    if (cancelledSignIns.has(frame.id)) {
      const provider = cancelledSignIns.get(frame.id);
      cancelledSignIns.delete(frame.id);
      if (frame.result?.flow)
        invoke("ssh.account", { provider, action: "cancel", flow: frame.result.flow });
      return true;
    }
    if (panel?.signIn && frame.id === panel.signIn.key) {
      const waiting = !!panel.signIn.flow;
      panel.signIn = null;
      if (frame.error) panel.error = rpc.reason(frame.error, "Couldn’t sign in. Try again.");
      else if (waiting) {
        panel.account = { ...panel.account, signedIn: true };
        refreshResources(panel);
      } else {
        const { flow, url } = frame.result;
        panel.signIn = {
          key: invoke("ssh.account", { provider: panel.provider.id, action: "wait", flow }),
          flow,
          url,
          autoOpen: true,
        };
      }
      return true;
    }
    if (panel?.resourcesKey && frame.id === panel.resourcesKey) {
      panel.resourcesKey = null;
      if (frame.error)
        panel.error = rpc.reason(frame.error, "Couldn’t list machines. Refresh to try again.");
      else {
        panel.account = frame.result.account;
        panel.error ??= frame.result.error;
        panel.resources = frame.result.resources;
      }
      return true;
    }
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
        ctx.machineIcons.setHere(machine);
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
      const isOwnCheck = frame.id === ownCheck;
      ownCheck = null;
      if (frame.error && !isOwnCheck)
        error = { message: "Couldn’t list linked machines.", retry: true };
      if (!frame.error) {
        const known = new Map(
          links.flatMap(({ machine: id, status }) => (status === "expired" ? [] : [[id, status]])),
        );
        links = frame.result.links.map((link) =>
          Object.assign({ status: known.get(link.machine) }, link),
        );
        read.links = true;
        if (frame.id === checkKey) checkedAt = Date.now();
        detectLinked();
        const { item } = panel ?? {};
        if (item?.type === "link" && !links.some((link) => link.machine === item.machine))
          dismiss();
      }
      if (linksStale) linksKey = invoke("machines.links", {});
      else if (checksLinks && links.length)
        linksKey = checkKey = ownCheck = invoke("machines.links", { refresh: true });
      if (!linksStale) checksLinks = false;
      linksStale = false;
      return true;
    }
    if (frame.id === linkedKey) {
      if (!frame.chunk) linkedKey = null;
      else if (!read.links || linksKey) linksStale = read.links;
      else linksKey = invoke("machines.links", {});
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
    if (uninstalls.has(frame.id)) {
      const host = uninstalls.get(frame.id);
      uninstalls.delete(frame.id);
      if (frame.error)
        error = {
          message: rpc.reason(frame.error, "Couldn’t remove Unblock."),
          host,
        };
      return true;
    }
    if (frame.id === codeKey) {
      if (frame.chunk) shortCode = frame.result.at(-1)?.item.code ?? null;
      else codeKey = null;
      return true;
    }
    if (frame.id === nearbyKey) {
      nearbyKey = null;
      if (panel?.anchor !== "machines-add") return true;
      if (!frame.error) {
        const chosen = nearby?.find((found) => keyOf(found) === panel.computer);
        nearby = frame.result.machines;
        blocked = frame.result.routes.find(({ id }) => id === LOCAL_NETWORK)?.status.message;
        if (chosen && !nearby.some((found) => keyOf(found) === panel.computer)) nearby.push(chosen);
      }
      offerFound();
      clearTimeout(searching);
      searching = setTimeout(search, SEARCH_AGAIN);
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
    const { action, input, panel: target, forget } = pending;
    pending = null;
    if (action === "signOut") {
      const message = frame.error ? rpc.reason(frame.error, "Couldn’t confirm sign-out.") : null;
      if (panel === target) {
        panel.resources = undefined;
        if (!frame.error) panel.account = { ...panel.account, signedIn: false };
        refreshResources(panel);
        panel.error = message;
      } else if (message) error = { message };
      linksKey = invoke("machines.links", {});
      return true;
    }
    if (action === "cloud") {
      if (frame.error) {
        const message = rpc.reason(
          frame.error,
          "Couldn’t confirm the change. Refresh to check the machine.",
        );
        if (panel === target) panel.error = message;
        else error = { message };
      } else {
        if (panel === target) {
          if (input.action === "connect") panel.done = frame.result;
          else refreshResources(panel);
        }
        if (input.action !== "resume") linksKey = invoke("machines.links", {});
      }
      return true;
    }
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
      if (removing && (action === "unlink" || action === "forget")) {
        removing.error = errors[action];
        return true;
      }
      if (action === "icon") {
        error = { message: "Couldn’t change the icon." };
        return true;
      }
      if (action === "placement") {
        error = { message: "Couldn’t change where Auto starts threads." };
        return true;
      }
      if (panel === target && !target?.item && target) {
        if (input.code) setCode(target, "");
        target.error =
          action === "provision"
            ? rpc.reason(frame.error, "Couldn’t set up that machine.")
            : action === "link"
              ? rpc.reason(
                  frame.error,
                  input.code
                    ? "Couldn’t connect. Check the code and try again."
                    : "Couldn’t connect. Ask for a fresh link and try again.",
                )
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
      const invitation = frame.result;
      if (invitation.shortCode && !codeKey) codeKey = subscribe("machines.shortCode", {});
      if (panel === target) {
        panel.pairing = invitation;
        panel.copied = null;
        renewAfter(invitation);
      } else endInvitation(invitation);
    } else if (action === "revokeInvitation") {
      if (panel === target) {
        panel.pairing = null;
        run("pair", { level: panel.level });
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
      if (forget) run("forget", { device: forget });
    }
    return true;
  }

  function select(anchor, item, relink) {
    leavePanel();
    options = null;
    panel =
      panel?.anchor === anchor
        ? null
        : {
            anchor,
            item,
            level: "read-only",
            visible: new Set(),
            ...(relink ? { name: relink, relink: true, method: "link" } : {}),
          };
    if (panel && anchor === "machines-add") {
      nearby = null;
      search();
      if (!relink && ctx.connected) panel.providersKey = invoke("ssh.providers", {});
    }
    shareLink();
  }

  function search() {
    if (panel?.anchor !== "machines-add" || nearbyKey || !ctx.connected) return;
    if (panel.startedAt || panel.method) return;
    nearbyKey = invoke("machines.nearby", {});
  }

  /** Computers a code can be typed for, those sharing one on this network first. */
  function computers() {
    const linked = new Set(
      links
        .filter((link) => link.status !== "expired" && !link.ended)
        .flatMap((link) => (link.addresses ?? []).map(({ url }) => url)),
    );
    return (nearby ?? [])
      .filter(
        (found) =>
          (found.answers === "unblock" ||
            found.route === LOCAL_NETWORK ||
            keyOf(found) === panel.computer) &&
          !found.addresses.some((url) => linked.has(url)),
      )
      .map((found) => ({
        ...found,
        key: keyOf(found),
        local: found.route === LOCAL_NETWORK,
        silent: found.answers !== "unblock",
      }))
      .toSorted((a, b) => b.local - a.local || a.silent - b.silent || a.name.localeCompare(b.name));
  }

  /** Picks a computer that was found, unless the person already started on something. */
  function offerFound() {
    const found = computers().filter(({ silent }) => !silent);
    const wanted = panel.wanted && found.find(({ name }) => name === panel.wanted);
    if (panel.chosen || panel.method) return;
    panel.computer = (wanted ?? found[0])?.key;
  }

  function replaceInvitation() {
    panel.error = null;
    run("revokeInvitation", { invitationId: panel.pairing.invitationId });
  }

  function shareRoute(entries = routeOptions()) {
    return (
      entries.find((r) => r.id === panel.route) ??
      entries.find((r) => r.address && r.id !== "host") ??
      entries.find((r) => r.address) ??
      entries[0]
    );
  }

  function renewAfter(invitation) {
    clearTimeout(renewal);
    const remaining = invitation.expiresAt - Date.now();
    if (remaining <= 0) return shareLink();
    renewal = setTimeout(
      () => {
        if (panel?.pairing === invitation) renewAfter(invitation);
      },
      Math.min(1000, remaining),
    );
  }

  function shareLink() {
    if (panel?.anchor !== "machines-pair" || panel.stopped || panel.error) return;
    if (pending || !ctx.connected || !shareRoute().address) return;
    const invitation = panel.pairing;
    if (!(invitation?.expiresAt > Date.now())) {
      if (codeStatus(invitation) !== "cancelled") return run("pair", { level: panel.level });
      panel.stopped = true;
      panel.pairing = null;
      return;
    }
    if (invitation.level === panel.level) return;
    if (!invitation.invitationId) {
      panel.error = "This kernel can’t revoke links. Wait for the current link to expire.";
      return;
    }
    replaceInvitation();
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
    return col({ key: "machines-access", w: "full", align: "start", gap: 6, shrink: false }, [
      label("Access", "meta"),
      segments(
        choices,
        panel.level,
        (level) => {
          if (!pending) panel.level = level;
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
      ["dns", "Tailscale HTTP", "MagicDNS", "code"],
    ];
    const routes = definitions.map(([id, title, hint, symbol]) => ({ id, title, hint, symbol }));
    for (const entry of addresses) {
      const host = /^wss?:\/\/(\[[^\]]+\]|[^/:]+):\d+\/ws$/.exec(entry.url)?.[1];
      if (!host) continue;
      const id =
        entry.route === "tailscale"
          ? isIp(host)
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
      if (id === "dns") choice.title = tailscaleTitle(entry.url);
    }
    return routes;
  }

  function shareOptions(form, route, entries, busy, base) {
    const editingAccess = form.edit === "access";
    const current = entries.find((entry) => entry.id === form.selection) ?? route;
    const selected = editingAccess ? form.selection : current.id;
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
    const choices = editingAccess
      ? Object.entries(accessLevels)
          .filter(([id]) => id !== "auto")
          .map(([id, { title, symbol, warning }]) => ({ id, title, symbol, warning }))
      : entries;
    const ready = editingAccess || current.address;
    const back = () => {
      form.edit = null;
      form.selection = null;
      form.error = null;
    };
    function showInvitation() {
      if (!ready) {
        if (!canEnable) {
          dismiss();
          openSettings("machines", machine);
          return;
        }
        back();
        enable();
        return;
      }
      if (editingAccess) form.level = selected;
      else form.route = current.id;
      back();
      form.copied = null;
      if (editingAccess && form.stopped) form.stopped = false;
      shareLink();
    }
    const explanation = editingAccess
      ? selected === "full-access" && "Full access allows commands to run without approval."
      : !ready &&
        (canEnable && current.id === "lan"
          ? "Listen on all network interfaces."
          : tail && routeStatus?._tag === "Unavailable"
            ? routeStatus.message
            : tail && routesKey && routeStatus?._tag === "Off"
              ? "Starting Tailscale…"
              : canEnable
                ? "Sharing is off."
                : "No address available.");
    return dialog(
      {
        ...base,
        title: editingAccess ? "Access" : "Network",
        leadingHeader: route.address
          ? iconButton({
              key: "machines-share-back",
              title: "Back to invitation",
              symbol: "left",
              onPress: busy ? undefined : back,
            })
          : null,
        footer: button({
          key: ready ? "machines-share-apply" : "machines-network-settings",
          primary: true,
          compact: true,
          disabled: busy,
          title: ready ? "Show invitation" : canEnable ? enableTitle : "Network settings",
          onPress: showInvitation,
        }),
      },
      [
        col(
          {
            key: editingAccess ? "machines-levels" : "machines-routes",
            w: "full",
            gap: 6,
            role: "radiogroup",
            shrink: false,
          },
          choices.map(({ id, title, symbol, hint, address, warning }) => {
            const active = id === selected;
            return row(
              {
                key: (editingAccess ? "machines-level-" : "machines-route-") + id,
                role: "radio",
                label: title,
                selected: active,
                focusable: !busy,
                w: "full",
                minH: 44,
                px: 12,
                py: 9,
                align: "center",
                gap: 10,
                radius: radius.lg,
                border: active ? "border-focus" : "border-base",
                borderWidth: 1,
                fill: active ? "surface-2" : undefined,
                hover: "surface-hover",
                shrink: false,
                onPress: busy
                  ? undefined
                  : () => {
                      form.selection = id;
                      form.error = null;
                    },
              },
              [
                icon(symbol, warning ? "status-warning" : "icon-base", 16),
                col({ grow: 1, minW: 0, gap: 2 }, [
                  label(title, "control", { wrap: true }),
                  hint
                    ? label(hint, "meta", {
                        wrap: true,
                        color: address ? "text-weak" : "text-weaker",
                      })
                    : null,
                ]),
                active ? icon("check", "text-interactive", 16) : null,
              ],
            );
          }),
        ),
        explanation
          ? label(explanation, "hint", { key: "machines-share-warning", wrap: true })
          : null,
        fieldError("machines-share-error", form.error),
      ],
    );
  }

  function shareDialog(chrome) {
    const form = panel;
    const busy = !!pending || !!form.enabling || !ctx.connected;
    const width = Math.min(426, chrome.width - 40);
    const base = {
      modalKey: "machines-share",
      key: "machine-popover",
      width,
      maxH: chrome.height - 40,
      focusReturn: form.anchor,
      closeKey: "machine-close",
      onDismiss: dismiss,
      scrollY: true,
    };
    const entries = routeOptions();
    const current = shareRoute(entries);
    const endpoint = current.address?.url;
    if (form.edit || !endpoint) return shareOptions(form, current, entries, busy, base);
    const invitation = form.pairing;
    const valid =
      invitation &&
      invitation.expiresAt > Date.now() &&
      invitation.level === form.level &&
      pending?.action !== "revokeInvitation";
    const others =
      current.id === "host"
        ? []
        : entries.filter((r) => r.address && r.id !== "host" && r.id !== current.id);
    const urls = [endpoint, ...others.map((r) => r.address.url)].slice(0, SHARED_ADDRESSES);
    const link = valid ? pairingLink(urls, invitation.code) : null;
    const state = valid && shortCode?.invitationId === invitation.invitationId ? shortCode : null;
    const showCode = current.id !== "host" && !form.stopped;
    const message = !valid
      ? null
      : !invitation.shortCode
        ? "Too many wrong codes. Use the link."
        : state?.status === "cancelled"
          ? "Code cancelled after " + count(state.wrongTries, "wrong try", "wrong tries")
          : state && state.status !== "open"
            ? "This code no longer works"
            : null;
    const remaining = valid
      ? Math.max(0, Math.ceil((invitation.expiresAt - Date.now()) / 1000))
      : 0;
    const time = Math.floor(remaining / 60) + ":" + String(remaining % 60).padStart(2, "0");
    const edit = (which, choice, option) =>
      iconTextButton({
        key: "machines-share-" + which,
        title: option.title,
        symbol: option.symbol,
        trailingSymbol: "down",
        tooltip: which === "access" ? "Change access" : "Change network",
        compact: true,
        disabled: busy,
        onPress: () => {
          form.edit = which;
          form.selection = choice;
          form.error = null;
        },
      });
    const again = button({
      key: form.stopped ? "machines-generate" : "machines-code-new",
      title: showCode || form.stopped ? "New code" : "New link",
      symbol: "reload",
      compact: true,
      quiet: true,
      disabled: busy,
      onPress: () => {
        if (valid) replaceInvitation();
        else {
          form.stopped = false;
          form.error = null;
          shareLink();
        }
      },
    });
    return dialog({ ...base, title: "Share " + ownName() }, [
      showCode
        ? col({ key: "machines-code", w: "full", minH: 48, center: true, gap: 8, shrink: false }, [
            message
              ? label(message, "control", {
                  key: "machines-code-ended",
                  color: "status-warning",
                  wrap: true,
                })
              : label(valid ? shortCodeText(invitation.shortCode) : "", "shortCode", {
                  key: valid ? "machines-code-text" : "machines-code-wait",
                  lineHeight: 48,
                }),
            state?.status === "open" && state.wrongTries
              ? label(
                  count(state.wrongTries, "wrong try", "wrong tries") +
                    " · " +
                    (state.maxTries - state.wrongTries) +
                    " left",
                  "meta",
                  { key: "machines-code-tries", color: "status-warning" },
                )
              : null,
          ])
        : null,
      !form.stopped
        ? row({ key: "machines-share-time", w: "full", center: true, gap: 5, shrink: false }, [
            icon("clock", "icon-weak", 14),
            label(valid ? "One use · " + time : "One use · 5 minutes", "meta"),
          ])
        : null,
      !form.stopped
        ? row(
            {
              key: "machines-share-link",
              w: "full",
              h: 36,
              fill: "bg-base",
              radius: radius.md,
              pl: 10,
              pr: 4,
              align: "center",
              gap: 8,
              shrink: false,
            },
            [
              icon("link", "icon-weak", 14),
              label("unblock://pair?url=" + endpoint + "#…", "reference", {
                grow: 1,
                minW: 0,
                truncate: true,
              }),
              row({ key: "machines-link-actions", align: "center", gap: 4, shrink: false }, [
                (valid && invitation.invitationId) || form.error ? again : null,
                link
                  ? copyText({ text: link }, [
                      button({
                        key: "machines-copy-link",
                        title: form.copied ? "Copied" : "Copy link",
                        symbol: form.copied ? "check" : "copy",
                        compact: true,
                        primary: true,
                        onPress: () => {
                          form.copied = true;
                        },
                      }),
                    ])
                  : null,
              ]),
            ],
          )
        : row({ key: "machines-code-cancelled", w: "full", center: true, gap: 6, shrink: false }, [
            label("Code cancelled", "meta", { color: "status-warning" }),
            again,
          ]),
      (width < 388 ? col : row)(
        {
          key: "machines-share-options",
          w: "full",
          center: true,
          gap: toolbarLayout.gap,
          shrink: false,
        },
        [
          edit("access", form.level, accessLevels[form.level]),
          edit("network", current.id, current),
        ],
      ),
      !form.stopped
        ? row({ key: "machines-share-footer", w: "full", center: true, shrink: false }, [
            label("Closing ends this invitation.", "meta", { minW: 0, wrap: true }),
          ])
        : null,
      fieldError("machines-share-error", form.error),
    ]);
  }

  const SETUP_STEPS = [
    ["check", "Check", "Checking"],
    ["send", "Send Unblock", "Sending Unblock"],
    ["start", "Start", "Starting Unblock"],
    ["link", "Link", "Linking"],
  ];
  const DONE_WORD = { fresh: "is linked", update: "is updated", current: "is current" };

  function refreshResources(form) {
    form.error = null;
    form.resourcesKey = invoke("ssh.resources", { provider: form.provider.id });
  }

  function cancelSignIn(form) {
    if (!form?.signIn) return;
    const { key, flow } = form.signIn;
    form.signIn = null;
    if (!ctx.connected) return;
    const provider = form.provider.id;
    if (flow) invoke("ssh.account", { provider, action: "cancel", flow });
    else cancelledSignIns.set(key, provider);
  }

  function setupDialog(chrome) {
    const form = panel;
    const ssh = form.method === "ssh";
    const provider = form.provider;
    const account = form.account;
    const running = pending?.panel === form;
    const busy = !!pending || !ctx.connected;
    const width = Math.min(form.startedAt ? 560 : 426, chrome.width - 40);
    const address = (form.host ?? "").trim();
    const username = (form.user ?? "").trim();
    const port = (form.port ?? "").trim();
    const host =
      form.connecting?.host ??
      (username ? username + "@" : "") + address + (port ? ":" + port : "");
    const link = (form.invitation ?? "").trim();
    const found = form.name ? [] : computers();
    const computer = form.method ? undefined : found.find(({ key }) => key === form.computer);
    const typedCode = () => (form.code ?? "").replace(" ", "");
    const ready = ssh ? address : link;
    function close() {
      if (!running || ssh || provider) dismiss();
    }
    function sendCode() {
      const code = typedCode();
      if (busy || code.length < CODE_CHARS) return;
      const route = computer.local ? "direct" : computer.route;
      run("link", { candidates: computer.addresses.map((url) => ({ url, route })), code });
    }
    function submit() {
      if (busy || !ready) return;
      if (!ssh) {
        if (!invitationHosts(link)) {
          form.error = "This isn’t a whole pairing link. Copy it again on the other computer.";
          return;
        }
        run("link", form.relink ? { link, name: form.name } : { link });
        return;
      }
      if (port && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
        form.error = "Enter a port from 1 to 65535.";
        return;
      }
      if (username && (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(username) || address.includes("@"))) {
        form.error = "Enter the username separately from the SSH host.";
        return;
      }
      startSetup();
      pending = {
        id: invoke("ssh.provision", { host }),
        action: "provision",
        panel: form,
      };
    }
    function startSetup() {
      form.error = null;
      form.startedAt = Date.now();
      if (!hostsKey) hostsKey = subscribe("ssh.hosts", {});
    }
    function field(key, id, name, placeholder, layout = { w: "full" }) {
      return col({ key: id + "-group", ...layout, gap: 6, shrink: false }, [
        label(name, "meta"),
        textInput({
          id,
          name,
          placeholder,
          transient: true,
          value: form[key] ?? "",
          valueVersion: ssh ? undefined : (form.version ?? 0),
          autoFocus: key === "host" || key === "invitation",
          keepText: true,
          onChange: ({ text }) => {
            form.error = null;
            form[key] = text;
          },
          onSubmit: () => {
            if (key !== "invitation" || !form.linkFromOutside) submit();
          },
          onEscape: close,
        }),
      ]);
    }
    function pairingFields() {
      const dialed = invitationHosts(link);
      return col({ key: "machines-pairing-fields", w: "full", gap: 8, shrink: false }, [
        field("invitation", "machine-invite", "Pairing link", "unblock://pair?…"),
        dialed
          ? row({ key: "machines-pairing-hosts", w: "full", align: "center", gap: 6 }, [
              icon("machines", "icon-weak", 13),
              label(dialed.join(" · "), "meta", { grow: 1, minW: 0, wrap: true }),
            ])
          : null,
      ]);
    }
    function choose(method, source) {
      cancelSignIn(form);
      form.method = method;
      form.provider = source;
      form.resourcesKey = null;
      form.resources = undefined;
      form.account = undefined;
      form.error = null;
      if (source) refreshResources(form);
      if (!method) {
        offerFound();
        search();
      }
    }
    function codeField() {
      return col({ key: "machines-code-group", w: "full", gap: 6, shrink: false }, [
        label("Code from Share", "meta"),
        textInput({
          id: "machines-code-input",
          name: "Code from Share",
          placeholder: "K7M 4QX",
          fieldHeight: 60,
          fieldWidth: 118,
          large: true,
          mono: true,
          transient: true,
          value: form.code ?? "",
          valueVersion: form.codeVersion ?? 0,
          autoFocus: true,
          keepText: true,
          onChange: ({ text }) => {
            form.chosen = true;
            if (text.includes("unblock://")) {
              setCode(form, "");
              form.invitation = text.trim();
              form.version = (form.version ?? 0) + 1;
              choose("link");
              return;
            }
            const before = form.code;
            form.error = null;
            form.code = shortCodeText(text);
            if (form.code !== text) form.codeVersion = (form.codeVersion ?? 0) + 1;
            if (form.code !== before) sendCode();
          },
          onSubmit: sendCode,
          onEscape: close,
        }),
        fieldError("machines-setup-error", form.error),
      ]);
    }
    function computerRow(each, index) {
      const selected = each === computer;
      const route = each.local ? hostOf(each.addresses[0]) : routeName(each.route);
      const selectable = found.length > 1;
      const disabled = busy || each.silent || !selectable;
      const name = each.name;
      return row(
        {
          key: "machines-found-" + index,
          role: selectable ? "radio" : undefined,
          label: name + ", " + route,
          selected: selectable && selected,
          focusable: !disabled,
          w: "full",
          minH: 42,
          px: selectable ? 8 : 0,
          py: selectable ? 6 : 0,
          gap: 10,
          align: "center",
          radius: radius.lg,
          fill: selectable && selected ? "surface-2" : undefined,
          hover: disabled ? undefined : "surface-hover",
          onPress: disabled
            ? undefined
            : () => {
                if (!selected) setCode(form, "");
                form.computer = each.key;
                form.chosen = true;
                form.error = null;
              },
        },
        [
          tile("machines", 32),
          col({ grow: 1, minW: 0, gap: 2 }, [
            row({ w: "full", align: "center", gap: 6 }, [
              label(name, "control", {
                minW: 0,
                truncate: true,
                color: each.silent ? "text-weaker" : "text-strong",
              }),
              !each.silent
                ? box({ w: 6, h: 6, radius: 3, fill: "status-success", shrink: false })
                : null,
            ]),
            label(
              each.silent
                ? route + " · Not answering"
                : each.local
                  ? "Local network · " + route
                  : route,
              "meta",
              { truncate: true },
            ),
          ]),
          selectable && selected ? icon("check", "text-interactive", 14) : null,
        ],
      );
    }
    const methodCell = { grow: 1, w: 0, px: 12 };
    function methodButton(id, title, symbol, source) {
      return row(
        {
          key: "machines-method-" + id,
          role: "button",
          label: title,
          focusable: !busy,
          ...methodCell,
          h: 52,
          align: "center",
          gap: 10,
          radius: radius.lg,
          border: "border-base",
          borderWidth: 1,
          hover: "surface-hover",
          onPress: busy ? undefined : () => choose(id, source),
        },
        [
          icon(symbol, "icon-strong", 18),
          label(title, "control", { grow: 1, minW: 0, truncate: true }),
        ],
      );
    }
    function methodGrid() {
      const choices = [
        methodButton("ssh", "SSH", "terminal"),
        ...(form.providers ?? []).map((source) =>
          methodButton("provider-" + source.id, source.title, source.icon ?? "servers", source),
        ),
      ];
      const rows = [];
      for (let i = 0; i < choices.length; i += 2) {
        rows.push(
          row({ key: "machines-method-row-" + i, w: "full", gap: 10, shrink: false }, [
            choices[i],
            choices[i + 1] ?? box(methodCell),
          ]),
        );
      }
      return col({ key: "machines-methods", w: "full", gap: 10, shrink: false }, rows);
    }
    function resourceRow(resource) {
      const { id, name, state, connected } = resource;
      const active = state === "running";
      const status = form.error ? "Status unknown" : state[0].toUpperCase() + state.slice(1);
      function actionButton(action, title) {
        const key = "machines-cloud-" + action + "-" + id;
        return button({
          key,
          title,
          compact: true,
          danger: action === "stop",
          disabled: busy || !!form.resourcesKey || !!form.error,
          onPress: () => {
            form.confirm = { action, title, resource, key };
          },
        });
      }
      return row(
        { key: "machines-cloud-" + id, w: "full", gap: 6, py: 6, align: "center", shrink: false },
        [
          col({ grow: 1, minW: 0, gap: 2 }, [
            label(name, "control", { wrap: true }),
            label(status + (connected ? " · SSH connected" : " · Disconnected"), "meta"),
          ]),
          active && provider.canStop && resource.canStop !== false && (!account || account.canStop)
            ? actionButton("stop", "Stop")
            : null,
          connected
            ? actionButton("disconnect", "Disconnect")
            : active && (!account || account.canConnect)
              ? actionButton("connect", "Connect")
              : state === "stopped" && provider.canResume && (!account || account.canResume)
                ? actionButton("resume", "Resume")
                : null,
        ],
      );
    }
    function accountActions() {
      if (!account) return null;
      const signIn = form.signIn;
      if (signIn) {
        const actions = [
          button({
            key: "machines-cloud-cancel-sign-in",
            title: "Cancel",
            compact: true,
            onPress: () => cancelSignIn(form),
          }),
        ];
        if (signIn.url) {
          actions.push(
            openUrl(
              {
                key: "machines-cloud-browser-" + signIn.flow,
                url: signIn.url,
                autoOpen: signIn.autoOpen,
              },
              [
                button({
                  key: "machines-cloud-open-browser",
                  title: "Open browser",
                  primary: true,
                  compact: true,
                  onPress: () => {},
                }),
              ],
            ),
          );
          signIn.autoOpen = false;
        }
        return toolbarActions(actions);
      }
      return button({
        key: account.signedIn ? "machines-cloud-sign-out" : "machines-cloud-sign-in",
        title: account.signedIn ? "Sign out" : "Sign in with " + provider.title,
        primary: !account.signedIn,
        compact: true,
        disabled: busy || !!form.resourcesKey,
        onPress: () => {
          const input = { provider: provider.id, action: account.signedIn ? "signOut" : "signIn" };
          const id = invoke("ssh.account", input);
          if (account.signedIn) pending = { id, action: "signOut", panel: form };
          else {
            form.error = null;
            form.signIn = { key: id };
          }
        },
      });
    }
    function resourceList() {
      if (account && !account.signedIn) return null;
      if (account && !account.canList)
        return form.error || form.resourcesKey
          ? null
          : label("Sign in again and allow access to list machines.", "hint", {
              key: "machines-cloud-no-list",
              wrap: true,
            });
      if (form.resources?.length)
        return col(
          { key: "machines-cloud-list", w: "full", shrink: false },
          form.resources.map(resourceRow),
        );
      return form.resources && !form.error ? label("No machines found.", "hint") : null;
    }
    if (form.confirm) {
      const { action, title, resource, key } = form.confirm;
      const consequences = {
        connect: "New SSH links give this computer full access to the remote machine.",
        disconnect: "Disconnecting leaves the machine running. Compute charges may continue.",
        stop: "Stopping interrupts running work. Disk retention is limited and storage charges may continue.",
        resume: "Resuming starts compute charges. Connect separately once the machine is running.",
      };
      return confirmDialog({
        key: "machines-cloud",
        title: title + " " + resource.name + "?",
        message: consequences[action],
        confirmTitle: title,
        confirmSymbol: null,
        danger: action === "stop",
        disabled: busy,
        focusReturn: key,
        onCancel: () => {
          form.confirm = null;
        },
        onConfirm: () => {
          form.confirm = null;
          if (action === "connect") {
            form.connecting = resource;
            startSetup();
          }
          const input = { provider: provider.id, resource: resource.id, action };
          pending = { id: invoke("ssh.cloud", input), action: "cloud", input, panel: form };
        },
      });
    }
    const base = {
      modalKey: "machines-setup",
      key: "machine-popover",
      width,
      maxH: chrome.height - 40,
      focusReturn: form.anchor,
      closeKey: "machine-close",
      onDismiss: close,
      scrollY: true,
    };
    if (!form.startedAt) {
      const back =
        form.method && !form.relink
          ? iconButton({
              key: "machines-setup-back",
              title: "Back to setup methods",
              symbol: "left",
              onPress: busy ? undefined : () => choose(),
            })
          : null;
      if (provider) {
        return dialog({ ...base, title: "Set up machine", leadingHeader: back }, [
          row(
            { key: "machines-cloud-header", w: "full", align: "center", gap: 10, shrink: false },
            [
              tile(provider.icon ?? "servers", 32),
              label(provider.title, "control", { grow: 1, minW: 0, truncate: true }),
              iconButton({
                key: "machines-cloud-refresh",
                title: "Refresh " + provider.title + " machines",
                symbol: "reload",
                spinning: !!form.resourcesKey,
                onPress:
                  busy || form.resourcesKey || form.signIn
                    ? undefined
                    : () => refreshResources(form),
              }),
              account?.signedIn ? accountActions() : null,
            ],
          ),
          fieldError("machines-setup-error", form.error),
          account && !account.signedIn
            ? row(
                {
                  key: "machines-cloud-auth",
                  w: "full",
                  center: true,
                  gap: 6,
                  py: 12,
                  shrink: false,
                },
                [accountActions()],
              )
            : null,
          resourceList(),
        ]);
      }
      if (!form.method) {
        const searchAgain = iconButton({
          key: "machines-search",
          title: "Search again",
          symbol: "reload",
          spinning: !!nearbyKey,
          onPress: busy || nearbyKey ? undefined : search,
        });
        return dialog(
          {
            ...base,
            title: "Set up machine",
            pending: running,
            trailingHeader: found.length > 1 ? searchAgain : null,
          },
          [
            found.length > 1
              ? col(
                  {
                    key: "machines-found",
                    role: "radiogroup",
                    w: "full",
                    maxH: 178,
                    gap: 4,
                    scrollY: true,
                    shrink: false,
                  },
                  found.map(computerRow),
                )
              : row(
                  {
                    key: "machines-discovery",
                    w: "full",
                    minH: 42,
                    align: "center",
                    gap: 8,
                    shrink: false,
                  },
                  [
                    col({ grow: 1, minW: 0 }, [
                      found.length
                        ? computerRow(found[0], 0)
                        : label(
                            blocked ??
                              (nearby
                                ? "No computers found. Open Share on the other one."
                                : "Searching for computers…"),
                            "hint",
                            {
                              key: nearby ? "machines-found-none" : "machines-searching",
                              wrap: true,
                            },
                          ),
                    ]),
                    searchAgain,
                  ],
                ),
            computer ? codeField() : fieldError("machines-setup-error", form.error),
            row({ key: "machines-link-option", w: "full", center: true, shrink: false }, [
              iconTextButton({
                key: "machines-method-link",
                title: "Use pairing link",
                symbol: "link",
                compact: true,
                quiet: true,
                disabled: busy,
                onPress: () => choose("link"),
              }),
            ]),
            divider({ key: "machines-method-divider" }),
            methodGrid(),
          ],
        );
      }
      return dialog(
        {
          ...base,
          title: form.name ? "Link " + form.name : ssh ? "SSH" : "Pairing link",
          leadingHeader: back,
          pending: running,
          cancelKey: "machines-setup-cancel",
          submit: {
            key: ssh ? "machines-ssh-start" : "machines-connect",
            title: "Connect machine",
            keyboard: !form.linkFromOutside,
            disabled: busy || !ready,
            onPress: submit,
          },
        },
        [
          ssh
            ? field("host", "machines-ssh-host", "SSH host or alias", "studio.example.com")
            : pairingFields(),
          ssh
            ? row({ key: "machines-ssh-login", w: "full", gap: 12, shrink: false }, [
                field("user", "machines-ssh-user", "Username", "alex", { w: 0, grow: 1 }),
                field("port", "machines-ssh-port", "Port", "22", { w: 82 }),
              ])
            : null,
          ssh
            ? label("New SSH links give this computer full access to the remote machine.", "hint", {
                key: "machines-ssh-warning",
                wrap: true,
              })
            : null,
          fieldError("machines-setup-error", form.error),
        ],
      );
    }
    const latest = hosts.get(host);
    const record = latest && latest.updatedAt >= form.startedAt ? latest : undefined;
    const ran = record?.run ?? [];
    const failedStep =
      !running && !form.done ? (record?.problem?.step ?? (form.error ? "check" : null)) : null;
    const change = record?.change;
    const displayName = form.connecting?.name ?? host;
    const title = form.done
      ? displayName + " " + (DONE_WORD[change] ?? "is linked")
      : running
        ? (change === "update" ? "Updating " : "Setting up ") + displayName
        : (change === "update" ? "Update " : "Set up ") + displayName;
    const final = record?.problem?.reason === "platform";
    const steps = col(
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
        return stepRow(id, name, doing, entry, state, record, form);
      }),
    );
    return dialog(
      {
        ...base,
        title,
        leadingHeader: form.done ? icon("passed", "status-success", 14) : undefined,
        cancelKey: "machines-ssh-cancel",
        submit:
          !provider && !running && !form.done && !final
            ? {
                key: "machines-ssh-start",
                title: "Try again",
                disabled: busy,
                onPress: submit,
              }
            : undefined,
        footer:
          provider && !running && !form.done
            ? button({
                key: "machines-cloud-back",
                title: "Back to " + provider.title,
                compact: true,
                onPress: () => {
                  form.startedAt = null;
                  form.connecting = null;
                  refreshResources(form);
                },
              })
            : running || final || form.done
              ? button({
                  key: form.done ? "machines-ssh-done" : "machines-ssh-close",
                  title: form.done ? "Done" : "Close",
                  compact: true,
                  onPress: dismiss,
                })
              : undefined,
      },
      [steps],
    );
  }

  function requestContent(request) {
    const route = routeName(request.route);
    return [
      label(request.name, "card", { key: "machine-request-name", color: "text-strong" }),
      popoverFacts([
        fact("Phrase", [
          panelSecret("machine-reveal-phrase", "phrase", request.phrase, "reference"),
        ]),
        route ? fact("Route", [label(route, "meta", { color: "text-strong" })]) : null,
      ]),
      accessFact(),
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

  function askToRemove(item, anchor) {
    dismiss();
    removing = { item, anchor };
  }

  function removal() {
    if (!removing) return null;
    const { item, anchor } = removing;
    const link = item.type === "link";
    return confirmDialog({
      key: "machine-removal",
      title: (link ? "Unlink " : "Forget ") + item.data.name + "?",
      message:
        removing.error ??
        (item.back
          ? "This ends calls in progress and removes the link in both directions."
          : link
            ? "This ends calls in progress and removes the link."
            : "This ends the device’s connections. Pair it again to restore access."),
      confirmKey: "machine-confirm",
      confirmTitle: removalOf(item),
      confirmSymbol: null,
      cancelKey: "machine-cancel",
      disabled: !!pending,
      confirmDisabled: !ctx.connected,
      focusReturn: anchor,
      onCancel: () => {
        removing = null;
      },
      onConfirm: () => {
        removing.error = null;
        if (link) {
          run("unlink", { name: item.link });
          if (item.back && pending) pending.forget = item.back.data.id;
        } else run("forget", { device: item.data.id });
      },
    });
  }

  function uninstallDialog() {
    if (!uninstalling) return null;
    const { item, anchor } = uninstalling;
    const { host } = item.setUp;
    return confirmDialog({
      key: "machine-uninstall",
      title: "Remove Unblock from " + item.data.name + "?",
      message:
        "This stops Unblock there, deletes the release and Node that setup installed, and removes the link. Threads and settings there stay.",
      confirmTitle: "Remove Unblock",
      confirmDisabled: !ctx.connected,
      focusReturn: anchor,
      onCancel: () => {
        uninstalling = null;
      },
      onConfirm: () => {
        uninstalling = error = null;
        uninstalls.set(invoke("ssh.remove", { host }), host);
      },
    });
  }

  function details(item) {
    const { type, data } = item;
    const device = type === "device";
    const link = type === "link";
    const controls = tab === "map" ? sync.controls(item, { anchor: panel.anchor }) : [];
    const remove = removalOf(item);
    const busy = !!pending || !ctx.connected;
    return [
      row({ w: "full", h: 16, align: "center", gap: 8 }, [
        label(data.name, "control", {
          key: "machine-details-name",
          weight: 500,
          color: "text-strong",
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        box({ w: 6, h: 6, shrink: false, radius: 3, fill: item.color }),
        label(item.activity ?? item.subtitle, "meta", {
          truncate: true,
          shrink: !link,
          color: item.expired ? "status-warning" : "text-weak",
        }),
        link && remove
          ? row({ mr: -6, shrink: false }, [
              iconButton({
                key: "machine-remove",
                title: remove,
                symbol: "unlink",
                color: "status-danger",
                corner: radius.md,
                onPress: busy ? undefined : () => askToRemove(item, panel.anchor),
              }),
            ])
          : null,
      ]),
      col({ w: "full", gap: 7, shrink: false }, [
        popoverFacts([
          item.route ? fact("Route", [label(item.route, "meta", { color: "text-strong" })]) : null,
          data.level
            ? fact("Access", [
                label(
                  levels[data.level] + (item.back?.data.level === data.level ? ", both ways" : ""),
                  "meta",
                  { color: "text-strong" },
                ),
              ])
            : null,
          item.back && item.back.data.level !== data.level
            ? fact("Access here", [
                label(levels[item.back.data.level], "meta", { color: "text-strong" }),
              ])
            : null,
          data.pairedAt || data.linkedAt
            ? fact("Paired", [
                label(ago(data.pairedAt ?? data.linkedAt), "meta", { color: "text-strong" }),
              ])
            : null,
        ]),
        controls.length ? col({ w: "full", gap: 12, shrink: false }, controls) : null,
      ]),
      !link && data.addresses?.length
        ? col({ w: "full", gap: 10, shrink: false }, [rule(), ...addressRows(data.addresses)])
        : null,
      device && data.level !== "read-only" && data.status === "active"
        ? [
            accessFact(data.level, data.kind === "link"),
            label("Changing access ends current connections.", "meta", { wrap: true }),
            button({
              key: "machine-narrow",
              title: "Reduce access",
              compact: true,
              disabled: busy,
              onPress: () => run("narrow", { device: data.id, level: panel.level }),
            }),
          ]
        : [],
      device && remove
        ? dialogActions([
            button({
              key: "machine-remove",
              title: remove,
              compact: true,
              danger: true,
              disabled: busy,
              onPress: () => askToRemove(item, panel.anchor),
            }),
          ])
        : null,
    ].flat();
  }

  function popover(chrome, machines) {
    const height = chrome.height;
    if (!panel) return null;
    const { anchor } = panel;
    const item = panel.item?.machine
      ? machines.find((each) => each.machine === panel.item.machine)
      : panel.item;
    if (panel.item && !item) {
      dismiss();
      return null;
    }
    if (!item) return anchor === "machines-add" ? setupDialog(chrome) : shareDialog(chrome);
    const request = item.type === "request";
    const routes = tab === "list" && !request && item.type !== "device";
    const title = routes
      ? "Routes"
      : request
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
        side: "bottom",
        align: tab === "map" && item.type === "local" ? "start" : "end",
        width: tab === "map" && item.type !== "device" ? 302 : routes ? 420 : 372,
        maxH: height - 96,
        scrollY: true,
        label: title,
        focusReturn: anchor,
        onDismiss: dismiss,
      },
      [
        request || tab === "map"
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
            key: "machine-popover-content",
            gap: 12,
            w: "full",
            shrink: false,
          },
          routes
            ? addressRows(item.data.addresses)
            : request
              ? requestContent(item.data)
              : details(item),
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
          ? settingsControls([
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
    const local = item.type === "local";
    const link = item.type === "link";
    const routes = !item.expired && !!item.data.addresses?.length;
    const device = item.type === "device" ? item : item.back;
    const canReduce = device?.data.status === "active" && device.data.level !== "read-only";
    const { setUp } = item;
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
          routes
            ? menuItem({
                key: "machine-menu-routes",
                title: "Routes",
                symbol: "globe",
                height: 28,
                onPress: () => select(key, item),
              })
            : null,
          local
            ? menuItem({
                key: "machine-menu-network",
                title: "Network settings",
                symbol: "settings",
                height: 28,
                onPress: () => {
                  dismiss();
                  openSettings("machines", machine);
                },
              })
            : null,
          link && item.expired
            ? menuItem({
                key: "machine-menu-relink",
                title: "Relink",
                symbol: "reload",
                height: 28,
                disabled: !!pending || !ctx.connected,
                onPress: () => {
                  select("machines-add", undefined, item.link);
                },
              })
            : null,
          canReduce
            ? menuItem({
                key: "machine-menu-access",
                title: "Reduce access",
                symbol: "lock",
                height: 28,
                onPress: () => select(key, device),
              })
            : null,
          ...(link && !item.expired ? placementItems(item.link) : []),
          remove && (routes || canReduce) ? menuDivider() : null,
          remove
            ? menuItem({
                key: "machine-menu-remove",
                title: remove,
                symbol: "close",
                danger: true,
                height: 28,
                disabled: !!pending || !ctx.connected || setUp?.step === "remove",
                onPress: () => askToRemove(item, key),
              })
            : null,
          setUp && remove ? menuDivider() : null,
          setUp
            ? menuItem({
                key: "machine-menu-uninstall",
                title: "Remove Unblock",
                symbol: "delete",
                danger: true,
                height: 28,
                disabled: !!pending || !ctx.connected || !!setUp.step,
                onPress: () => {
                  dismiss();
                  uninstalling = { item, anchor: key };
                },
              })
            : null,
        ]),
      ],
    );
  }

  function iconPicker(item) {
    const setting = ctx.localSetting("machines.icons");
    if (!setting) return tile(item.icon, 36);
    const key = item.key + "-icon";
    const isOpen = options === key;
    const found = ctx.machineIcons.detectedOf(item.id);
    const choose = (shape) => {
      options = null;
      if (pending) return;
      const { [item.id]: _chosen, ...others } = setting.value;
      pending = {
        id: invoke("settings.set", {
          id: "machines.icons",
          value: shape === found ? others : { ...others, [item.id]: shape },
          layer: "user",
        }),
        action: "icon",
      };
    };
    return row({ shrink: false }, [
      tooltip({ text: "Change icon" }, [
        row(
          {
            key,
            role: "button",
            label: "Change icon of " + item.data.name,
            focusable: true,
            w: 36,
            h: 36,
            center: true,
            radius: radius.md,
            fill: isOpen ? "surface-press" : "bg-weak",
            hover: "surface-hover",
            press: "surface-press",
            shadow: "track",
            onPress: () => {
              dismiss();
              options = isOpen ? null : key;
            },
          },
          [icon(item.icon, "icon-strong", 20)],
        ),
      ]),
      isOpen
        ? anchored(
            {
              anchor: key,
              side: "bottom",
              align: "start",
              gap: 6,
              focusReturn: key,
              onDismiss: () => {
                options = null;
              },
            },
            [
              menu(
                { key: "machine-icons", width: 190, label: "Icon" },
                ctx.machineIcons.SHAPES.map(([shape, title, symbol]) =>
                  menuItem({
                    key: "machine-icon-" + shape,
                    title,
                    symbol,
                    height: 28,
                    marked: symbol === item.icon,
                    disabled: !!pending || !ctx.connected,
                    trailing: shape === found ? [label("Detected", "meta", { shrink: false })] : [],
                    onPress: () => choose(shape),
                  }),
                ),
              ),
            ],
          )
        : null,
    ]);
  }

  function machineCard(item, width) {
    const narrow = width < CARD_WIDTH;
    const local = item.type === "local";
    const routeInText = item.route && (narrow || item.route === "Linked") && !item.expired;
    return card({ key: item.key, w: width }, [
      col({ w: "full", pt: 12, px: 14, gap: 10 }, [
        row({ w: "full", align: "center", gap: 8 }, [
          iconPicker(item),
          identity(
            item,
            local ? item.route : routeInText ? item.route + " · " + item.subtitle : item.subtitle,
          ),
          !local && !narrow && !routeInText && item.route
            ? chip({ text: item.route, tone: "subtle" })
            : null,
          ...(item.type === "synced" ? [] : [optionsButton(item), optionsMenu(item)]),
        ]),
        col({ w: "full" }, [
          ...(item.type === "local"
            ? [
                rule(),
                row({ w: "full", h: 43, gap: 8, align: "center" }, [
                  icon("branch", "icon-weak", 14),
                  label(count(ctx.threads.size, "thread"), "meta", {
                    grow: 1,
                    truncate: true,
                    color: "text-weak",
                  }),
                  icon("link", "icon-weak", 14),
                  label(count(links.length, "link"), "meta", { color: "text-weak" }),
                ]),
              ]
            : []),
          ...sync.controls(item, { narrow }),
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
    const available = Math.min(1280, width - 2 * pad);
    const fitting = Math.floor((available + CARD_GAP) / (CARD_WIDTH + CARD_GAP));
    const columns = Math.max(2, Math.min(4, fitting));
    const cardWidth = Math.floor((available - CARD_GAP * (columns - 1)) / columns);
    const rows = [];
    for (const item of machines) {
      if (!rows.length || rows.at(-1).length === columns) rows.push([]);
      rows.at(-1).push(machineCard(item, cardWidth));
    }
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
        col({ w: "full", maxW: 1280, shrink: false, gap: 28 }, [
          ...Array.from(requests.values()).map(requestRow),
          rows.length
            ? col(
                { key: "machine-rows", w: "full", gap: CARD_GAP, shrink: false },
                rows.map((cards, index) =>
                  row(
                    {
                      key: "machine-row-" + index,
                      w: "full",
                      gap: CARD_GAP,
                      align: "stretch",
                      shrink: false,
                    },
                    cards,
                  ),
                ),
              )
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

  function mapNode(item, left, top) {
    const key = item.key + "-node";
    const selected = panel?.anchor === key;
    return row(
      {
        key,
        pin: { left, top },
        w: 220,
        h: 56,
        px: 12,
        gap: 10,
        align: "center",
        role: "button",
        label: item.data.name,
        focusable: true,
        radius: radius.xl,
        fill: "surface-1",
        shadow: "raised",
        hover: "surface-2",
        border: selected ? "text-interactive" : undefined,
        borderWidth: selected ? 1 : 0,
        onPress: () => select(key, item),
      },
      [
        icon(item.icon),
        identity(item, item.type === "local" ? item.activity : (item.route ?? item.subtitle)),
        sync.indicator(item),
      ],
    );
  }

  const zoomer = (action, symbol, title) =>
    canvasAction({ canvas: "machines", action }, [
      iconButton({ key: "machines-zoom-" + action, symbol, title, onPress: () => dismiss() }),
    ]);

  function map(local, peers, width, windowHeight) {
    const height = windowHeight - 65;
    const gap = peers.length ? Math.min(294, Math.max(160, width - 880)) : 294;
    const localX = 150 + gap;
    const peerX = localX + 220 + 226;
    const graphW = (peers.length ? peerX : localX) + 220;
    const graphH = Math.max(1, peers.length) * 100;
    const mid = graphH / 2;
    const surface = {
      h: 36,
      radius: radius.xl,
      fill: "surface-1",
      shadow: "raised",
      align: "center",
    };
    const branch = (peer, index) => {
      const y = index * 100 + 50;
      if (peer.type === "synced") return [mapNode(peer, peerX, y - 28)];
      const key = peer.key + "-edge";
      const outgoing = peer.type === "link";
      const color = peer.expired
        ? "status-warning"
        : peer.offline
          ? "text-weaker"
          : "text-interactive";
      const originX = localX + 220;
      const bend = 82;
      return [
        connector({
          pin: { left: originX, top: Math.min(mid, y) },
          w: bend,
          h: Math.abs(y - mid) + 1,
          rising: y < mid,
          dashed: peer.offline,
          tint: color,
          arrow: outgoing && !peer.back ? undefined : "left",
        }),
        line(
          originX + bend,
          y,
          peerX - originX - bend,
          color,
          outgoing ? "right" : undefined,
          peer.offline,
        ),
        row(
          {
            pin: { left: originX + bend, top: y - 11 },
            w: peerX - originX - bend - 12,
            h: 22,
            center: true,
          },
          [
            row(
              {
                key,
                h: 22,
                px: 8,
                center: true,
                radius: 11,
                border: color,
                borderWidth: 1,
                fill: panel?.anchor === key ? "surface-3" : "bg-weak",
                hover: "surface-2",
                role: "button",
                label: "Access details",
                focusable: true,
                onPress: () => select(key, peer),
              },
              [label(levels[peer.data.level], "count", { color })],
            ),
          ],
        ),
        mapNode(peer, peerX, y - 28),
      ];
    };
    const graph = local
      ? row(
          {
            key: "machines-graph",
            w: graphW,
            h: graphH,
            shrink: false,
          },
          [
            line(150, mid, gap, "status-success"),
            row(
              {
                pin: { left: 0, top: mid - 24 },
                w: 150,
                h: 48,
                radius: 24,
                fill: "surface-1",
                shadow: "raised",
                px: 16,
                gap: 10,
                align: "center",
              },
              [icon("panel"), label("This app", "control", { weight: 500, color: "text-strong" })],
            ),
            row(
              {
                pin: { left: 150 + (gap - 124) / 2, top: mid - 12 },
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
            mapNode(local, localX, mid - 28),
            ...peers.flatMap(branch),
          ],
        )
      : null;
    const legend = (title, tint, arrow, dashed = false) =>
      row({ gap: 6, align: "center" }, [
        connector({ w: 18, h: 1, tint, arrow, dashed }),
        label(title, "meta", { color: "text-weak" }),
      ]);
    return col(
      {
        key: "machines-network",
        w: "full",
        grow: 1,
        minH: 0,
        clip: true,
        enter: "none",
        exit: "none",
      },
      [
        graph
          ? panZoom(
              {
                id: "machines",
                width,
                height,
                contentWidth: graphW,
                contentHeight: graphH + 112,
                padding: 24,
              },
              [row({ w: graphW, h: graphH + 112, align: "center" }, [graph])],
            )
          : null,
        row({ pin: { left: 16, right: 16, bottom: 16 }, align: "center" }, [
          width >= 680
            ? row({ ...surface, px: 12, gap: 16 }, [
                legend("In use", "status-success"),
                legend("Offline", "text-weaker", undefined, true),
                legend("Link between machines", "text-interactive", "right"),
                legend("Expired link", "status-warning", "right"),
              ])
            : null,
          box({ grow: 1 }),
          row({ ...surface, px: 5, gap: 4 }, [
            zoomer("out", "minus", "Zoom out"),
            zoomer("in", "plus", "Zoom in"),
            zoomer("fit", "expand", "Fit to window"),
          ]),
        ]),
      ],
    );
  }

  /** The computers sync is on with that this one holds no link to, each drawn as a machine. */
  function reachedUs(clients) {
    if (!read.links || !read.devices) return [];
    return (ctx.sync?.machines ?? [])
      .filter((peer) => !links.some((link) => link.machine === peer.machine))
      .map(({ machine: id, name }, index) => {
        const client = clients.find(({ data }) => data.id === id);
        return client
          ? Object.assign({}, client, {
              machine: id,
              name,
              subtitle: levels[client.data.level],
            })
          : {
              key: "machine-synced-" + index,
              type: "synced",
              machine: id,
              name,
              data: { name },
              id,
              icon: iconOf(id),
              color: "icon-weaker",
              subtitle: "Not linked",
            };
      });
  }

  function render(chrome) {
    takeInvitation();
    const width = chrome.width - (chrome.headerInset > 20 ? 16 : 288);
    const local = machine
      ? {
          type: "local",
          key: "machine-local",
          id: machine.machine,
          data: { ...machine, name: ownName() },
          icon: iconOf(machine.machine),
          color: "status-success",
          route: "This computer",
          subtitle:
            machine.listen?._tag === "Listening"
              ? "Listening"
              : machine.addresses?.length
                ? "Routes available"
                : "No active routes",
          status: "Online",
          activity: count(ctx.threads.size, "thread") + " · " + count(links.length, "link"),
        }
      : null;
    const paired = Array.from(devices.values()).map((data, index) => {
      const expired = data.status === "expired";
      const activity = expired ? "Expired" : data.connections ? "Active now" : ago(data.lastUsedAt);
      return {
        key: "machine-device-" + index,
        type: "device",
        data,
        id: data.id,
        icon: data.kind === "link" ? iconOf(data.id) : "phone",
        route: routeName(data.lastRoute),
        expired,
        color: expired ? "status-warning" : data.connections ? "status-success" : "icon-weaker",
        activity,
        status: activity,
      };
    });
    const setUps = [...hosts.values()].filter((host) => host.machine && !host.provider);
    const remote = links.map((link, index) => {
      const setUp = setUps.find((host) => host.machine === link.machine);
      const expired = link.status === "expired" || !!link.ended;
      const back = paired.find(({ data }) => data.kind === "link" && data.id === link.machine);
      const answers =
        chrome.linksAnswering.get(link.name) ??
        (link.status ? link.status === "reachable" : back?.data.connections ? true : undefined);
      const reachable = !expired && answers === true;
      const offline = !expired && answers === false;
      const name = link.label || link.name;
      const activity = expired
        ? "Link expired"
        : offline
          ? "Unreachable"
          : reachable
            ? "Reachable"
            : "Linked machine";
      return {
        key: "machine-link-" + index,
        type: "link",
        machine: link.machine,
        name,
        link: link.name,
        back,
        linked: link.level === "full-access" && !expired,
        id: link.machine,
        data: Object.assign({}, link, { name }),
        setUp,
        notice: uninstallNotice(setUp),
        icon: iconOf(link.machine),
        expired,
        offline,
        color: expired ? "status-warning" : reachable ? "status-success" : "icon-weaker",
        route: pairingMethod(link.addresses?.[0]),
        subtitle: levels[link.level],
        activity,
        status: [activity, link.lastReachedAt && ago(link.lastReachedAt)]
          .filter(Boolean)
          .join(" · "),
      };
    });
    const clients = paired.filter((client) => !remote.some(({ back }) => back === client));
    const unlinked = setUps
      .filter(
        (host) => uninstallNotice(host) && !links.some((link) => link.machine === host.machine),
      )
      .map((setUp) => ({
        key: "machine-host-" + setUp.host,
        type: "host",
        machine: setUp.machine,
        id: setUp.machine,
        data: { name: setUp.name },
        setUp,
        notice: uninstallNotice(setUp),
        icon: iconOf(setUp.machine),
        color: "icon-weaker",
        subtitle: "Not linked",
      }));
    const reached = reachedUs(clients);
    const peers = [...remote, ...reached];
    const devicesOnly = clients.filter(
      ({ data }) => !reached.some((item) => item.machine === data.id),
    );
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
          pageHeader(
            {
              key: "page-machines-header",
              inset: chrome.headerInset,
              pr: 12,
              gap: 8,
            },
            [
              icon("machines"),
              compact ? null : label("Machines", "card"),
              segments(
                [
                  { key: "list", title: "List" },
                  { key: "map", title: "Map" },
                ],
                tab,
                (next) => {
                  dismiss();
                  tab = next;
                },
                "machines",
                true,
              ),
              box({ grow: 1 }),
              links.length
                ? syncStatus({
                    key: "machines",
                    syncedAt: checkedAt,
                    syncing: !!checkKey && linksKey === checkKey,
                    compact: width - chrome.headerInset < 640,
                    onRefresh: ctx.connected
                      ? () => {
                          if (linksKey || pending) return;
                          dismiss();
                          error = null;
                          linksKey = checkKey = invoke("machines.links", { refresh: true });
                        }
                      : undefined,
                  })
                : null,
              iconTextButton({
                key: "machines-pair",
                title: "Share",
                symbol: "link",
                disabled: !!pending || !ctx.connected || !machine,
                onPress: () => select("machines-pair"),
              }),
              button({
                key: "machines-add",
                title: "Set up machine",
                symbol: "plus",
                primary: true,
                showTitle: !compact,
                disabled: !!pending || !ctx.connected,
                onPress: () => select("machines-add"),
              }),
            ],
          ),
        ]),
        rule(),
        error && !uninstallNotice(hosts.get(error.host))?.failed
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
        tab === "list"
          ? list([local, ...peers, ...unlinked].filter(Boolean), devicesOnly, width)
          : map(local, [...peers, ...devicesOnly], width, chrome.height),
        popover(chrome, peers),
        removal(),
        uninstallDialog(),
        sync.render(chrome),
      ],
    );
  }

  function hide() {
    dismiss();
    sync.close();
  }

  return { start, refresh, receive, disconnect, hide, render };
};
