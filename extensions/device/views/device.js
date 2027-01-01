const ui = require("./view");
const { box, col, row, icon, iconButton, label, radius } = ui;

const GAP = 16;
const LIST_PAD = 8;
const ROW_PAD = GAP - LIST_PAD;
/** What the phone fills of its 16px icon, so its edge is under the heading's first letter. */
const PHONE_WIDTH = 9;

const keyOf = (device) => (device.machine ?? "") + "/" + device.deviceId;

/** Where a device is, as its group and the picker call it: its pool, or the machine that runs it. */
function placeOf({ called, here }, { machine, source }) {
  const runsOn = machine ? called(machine) : here;
  if (!source?.pool) return runsOn;
  return machine ? source.title + " · " + runsOn : source.title;
}

/** The devices of each place, the pools after the machines. */
function byPlace(listed) {
  const places = new Map();
  for (const device of listed.devices) {
    const { machine = "", source } = device;
    const pool = source?.pool ? source.id : "";
    const key = machine + "/" + pool;
    const place = places.get(key) ?? { key, pool, title: placeOf(listed, device), devices: [] };
    place.devices.push(device);
    places.set(key, place);
  }
  const all = [...places.values()];
  return [...all.filter(({ pool }) => !pool), ...all.filter(({ pool }) => pool)];
}

const FAMILY = { ios: "iOS Simulators", android: "Android Emulators" };

/** What would add devices, one line for each: what is missing here, and machines that keep theirs. */
function howToAdd({ called, here, missing, problems, away, limited }) {
  return [
    ...missing.map(
      ({ platform, needs }) =>
        FAMILY[platform] + " need " + needs + (needs === "a Mac" ? "." : " on " + here + "."),
    ),
    ...problems,
    ...limited.map(
      (machine) => "Link " + called(machine) + " with full access to use its devices.",
    ),
    ...away.filter(Boolean).map((machine) => "Can’t reach " + called(machine) + "."),
  ];
}

function startButton(key, onPress) {
  return ui.iconTextButton({
    key,
    title: "Start",
    symbol: "play",
    primary: true,
    compact: true,
    onPress,
  });
}

function deviceRow(input, device) {
  const { device: session } = input;
  const busy = device.state === "starting";
  const on = device.state === "on";
  const open = () => session.open(device);
  return row(
    {
      key: "device-row-" + keyOf(device),
      label: (on ? "Open " : busy ? "Starting " : "") + device.name,
      ...(on && {
        role: "button",
        focusable: true,
        hover: "surface-hover",
        press: "surface-press",
        onPress: open,
      }),
      w: "full",
      h: 40,
      px: ROW_PAD,
      gap: 10,
      align: "center",
      radius: radius.lg,
    },
    [
      row({ w: PHONE_WIDTH, center: true, shrink: false }, [
        icon("phone", on ? "icon-strong" : "icon-base", 16),
      ]),
      row({ grow: 1, minW: 0, gap: 8, align: "center" }, [
        label(device.name, "control", { minW: 0, truncate: true, color: "text-strong" }),
        device.source && !device.source.pool
          ? label(device.source.title, "control", { shrink: false, color: "text-weaker" })
          : null,
      ]),
      busy
        ? ui.elapsed("device-elapsed-" + keyOf(device), session.startedAt(device), "meta")
        : on
          ? box({ w: 7, h: 7, radius: 3.5, fill: "status-success", shrink: false })
          : startButton("device-start-" + keyOf(device), open),
    ],
  );
}

