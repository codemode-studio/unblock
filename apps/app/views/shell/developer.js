const rpc = require("./rpc");
const {
  box,
  button,
  col,
  copyText,
  feedback,
  icon,
  iconButton,
  label,
  radius,
  row,
  segments,
  settingsSwitch,
} = require("./view");

const TABS = [
  { key: "perf", title: "Perf" },
  { key: "kernel", title: "Kernel" },
  { key: "mcp", title: "MCP & Ext" },
  { key: "state", title: "State" },
];

let activeTab = "perf";
let perfHud = false;
let sampleTick = 0;
let copied = null;
let menuPerfVisible = false;

const outgoing = [];
let serial = 0;

let kernelStatus = null;
let kernelStatusKey = null;
let kernelStatusError = null;
let kernelStatusLoaded = false;

let mcpServers = null;
let mcpListKey = null;
let mcpError = null;
let mcpLoaded = false;
const mcpTools = new Map();
let mcpToolsKey = null;
let mcpToolsError = null;

let extensions = null;
let extListKey = null;
let extError = null;
let extLoaded = false;
let extToggleKey = null;
let extToggleId = null;
let extToggleError = null;

function send(method, params) {
  const id = "devtools:" + ++serial;
  outgoing.push(params === undefined ? { id, method } : { id, method, params });
  return id;
}

function invoke(id, input) {
  return send("command.invoke", { id, input });
}

function ensureTabData(live, tab, force = false) {
  if (!live?.connected) return;
  if (tab === "kernel") {
    if ((force || !kernelStatusLoaded) && !kernelStatusKey) {
      kernelStatusError = null;
      kernelStatusKey = send("kernel.status");
    }
    return;
  }
  if (tab === "mcp") {
    if ((force || !mcpLoaded) && !mcpListKey) {
      mcpError = null;
      mcpListKey = invoke("mcp-servers.list", {});
    }
    if ((force || !extLoaded) && !extListKey) {
      extError = null;
      extListKey = invoke("extensions.list", {});
    }
  }
}

function probeMcpTools(live, threadId) {
  if (!live?.connected || !threadId || mcpToolsKey) return;
  mcpToolsError = null;
  mcpToolsKey = invoke("mcp-servers.tools", { threadId });
}

function toggleExtension(live, ext) {
  if (!live?.connected || !ext?.canDisable || extToggleKey) return;
  extToggleError = null;
  extToggleId = ext.id;
  extToggleKey = invoke("extensions.setEnabled", { id: ext.id, enabled: ext.state === "disabled" });
}

function receive(frame) {
  if (kernelStatusKey && frame.id === kernelStatusKey) {
    kernelStatusKey = null;
    kernelStatusLoaded = true;
    if (frame.error) {
      kernelStatusError = rpc.reason(frame.error, "Couldn’t read kernel status.");
    } else {
      kernelStatus = frame.result ?? null;
      kernelStatusError = null;
    }
    return true;
  }
  if (mcpListKey && frame.id === mcpListKey) {
    mcpListKey = null;
    mcpLoaded = true;
    if (frame.error) {
      mcpError = rpc.reason(frame.error, "Couldn’t list MCP servers.");
    } else {
      mcpServers = Array.isArray(frame.result?.servers) ? frame.result.servers : [];
      mcpError = null;
    }
    return true;
  }
  if (mcpToolsKey && frame.id === mcpToolsKey) {
    mcpToolsKey = null;
    if (frame.error) {
      mcpToolsError = rpc.reason(frame.error, "Couldn’t inspect MCP tools.");
    } else {
      mcpTools.clear();
      for (const entry of frame.result?.servers ?? []) {
        mcpTools.set(entry.name, {
          toolCount: entry.toolCount ?? entry.tools?.length ?? 0,
          error: entry.error ?? null,
        });
      }
      mcpToolsError = null;
    }
    return true;
  }
  if (extListKey && frame.id === extListKey) {
    extListKey = null;
    extLoaded = true;
    if (frame.error) {
      extError = rpc.reason(frame.error, "Couldn’t list extensions.");
    } else {
      extensions = Array.isArray(frame.result) ? frame.result : [];
      extError = null;
    }
    return true;
  }
  if (extToggleKey && frame.id === extToggleKey) {
    extToggleKey = null;
    const target = extToggleId;
    extToggleId = null;
    if (frame.error) {
      extToggleError = rpc.reason(frame.error, "Couldn’t update " + (target ?? "extension") + ".");
    } else {
      extToggleError = null;
      if (Array.isArray(extensions) && frame.result?.id) {
        const index = extensions.findIndex((entry) => entry.id === frame.result.id);
        if (index >= 0) extensions[index] = frame.result;
      }
      if (!extListKey) extListKey = invoke("extensions.list", {});
    }
    return true;
  }
  return false;
}

