const { box, button, col, copyText, label, row, sectionHeading } = require("./view");
const rpc = require("./rpc");
const appInfo = require("@unblock/appInfo");

const notices = [
  { key: "t3", title: "T3 Code" },
  { key: "opencode", title: "OpenCode" },
  { key: "effect", title: "Effect" },
  { key: "geist", title: "Geist" },
  { key: "openh264", title: "OpenH264", os: "linux" },
];
const LICENSES = {
  geist: "SIL Open Font License",
  openh264: "OpenH264 Video Codec provided by Cisco Systems, Inc.",
};

function heading(title) {
  return sectionHeading({ title, variant: "settings" });
}

function item(title, detail, action, version, detailColor) {
  return row(
    { w: "full", minH: detail ? 54 : 43, py: 7, gap: 10, align: "center", shrink: false },
    [
      col({ grow: 1, minW: 0, gap: 2 }, [
        row({ align: "center", gap: 8 }, [
          label(title, "setting"),
          version ? label(version, "reference", { mono: true, color: "text-weak" }) : null,
        ]),
        detail ? label(detail, "hint", { wrap: true, color: detailColor }) : null,
      ]),
      action,
    ],
  );
}

const steps = {
  fetch: "Fetching releases…",
  checkout: "Checking out the release…",
  install: "Installing packages…",
  build: "Building the desktop…",
  download: "Downloading the release…",
  unpack: "Unpacking the release…",
};

function installed(update) {
  const current = update?.current;
  if (!current) return null;
  return current.version ?? current.commit.slice(0, 8);
}

function updateRow(update, pending, error, run) {
  const next = update.available?.version;
  const failed = update.failed && update.failed.version === next ? update.failed : null;
  let detail = next ? "Version " + next + " is available." : "Unblock is up to date.";
  let title = next ? "Download" : "Check for updates";
  let command = next ? "updater.prepare" : "updater.check";
  if (update.phase === "unsupported") {
    detail = update.reason;
    title = command = null;
  } else if (update.phase === "checking") {
    detail = "Checking for updates…";
    title = "Checking…";
    command = null;
  } else if (update.phase === "preparing") {
    detail = steps[update.step] ?? "Preparing version " + next + "…";
    title = "Downloading…";
    command = null;
  } else if (update.phase === "ready") {
    detail = "Version " + next + " is ready.";
    title = "Restart to update";
    command = "updater.restart";
  } else if (update.phase === "restarting") {
    detail = "Restarting into version " + next + "…";
    title = "Restarting…";
    command = null;
  }
  if (failed && update.phase !== "restarting") {
    detail =
      "Version " +
      next +
      " didn’t start, so Unblock kept " +
      installed(update) +
      ". " +
      failed.reason;
  }
  const problem = error ?? update.error;
  if (problem) detail = problem;
  const control = title
    ? button({
        key: "about-update",
        title,
        compact: true,
        primary: command === "updater.restart",
        disabled: !command || !!pending,
        onPress: () => run(command),
      })
    : null;
  return item("Updates", detail, control, null, problem ? "status-danger" : undefined);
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
  let pending = null;
  let updateError = null;
  function reset() {
    license = null;
    copied = false;
    request = info = null;
    updateError = null;
  }
  function run(command) {
    updateError = null;
    pending = {
      key: host.invokeLocal(command, command === "updater.restart" ? { window: true } : {}),
      command,
    };
  }
  return {
    "settings.about": {
      appOnly: true,
      onHide: reset,
      disconnect() {
        reset();
        pending = null;
      },
      onShow({ connected }) {
        if (connected && !request && !info) request = host.kernelStatus();
      },
      receive(frame) {
        if (pending && frame.id === pending.key) {
          const { command } = pending;
          pending = null;
          if (frame.error || !frame.result) {
            updateError = rpc.reason(frame.error, "Couldn’t reach the updater. Try again.");
          } else if (command === "updater.restart") host.quit();
          return true;
        }
        if (!request || frame.id !== request) return false;
        request = null;
        info = frame.result ?? { failed: true };
        return true;
      },
      render({ kernelVersion, protocol, connected, extensionStates, page }) {
        app ??= appInfo();
        const os = { linux: "Linux", macos: "macOS", windows: "Windows" }[app.os] ?? app.os;
        const system = os + " · " + app.arch;
        const update = host.updates();
        const current = installed(update);
        const build = current
          ? (current.includes("-nightly") ? "Nightly" : "Stable") + " · " + system
          : app.version === "0.0.0"
            ? "Development build · " + system
            : system;
        const shown = current ?? app.version;
        const version = "Unblock " + shown + " (" + build + ")";
        const mcp = connected ? info?.mcp : null;
        const mcpStatus = mcp?.listening === undefined ? null : mcp.listening ? "Running" : "Down";
        const health = extensionHealth(extensionStates);
        const entries = page.entries.filter(
          ({ setting }) => setting.id !== "settings.updateTrack" || !update?.package,
        );
        const track = entries.find(({ setting }) => setting.id === "settings.updateTrack")?.setting;
        const details = [
          version,
          track && "Update track " + track.value,
          update?.available && "Available " + update.available.version,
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
            shown,
          ),
          update ? updateRow(update, pending, updateError, run) : null,
          ...entries.map(({ setting }) => host.settingRow(setting)),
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
                    options: notices.filter((notice) => !notice.os || notice.os === app.os),
                    value: license,
                    onChange: (key) => {
                      license = key;
                    },
                  }),
                ]),
                label(LICENSES[license] ?? "MIT License", "control", {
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