/** Every device to pick from, under the machine or pool it is in. */
function chooser(input) {
  const { listed, setUpMachine } = input.device;
  if (!listed) return box({ grow: 1 });
  if (!listed.devices.length) {
    return ui.emptyState({
      symbol: "phone",
      title: "No devices",
      detail:
        howToAdd(listed).join("\n") ||
        "Create an emulator in Android Studio on " + listed.here + ".",
      action: ui.button({
        key: "device-set-up-machine",
        title: "Set up machine",
        onPress: setUpMachine,
      }),
    });
  }
  const notes = howToAdd({ ...listed, missing: [] }).join("\n");
  return col(
    {
      key: "device-chooser",
      w: "full",
      grow: 1,
      minH: 0,
      scrollY: true,
      pad: LIST_PAD,
      gap: 16,
    },
    [
      ...byPlace(listed).map(({ key, title, devices }) =>
        col({ key: "device-place-" + key, w: "full", gap: 2 }, [
          row({ px: ROW_PAD, h: 28, align: "center" }, [
            label(title, "control", { grow: 1, minW: 0, truncate: true, color: "text-weak" }),
          ]),
          ...devices.map((device) => deviceRow(input, device)),
        ]),
      ),
      notes
        ? label(notes, "meta", { w: "full", px: ROW_PAD, wrap: true, color: "text-weak" })
        : null,
    ],
  );
}

function picker(input, device) {
  const { device: session } = input;
  const all = session.listed?.devices ?? [];
  const clashes = (each) => all.filter(({ name }) => name === each.name).length > 1;
  const full = (each) =>
    each.machine || each.source?.pool || clashes(each)
      ? each.name + " · " + placeOf(session.listed, each)
      : each.name;
  return ui.select({
    key: "device-select",
    menuKey: "device-menu",
    title: "Device",
    symbol: "phone",
    valueText: clashes(device) ? full(device) : device.name,
    compact: true,
    align: "start",
    width: 260,
    open: session.menu,
    value: keyOf(device),
    options: all.map((each) => ({
      value: keyOf(each),
      title: full(each),
    })),
    onOpen: () => session.setMenu(!session.menu),
    onDismiss: () => session.setMenu(false),
    onSelect: (value) => {
      session.setMenu(false);
      session.open(all.find((each) => keyOf(each) === value));
    },
  });
}

function control(key, title, symbol, onPress) {
  return row({ opacity: onPress ? 1 : 0.5 }, [
    iconButton({ key: "device-" + key, title, symbol, onPress }),
  ]);
}

function controls(input, device) {
  const { device: session } = input;
  const reached = !session.listed.away.includes(device.machine ?? "");
  const on = reached && device.state === "on";
  // A pool can keep someone waiting for minutes, and gives up on what is turned off meanwhile.
  const stoppable = on || (reached && device.state === "starting" && device.source?.pool);
  const press = (key) =>
    on && session.status === "live" ? () => session.key(device, key) : undefined;
  return ui.toolbar([
    picker(input, device),
    box({ grow: 1 }),
    ui.toolbarActions([
      device.platform === "android" ? control("back", "Back", "left", press("back")) : null,
      control("home", "Home", "home", press("home")),
      control("recents", "Recent apps", "recents", press("recents")),
      device.kind === "phone" && !device.source?.pool
        ? null
        : control(
            "power",
            (device.source?.pool ? "Give back " : "Turn off ") + device.name,
            "power",
            stoppable ? () => session.stop(device) : undefined,
          ),
    ]),
  ]);
}

/** The line above the screen, kept free so that nothing moves when it has something to say. */
const LINE = 36;

/** The largest size with the screen's proportions that fits the pane below that line. */
function fitted(size, width, height) {
  const scale = Math.min((width - 2 * GAP) / size.width, (height - LINE - GAP) / size.height);
  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
}