function disconnect() {
  outgoing.length = 0;
  kernelStatusKey = null;
  kernelStatusLoaded = false;
  kernelStatus = null;
  kernelStatusError = null;
  mcpListKey = null;
  mcpLoaded = false;
  mcpError = null;
  mcpToolsKey = null;
  mcpToolsError = null;
  mcpTools.clear();
  extListKey = null;
  extLoaded = false;
  extError = null;
  extToggleKey = null;
  extToggleId = null;
  extToggleError = null;
}

function formatMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return (value < 10 ? value.toFixed(2) : value.toFixed(1)) + " ms";
}

function formatCompactMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(1) + "ms";
}

function formatUptime(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  const whole = Math.floor(seconds);
  if (whole < 60) return whole + "s";
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return minutes + "m " + (whole % 60) + "s";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  const days = Math.floor(hours / 24);
  return days + "d" + (hours % 24 ? " " + (hours % 24) + "h" : "");
}

function dot(color) {
  return box({ w: 6, h: 6, radius: 3, fill: color, shrink: false });
}

function section(title, trailing) {
  return row({ w: "full", align: "center", gap: 8, shrink: false }, [
    label(title, "section", { grow: 1, truncate: true }),
    trailing ?? null,
  ]);
}

function kvRow(name, value, options = {}) {
  const { key, mono = true, color = "text-strong", trailing = null } = options;
  return row({ key, w: "full", minH: 22, align: "center", gap: 8, shrink: false }, [
    label(name, "meta", { shrink: false }),
    box({ grow: 1, minW: 4 }),
    label(String(value ?? "—"), mono ? "reference" : "meta", {
      color,
      truncate: true,
      minW: 0,
    }),
    trailing,
  ]);
}

function metricTile(key, caption, value, tone = "text-strong") {
  return col(
    {
      grow: 1,
      minW: 0,
      pad: 8,
      gap: 2,
      fill: "surface-1",
      radius: radius.lg,
    },
    [
      label(value, "reference", { key, color: tone, weight: 500, truncate: true }),
      label(caption, "meta", { truncate: true }),
    ],
  );
}

function trigger(pressed, onPress, testKernel) {
  return iconButton({
    key: "developer",
    title: testKernel ? "Developer tools · Test kernel" : "Developer tools",
    color: testKernel ? "status-warning" : undefined,
    symbol: "code",
    size: 30,
    pressed,
    onPress,
  });
}

function kernelStatusBadge(live) {
  const status = live.connected
    ? "Connected"
    : live.error
      ? "Disconnected"
      : live.connection
        ? "Reconnecting"
        : "Connecting";
  const dotColor = live.connected
    ? "status-success"
    : live.error
      ? "status-danger"
      : "status-warning";
  const textColor = live.connected ? "status-success" : live.error ? "status-danger" : "text-weak";
  const visibleText = live.connected || live.error ? status : "Offline";
  return row(
    {
      key: "kernel-status",
      label: status,
      h: 24,
      px: 8,
      gap: 6,
      align: "center",
      radius: radius.sm,
      fill: live.connected ? "status-success-bg" : live.error ? "status-danger-bg" : "surface-1",
      shrink: false,
    },
    [dot(dotColor), label(visibleText, "meta", { color: textColor, weight: 500, shrink: false })],
  );
}

