const { box, button, col, copyText, label, row } = require("./view");
const appInfo = require("@unblock/appInfo");

const notices = [
  { key: "t3", title: "T3 Code" },
  { key: "opencode", title: "OpenCode" },
  { key: "effect", title: "Effect" },
  { key: "geist", title: "Geist" },
];

function heading(title) {
  return row({ w: "full", h: 35, align: "center", shrink: false }, [
    label(title, "control", { size: 13, lineHeight: 18, weight: 500, color: "text-weak" }),
  ]);
}

function item(title, detail, action, version) {
  return row(
    { w: "full", minH: detail ? 54 : 43, py: 7, gap: 10, align: "center", shrink: false },
    [
      col({ grow: 1, minW: 0, gap: 2 }, [
        row({ align: "center", gap: 8 }, [
          label(title, "body", { color: "text-strong", size: 14, lineHeight: 20 }),
          version ? label(version, "reference", { mono: true, color: "text-weak" }) : null,
        ]),
        detail ? label(detail, "meta", { size: 12, lineHeight: 17, wrap: true }) : null,
      ]),
      action,
    ],
  );
}

function status(title, color) {
  return row({ align: "center", gap: 6, shrink: false }, [
    box({ w: 6, h: 6, radius: 3, fill: color }),
    label(title, "control", { color: "text-strong" }),
  ]);
}

function extensionHealth(states) {
  if (!states) return null;
  let active = 0;
  const failed = [];
  const warnings = [];
  for (const [id, state] of states) {
    if (state === "active" || state === "warning") active++;
    if (state === "failed") failed.push(id);
    if (state === "warning") warnings.push(id);
  }
  const summary = [
    active + " active",
    failed.length && failed.length + " failed",
    warnings.length && warnings.length + " with errors",
  ]
    .filter(Boolean)
    .join(" · ");
  const detail = [
    failed.length && "Couldn’t load " + failed.join(", ") + ".",
    warnings.length && "Reload failed for " + warnings.join(", ") + ".",
  ]
    .filter(Boolean)
    .join(" ");
  const color = failed.length
    ? "status-danger"
    : warnings.length
      ? "status-warning"
      : "status-success";
  return { summary, detail, color };
}

module.exports = function about(host) {
  let app;
  let license;
  let copied = false;
  let request;
  let info;
  function reset() {
    license = null;
    copied = false;
    request = info = null;
  }
  return {
    "settings.about": {
      appOnly: true,
      onHide: reset,
      disconnect: reset,
      onShow({ connected }) {
        if (connected && !request && !info) request = host.kernelStatus();
      },
      receive(frame) {
        if (!request || frame.id !== request) return false;
        request = null;
        info = frame.result ?? { failed: true };
        return true;
      },
      render({ kernelVersion, protocol, connected, extensionStates, page }) {
        app ??= appInfo();
        const os = { linux: "Linux", macos: "macOS", windows: "Windows" }[app.os] ?? app.os;
        const system = os + " · " + app.arch;
        const build = app.version === "0.0.0" ? "Development build · " + system : system;
        const version = "Unblock " + app.version + " (" + build + ")";
        const mcp = connected ? info?.mcp : null;
        const mcpStatus = mcp?.listening === undefined ? null : mcp.listening ? "Running" : "Down";
        const health = extensionHealth(extensionStates);
        const track = page.entries.find(
          ({ setting }) => setting.id === "settings.updateTrack",
        )?.setting;
        const details = [
          version,
          track && "Update track " + track.value,
          health && "Extensions " + health.summary,
          kernelVersion && "Kernel " + kernelVersion + " · Protocol " + protocol,
          mcp &&
            ["MCP server " + mcp.version, mcpStatus, mcp.protocols.join(", ")]
              .filter(Boolean)
              .join(" · "),
        ]
          .filter(Boolean)
          .join("\n");
        return [
          item(
            "Unblock",
            build,
            copyText(
              {
                text: details,
                onCopied: () => {
                  copied = true;
                },
              },
              [
                button({
                  key: "about-copy",
                  minW: 100,
                  compact: true,
                  title: copied ? "Copied" : "Copy details",
                  onPress: () => {},
                }),
              ],
            ),
            app.version,
          ),
          ...page.entries.map(({ setting }) => host.settingRow(setting)),
          col({ w: "full", pt: 16, shrink: false }, [
            heading("Health"),
            item(
              "Kernel",
              null,
              !connected
                ? status("Offline", "status-warning")
                : info?.failed
                  ? status("Status unavailable", "status-warning")
                  : status("Connected", "status-success"),
              kernelVersion && kernelVersion + " · Protocol " + protocol,
            ),
            item(
              "MCP server",
              null,
              mcpStatus
                ? status(mcpStatus, mcp.listening ? "status-success" : "status-danger")
                : label(request ? "—" : "Unavailable", "meta"),
              mcp?.protocols[0] ? mcp.version + " · Protocol " + mcp.protocols[0] : mcp?.version,
            ),
            item(
              "Extensions",
              health?.detail,
              health ? status(health.summary, health.color) : label("Unavailable", "meta"),
            ),
          ]),
          col({ w: "full", pt: 16, shrink: false }, [
            heading("Legal"),
            item(
              "Open source licenses",
              null,
              button({
                key: "about-licenses",
                title: license ? "Hide licenses" : "View licenses",
                compact: true,
                onPress: () => {
                  license = license ? null : notices[0].key;
                },
              }),
            ),
          ]),
          license
            ? col({ w: "full", pt: 8, gap: 12, shrink: false }, [
                row({ w: "full", shrink: false }, [
                  host.shared.settingsTabs({
                    key: "about-license",
                    options: notices,
                    value: license,
                    onChange: (key) => {
                      license = key;
                    },
                  }),
                ]),
                label(license === "geist" ? "SIL Open Font License" : "MIT License", "control", {
                  weight: 500,
                  color: "text-strong",
                }),
                label(app.notices[license].replace(/^MIT License\s+/, "").trim(), "body", {
                  key: "about-notice",
                  size: 13,
                  lineHeight: 19,
                  wrap: true,
                  w: "full",
                  color: "text-weak",
                }),
              ])
            : null,
        ];
      },
    },
  };
};