function screen(input, device) {
  const { device: session, width, height } = input;
  const available = { width: Math.max(200, width), height: Math.max(200, height - 44 - 1) };
  const size = session.size ?? { width: 1080, height: 2400 };
  const shown = fitted(size, available.width, available.height);
  const corner = Math.round(Math.min(shown.width, shown.height) * 0.06);
  const target = { deviceId: device.deviceId };
  // The picture knows first that its machine is back.
  const unreachable =
    session.status !== "live" && session.listed.away.includes(device.machine ?? "");
  const away = unreachable || session.status === "away" || session.status === "failed";
  const starting = device.state !== "on";
  const { decoder, decoderError } = session;
  const card = (title, detail, action) =>
    col({ pin: { left: 0, right: 0, top: 0, bottom: 0 }, center: true, px: 16 }, [
      col(
        {
          key: "device-notice",
          fill: "surface-floating",
          shadow: "floating",
          radius: radius.panel,
          pad: 16,
          gap: 12,
          align: "center",
          maxW: 320,
        },
        [
          label(title, "card", { color: "text-strong", wrap: true, textAlign: "center" }),
          detail
            ? label(detail, "control", { color: "text-weak", wrap: true, textAlign: "center" })
            : null,
          action,
        ],
      ),
    ]);
  const waiting = (title, since) =>
    col({ pin: { left: 0, right: 0, top: 0, bottom: 0 }, center: true, gap: 8 }, [
      label(title, "control", { color: "text-weak" }),
      since ? ui.elapsed("device-starting", since, "meta") : null,
    ]);
  const picture = () => {
    if (starting) return [waiting("Starting", session.startedAt(device))];
    if (decoder === "off" || decoderError) return [];
    if (decoder !== "ready") return [waiting("Downloading the video decoder")];
    return [
      session.size || away ? null : waiting("Starting", session.startedAt(device)),
      ui.videoSurface({
        id: session.surface,
        label: device.name + " screen",
        stream: session.at(device, "machines.watch", "stream", "device.screen", target),
        send: session.at(device, "machines.call", "command", "device.input", target),
        width: shown.width,
        height: shown.height,
        radius: corner,
        onState: session.report,
      }),
    ];
  };
  const notice = () => {
    if (starting) return null;
    if (decoder === "off")
      return card(
        "The video decoder is off",
        null,
        ui.button({
          key: "device-settings",
          title: "Open Settings",
          onPress: session.openSettings,
        }),
      );
    if (decoderError)
      return card(
        "No picture yet",
        decoderError,
        ui.button({ key: "device-decoder", title: "Try again", onPress: session.getDecoder }),
      );
    if (!away) return null;
    return card(
      unreachable && device.machine
        ? "Can’t reach " + session.listed.called(device.machine)
        : "Lost the picture",
      session.error,
    );
  };
  const lost = notice();
  return col({ w: "full", grow: 1, minH: 0, align: "center", key: "device-stage" }, [
    row(
      {
        key: "device-line",
        w: "full",
        h: LINE,
        px: GAP,
        gap: 6,
        shrink: false,
        align: "center",
        justify: "center",
      },
      device.agentActing && !lost
        ? [
            icon("agent", "text-interactive", 16),
            label("Agent in control", "control", { weight: 500, color: "text-interactive" }),
          ]
        : [],
    ),
    box(
      {
        key: "device-frame",
        w: shown.width,
        h: shown.height,
        radius: corner,
        fill: "surface-1",
        shadow: "raised",
        opacity: away ? 0.4 : 1,
      },
      picture(),
    ),
    lost,
  ]);
}

/** What went wrong with the last thing asked of the device, unless the screen already says so. */
function problem({ device: session, width }, device) {
  const told = device.state === "on" && (session.status === "away" || session.status === "failed");
  const toasts =
    session.error && !told
      ? [
          {
            key: "device-error",
            tone: "error",
            message: session.error,
            dismiss: session.clearError,
          },
        ]
      : [];
  return ui.toaster(toasts, { page: { x: 0, width } });
}

function off(input, device) {
  return ui.emptyState({
    symbol: "phone",
    title: device.name + " is off",
    action: startButton("device-start", () => input.device.open(device)),
  });
}

module.exports = (input) => {
  const { current } = input.device;
  if (!current) return col({ key: "device-view", w: "full", grow: 1, minH: 0 }, [chooser(input)]);
  return col({ key: "device-view", w: "full", grow: 1, minH: 0 }, [
    controls(input, current),
    current.state === "off" ? off(input, current) : screen(input, current),
    problem(input, current),
  ]);
};