function perfTab(devtools) {
  const perf = devtools?.telemetry?.perf ?? {};
  const idle = perf.idle === true;
  const fps = idle ? "Idle" : typeof perf.fps === "number" ? String(Math.round(perf.fps)) : "—";
  const fpsCaption = idle ? "FPS · idle" : "FPS";
  const fpsTone = idle ? "text-weak" : "text-strong";
  const frameTone =
    typeof perf.lastFrameMs === "number" && perf.lastFrameMs > 8.33
      ? "status-warning"
      : "text-strong";
  const p95 =
    typeof perf.p95FrameMs === "number" && typeof perf.maxFrameMs === "number"
      ? perf.p95FrameMs.toFixed(1) + " / " + perf.maxFrameMs.toFixed(1) + " ms"
      : "—";
  const frameSummary =
    typeof perf.frameCount === "number"
      ? perf.frameCount + " total · " + (perf.skippedFrames ?? 0) + " skipped"
      : "—";
  const shellVm =
    typeof perf.shellDrawn === "number"
      ? formatMs(perf.shellDrawMs) +
        " · " +
        perf.shellDrawn +
        " draws · " +
        (perf.shellSlots ?? 0) +
        " slots"
      : "—";
  const threadVm =
    typeof perf.threadDrawn === "number"
      ? formatMs(perf.threadDrawMs) +
        " · " +
        perf.threadDrawn +
        " draws · " +
        (perf.threadSlots ?? 0) +
        " slots"
      : "—";
  const hits = perf.slotHits ?? 0;
  const misses = perf.slotMisses ?? 0;
  const totalSlots = hits + misses;
  const hitRate = totalSlots > 0 ? Math.round((hits / totalSlots) * 100) + "% · " : "";
  const viewport =
    typeof perf.width === "number" && typeof perf.height === "number"
      ? Math.round(perf.width) +
        "×" +
        Math.round(perf.height) +
        " @ " +
        (perf.scale ?? 1).toFixed(1) +
        "x"
      : "—";
  const rss = typeof perf.rssMb === "number" ? perf.rssMb.toFixed(1) + " MB" : "—";
  return col({ key: "dev-panel-perf", w: "full", gap: 12, shrink: false }, [
    row(
      {
        w: "full",
        px: 10,
        py: 8,
        gap: 8,
        align: "center",
        fill: "surface-1",
        radius: radius.lg,
        shrink: false,
      },
      [
        icon("gauge", "icon-base", 15),
        label("Performance HUD", "control", { color: "text-strong", grow: 1 }),
        settingsSwitch({
          key: "dev-perf-hud",
          title: "Performance HUD",
          checked: perfHud,
          compact: true,
          onPress: () => {
            perfHud = !perfHud;
          },
        }),
      ],
    ),
    col({ w: "full", gap: 6, shrink: false }, [
      section("Frame timing"),
      row({ w: "full", gap: 6, shrink: false }, [
        metricTile("dev-metric-fps", fpsCaption, fps, fpsTone),
        metricTile("dev-metric-frame-ms", "Last frame", formatMs(perf.lastFrameMs), frameTone),
        metricTile("dev-metric-p95-ms", "p95 / max", p95),
      ]),
      kvRow("Frames", frameSummary, { key: "dev-metric-frames" }),
      kvRow("Commits", perf.commits ?? "—"),
    ]),
    col({ w: "full", gap: 4, shrink: false }, [
      section("View VMs"),
      kvRow("Shell VM", shellVm, { key: "dev-metric-shell-vm" }),
      kvRow("Thread VM", threadVm, { key: "dev-metric-thread-vm" }),
      kvRow("Slot cache", hitRate + hits + " hits · " + misses + " misses"),
    ]),
    col({ w: "full", gap: 4, shrink: false }, [
      section("Viewport"),
      kvRow("Size", viewport, { key: "dev-metric-viewport" }),
      kvRow("Renderer", perf.renderer ?? "—"),
      kvRow("Memory (RSS)", rss),
      kvRow("Text fields", perf.textFields ?? 0),
    ]),
  ]);
}

function kernelTab(live, devtools) {
  if (!live) {
    return col({ key: "dev-panel-kernel", w: "full", gap: 8, shrink: false }, [
      section("Connection"),
      label("Fixture workspace — no live kernel attached.", "meta", { wrap: true }),
    ]);
  }
  const host = devtools?.telemetry?.kernel ?? {};
  const state = devtools?.state ?? {};
  const statusText = live.connected ? "Connected" : live.error ? "Disconnected" : "Offline";
  const statusColor = live.connected
    ? "status-success"
    : live.error
      ? "status-danger"
      : "text-weak";
  const protocol =
    host.protocol != null
      ? "v" +
        host.protocol +
        (host.version || kernelStatus?.version
          ? " · " + (kernelStatus?.version ?? host.version)
          : "")
      : "—";
  const pid = kernelStatus?.pid != null ? String(kernelStatus.pid) : "—";
  const uptimeSeconds =
    typeof kernelStatus?.startedAt === "number"
      ? Math.max(0, Math.floor((Date.now() - kernelStatus.startedAt) / 1000))
      : host.connectedSeconds;
  const uptime = formatUptime(uptimeSeconds);
  const spaceLabel = state.space
    ? state.space.name +
      (state.space.id && state.space.id !== state.space.name ? " (" + state.space.id + ")" : "")
    : "default";
  const socketPath = host.socket ?? "";
  const streams = Array.isArray(host.streams) ? host.streams : [];
  const recent = Array.isArray(host.recentRpcs) ? host.recentRpcs : [];
  const rpcSummary =
    (host.inFlight ?? 0) +
    " in flight · " +
    (host.totalSent ?? 0) +
    " sent" +
    (host.totalErrors ? " · " + host.totalErrors + " err" : "");

  return col({ key: "dev-panel-kernel", w: "full", gap: 12, shrink: false }, [
    col({ w: "full", gap: 4, shrink: false }, [
      section("Connection"),
      kvRow("State", statusText, { mono: false, color: statusColor }),
      kvRow("Socket", socketPath || "—", {
        key: "dev-kernel-socket",
        trailing: socketPath
          ? copyText(
              {
                text: socketPath,
                onCopied: () => {
                  copied = "socket";
                },
              },
              [
                iconButton({
                  key: "dev-copy-socket",
                  title: copied === "socket" ? "Copied socket path" : "Copy socket path",
                  symbol: copied === "socket" ? "check" : "copy",
                  size: 22,
                  color: copied === "socket" ? "status-success" : "icon-base",
                  onPress: () => {},
                }),
              ],
            )
          : null,
      }),
      kvRow("Protocol", protocol, { key: "dev-kernel-protocol" }),
      kvRow("PID", pid, { key: "dev-kernel-pid" }),
      kvRow("Uptime", uptime, { key: "dev-kernel-uptime" }),
      kvRow("Space", spaceLabel, { key: "dev-kernel-space", mono: false }),
      live.error ? feedback("dev-kernel-conn-error", live.error) : null,
      kernelStatusError ? feedback("dev-kernel-status-error", kernelStatusError) : null,
    ]),
    col({ w: "full", gap: 4, shrink: false }, [
      section("Active streams", label(String(streams.length), "reference")),
      streams.length
        ? col(
            { key: "dev-kernel-streams", w: "full", gap: 4, shrink: false },
            streams.map((entry) =>
              row(
                {
                  key: "dev-stream-" + entry.requestId,
                  w: "full",
                  px: 8,
                  py: 5,
                  gap: 8,
                  align: "center",
                  fill: "surface-1",
                  radius: radius.lg,
                  shrink: false,
                },
                [
                  dot("status-success"),
                  label(entry.streamId, "reference", {
                    color: "text-strong",
                    grow: 1,
                    truncate: true,
                    minW: 0,
                  }),
                  label(entry.chunks + " chunks", "reference", { shrink: false }),
                ],
              ),
            ),
          )
        : label("No active streams", "meta"),
    ]),
    col({ w: "full", gap: 4, shrink: false }, [
      section("Recent RPCs", label(rpcSummary, "reference")),
      recent.length
        ? col(
            { key: "dev-kernel-rpcs", w: "full", gap: 3, shrink: false },
            recent.map((entry, idx) =>
              col(
                {
                  key: "dev-rpc-" + idx + "-" + entry.id,
                  w: "full",
                  px: 8,
                  py: 5,
                  gap: 2,
                  fill: "surface-1",
                  radius: radius.lg,
                  shrink: false,
                },
                [
                  row({ w: "full", gap: 8, align: "center" }, [
                    dot(entry.ok ? "status-success" : "status-danger"),
                    label(entry.command, "reference", {
                      color: entry.ok ? "text-strong" : "status-danger",
                      grow: 1,
                      truncate: true,
                      minW: 0,
                    }),
                    label(formatCompactMs(entry.latencyMs), "reference", { shrink: false }),
                  ]),
                  entry.error
                    ? label(entry.error, "meta", { color: "status-danger", wrap: true })
                    : null,
                ],
              ),
            ),
          )
        : label("No RPC calls recorded", "meta"),
    ]),
  ]);
}

function transportOf(server) {
  if (server.command) return "stdio";
  if (server.url) return "http";
  return "custom";
}

function endpointOf(server) {
  if (server.command) {
    return server.args?.length ? server.command + " " + server.args.join(" ") : server.command;
  }
  if (typeof server.url === "string") return server.url;
  if (server.url && typeof server.url === "object") return "secret url";
  return "";
}

function extStateRank(state) {
  return state === "failed" ? 0 : state === "disabled" ? 1 : 2;
}

function mcpTab(live, devtools) {
  if (!live) {
    return col({ key: "dev-panel-mcp", w: "full", gap: 8, shrink: false }, [
      section("MCP servers"),
      label("Requires a live kernel.", "meta"),
    ]);
  }
  const threadId = devtools?.state?.threadId ?? null;
  const servers = Array.isArray(mcpServers) ? mcpServers : [];
  const exts = Array.isArray(extensions) ? extensions : [];
  const activeCount = exts.filter((e) => e.state === "active").length;
  const failedCount = exts.filter((e) => e.state === "failed").length;
  const disabledCount = exts.filter((e) => e.state === "disabled").length;
  const sortedExts = exts.toSorted((a, b) => {
    const diff = extStateRank(a.state) - extStateRank(b.state);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return col({ key: "dev-panel-mcp", w: "full", gap: 12, shrink: false }, [
    col({ w: "full", gap: 6, shrink: false }, [
      section(
        "MCP servers",
        row({ gap: 6, align: "center", shrink: false }, [
          label(mcpLoaded ? String(servers.length) : "—", "reference"),
          threadId && servers.length && live.connected
            ? button({
                key: "dev-mcp-probe",
                title: "Inspect tools",
                compact: true,
                disabled: !!mcpToolsKey,
                onPress: () => probeMcpTools(live, threadId),
              })
            : null,
        ]),
      ),
      mcpError ? feedback("dev-mcp-error", mcpError) : null,
      mcpToolsError ? feedback("dev-mcp-tools-error", mcpToolsError) : null,
      mcpLoaded && !servers.length && !mcpError ? label("No MCP servers configured", "meta") : null,
      servers.length
        ? col(
            { key: "dev-mcp-list", w: "full", gap: 4, shrink: false },
            servers.map((server) => {
              const probe = mcpTools.get(server.name);
              const errMsg = probe?.error ?? server.error ?? null;
              const toolCount =
                probe?.toolCount ??
                (typeof server.toolCount === "number" ? server.toolCount : null);
              const dotColor = errMsg
                ? "status-danger"
                : server.running > 0
                  ? "status-success"
                  : server.enabled
                    ? "text-interactive"
                    : "icon-weaker";
              const statusParts = [
                transportOf(server),
                server.running > 0
                  ? server.running + " running"
                  : server.enabled
                    ? "enabled"
                    : "disabled",
              ];
              if (toolCount != null) statusParts.push(toolCount + " tools");
              else if (server.readOnlyTools?.length)
                statusParts.push(server.readOnlyTools.length + " ro");
              const endpoint = endpointOf(server);
              return col(
                {
                  key: "dev-mcp-" + server.name,
                  w: "full",
                  px: 8,
                  py: 6,
                  gap: 2,
                  fill: "surface-1",
                  radius: radius.lg,
                  shrink: false,
                },
                [
                  row({ w: "full", gap: 6, align: "center" }, [
                    dot(dotColor),
                    label(server.name, "control", {
                      color: "text-strong",
                      weight: 500,
                      grow: 1,
                      truncate: true,
                      minW: 0,
                    }),
                    label(statusParts.join(" · "), "reference", { shrink: false }),
                  ]),
                  errMsg
                    ? label(errMsg, "meta", { color: "status-danger", wrap: true })
                    : endpoint
                      ? label(endpoint, "reference", { truncate: true })
                      : null,
                ],
              );
            }),
          )
        : null,
    ]),
    col({ w: "full", gap: 6, shrink: false }, [
      section(
        "Extensions",
        label(
          extLoaded
            ? activeCount +
                " active" +
                (failedCount ? " · " + failedCount + " failed" : "") +
                (disabledCount ? " · " + disabledCount + " disabled" : "")
            : "—",
          "reference",
          {
            key: "dev-ext-summary",
            color: failedCount ? "status-danger" : "text-weaker",
          },
        ),
      ),
      extError ? feedback("dev-ext-error", extError) : null,
      extToggleError ? feedback("dev-ext-toggle-error", extToggleError) : null,
      extLoaded && !sortedExts.length && !extError ? label("No extensions found", "meta") : null,
      sortedExts.length
        ? col(
            { key: "dev-ext-list", w: "full", gap: 4, shrink: false },
            sortedExts.map((ext) => {
              const dotColor =
                ext.state === "active"
                  ? "status-success"
                  : ext.state === "failed"
                    ? "status-danger"
                    : "icon-weaker";
              return col(
                {
                  key: "dev-ext-" + ext.id,
                  w: "full",
                  px: 8,
                  py: 6,
                  gap: 2,
                  fill: "surface-1",
                  radius: radius.lg,
                  shrink: false,
                },
                [
                  row({ w: "full", gap: 6, align: "center" }, [
                    dot(dotColor),
                    label(ext.id, "reference", {
                      color: ext.state === "failed" ? "status-danger" : "text-strong",
                      grow: 1,
                      truncate: true,
                      minW: 0,
                    }),
                    label(ext.source + " · g" + (ext.generation ?? 0), "reference", {
                      shrink: false,
                    }),
                    ext.canDisable && live.connected
                      ? button({
                          key: "dev-ext-toggle-" + ext.id,
                          title: ext.state === "disabled" ? "Enable" : "Disable",
                          quiet: true,
                          compact: true,
                          disabled: !!extToggleKey,
                          onPress: () => toggleExtension(live, ext),
                        })
                      : null,
                  ]),
                  ext.error
                    ? label(ext.error, "meta", { color: "status-danger", wrap: true })
                    : null,
                ],
              );
            }),
          )
        : null,
    ]),
  ]);
}

function buildDebugReport(live, devtools) {
  const perf = devtools?.telemetry?.perf ?? {};
  const kernelHost = devtools?.telemetry?.kernel ?? null;
  const state = devtools?.state ?? {};
  return JSON.stringify(
    {
      mode: live ? "live" : "fixture",
      perf,
      kernel: live
        ? {
            connected: !!live.connected,
            error: live.error ?? null,
            ...kernelHost,
            status: kernelStatus,
          }
        : null,
      mcpServers: mcpServers ?? null,
      extensions: extensions ?? null,
      state,
    },
    null,
    2,
  );
}

function stateTab(live, devtools) {
  const state = devtools?.state ?? {};
  const modeLabel = state.activePage
    ? "page (" + state.activePage + ")"
    : state.draft
      ? "draft"
      : state.threadId
        ? "thread"
        : "empty";
  const modelLabel = state.model ? (state.provider ? state.provider + "/" : "") + state.model : "—";
  const countsLabel =
    (state.totalThreads ?? 0) +
    " total · " +
    (state.workingCount ?? 0) +
    " working · " +
    (state.needsYouCount ?? 0) +
    " needs you · " +
    (state.unreadCount ?? 0) +
    " unread";
  const sectionsLabel =
    (state.sectionCounts?.pinned ?? 0) +
    " pinned · " +
    (state.sectionCounts?.active ?? 0) +
    " active · " +
    (state.sectionCounts?.snoozed ?? 0) +
    " snoozed · " +
    (state.sectionCounts?.settled ?? 0) +
    " settled";
  const report = buildDebugReport(live, devtools);

  return col({ key: "dev-panel-state", w: "full", gap: 12, shrink: false }, [
    col({ w: "full", gap: 4, shrink: false }, [
      section("Active thread"),
      kvRow("Mode", modeLabel, { key: "dev-state-mode" }),
      kvRow("Thread ID", state.threadId ?? "—", { key: "dev-state-thread" }),
      kvRow("Title", state.title ?? "—", { mono: false }),
      kvRow("Project", state.projectTitle ?? "No project", {
        key: "dev-state-project",
        mono: false,
      }),
      kvRow("Model", modelLabel, { key: "dev-state-model" }),
      kvRow("Directory", state.cwd ?? "—"),
    ]),
    col({ w: "full", gap: 4, shrink: false }, [
      section("Workspace"),
      kvRow("Threads", countsLabel, { key: "dev-state-counts" }),
      kvRow("Sections", sectionsLabel),
      kvRow("Projects", state.projectCount ?? 0),
      kvRow("Grouping", state.layout ?? "by-status"),
      kvRow("Right panel", state.panelActive ?? "Closed", { mono: false }),
    ]),
    row({ w: "full", justify: "end", shrink: false }, [
      copyText(
        {
          text: report,
          onCopied: () => {
            copied = "json";
          },
        },
        [
          button({
            key: "dev-copy-json",
            title: copied === "json" ? "Copied debug JSON" : "Copy debug JSON",
            symbol: copied === "json" ? "check" : "copy",
            showTitle: true,
            compact: true,
            minW: 164,
            onPress: () => {},
          }),
        ],
      ),
    ]),
  ]);
}

function developerMenu(live, devtools) {
  menuPerfVisible = activeTab === "perf";
  if (activeTab === "kernel" || activeTab === "mcp") {
    ensureTabData(live, activeTab, false);
  }
  const bodyMaxHeight = Math.min(540, Math.max(220, (devtools?.chrome?.height ?? 900) - 160));
  const canRefresh =
    activeTab === "perf" || (live?.connected && (activeTab === "kernel" || activeTab === "mcp"));
  const body =
    activeTab === "kernel"
      ? kernelTab(live, devtools)
      : activeTab === "mcp"
        ? mcpTab(live, devtools)
        : activeTab === "state"
          ? stateTab(live, devtools)
          : perfTab(devtools);

  return col(
    {
      key: "developer-menu",
      role: "dialog",
      label: "Developer",
      w: 420,
      pad: 12,
      gap: 10,
      fill: "surface-floating",
      radius: radius.panel,
      shadow: "floating",
    },
    [
      row({ w: "full", align: "center", gap: 8, shrink: false }, [
        icon("code", "icon-base", 15),
        label("Developer", "card", { grow: 1 }),
        live ? kernelStatusBadge(live) : label("Fixture", "meta"),
        canRefresh
          ? iconButton({
              key: "dev-refresh",
              title: "Refresh diagnostics",
              symbol: "reload",
              size: 24,
              onPress: () => {
                sampleTick++;
                if (activeTab === "kernel" || activeTab === "mcp") {
                  ensureTabData(live, activeTab, true);
                }
              },
            })
          : box({ w: 24, h: 24, shrink: false }),
      ]),
      row({ w: "full", shrink: false }, [
        segments(
          TABS,
          activeTab,
          (next) => {
            activeTab = next;
            copied = null;
            ensureTabData(live, next, false);
          },
          "dev-tab",
        ),
      ]),
      col(
        {
          key: "dev-body",
          w: "full",
          h: Math.min(420, bodyMaxHeight),
          maxH: bodyMaxHeight,
          minH: 0,
          shrink: true,
          scrollY: true,
          clip: true,
        },
        [col({ w: "full", pb: 4, shrink: false }, [body])],
      ),
    ],
  );
}

function hud(telemetry) {
  if (!perfHud) return null;
  const perf = telemetry?.perf ?? telemetry?.telemetry?.perf ?? {};
  const idle = perf.idle === true;
  const fps = idle
    ? "Idle"
    : typeof perf.fps === "number"
      ? Math.round(perf.fps) + " fps"
      : "— fps";
  return row(
    {
      key: "perf-hud",
      role: "status",
      label: "Performance HUD",
      raise: true,
      pin: { right: 16, bottom: 16 },
      px: 10,
      py: 5,
      gap: 10,
      align: "center",
      fill: "surface-floating",
      radius: radius.lg,
      shadow: "floating",
      enter: "none",
      exit: "none",
    },
    [
      icon("gauge", "text-interactive", 13),
      label(fps, "reference", {
        key: "perf-hud-fps",
        color: idle ? "text-weak" : "text-strong",
        shrink: false,
      }),
      label(formatCompactMs(perf.lastFrameMs), "reference", {
        key: "perf-hud-frame",
        color:
          typeof perf.lastFrameMs === "number" && perf.lastFrameMs > 8.33
            ? "status-warning"
            : "text-weak",
        shrink: false,
      }),
      label("sh " + formatCompactMs(perf.shellDrawMs), "reference", { shrink: false }),
      label("th " + formatCompactMs(perf.threadDrawMs), "reference", { shrink: false }),
      iconButton({
        key: "perf-hud-close",
        title: "Hide performance HUD",
        symbol: "close",
        size: 20,
        color: "icon-weak",
        onPress: () => {
          perfHud = false;
        },
      }),
    ],
  );
}

module.exports = {
  trigger,
  menu: developerMenu,
  hud,
  disable() {
    disconnect();
    perfHud = false;
    menuPerfVisible = false;
    activeTab = "perf";
  },
  beginRender: () => {
    menuPerfVisible = false;
  },
  hudVisible: () => perfHud,
  menuPerfVisible: () => menuPerfVisible,
  livePerf: () => perfHud || menuPerfVisible,
  drain: () => outgoing.splice(0),
  receive,
  disconnect,
  get sampleTick() {
    return sampleTick;
  },
};
