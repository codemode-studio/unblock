const ui = require("./view");
const { tools, WIDTH: TOOLS_WIDTH } = require("./device-tools");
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

/** The system fits beside the name only from this width. */
const SYSTEM_FROM = 480;

function picker(input, device) {
  const { device: session } = input;
  const all = session.listed?.devices ?? [];
  const clashes = (each) => all.filter(({ name }) => name === each.name).length > 1;
  const full = (each) =>
    each.machine || each.source?.pool || clashes(each)
      ? each.name + " · " + placeOf(session.listed, each)
      : each.name;
  const { system = "" } = device;
  const name = clashes(device) ? full(device) : device.name;
  const told = system && input.width >= SYSTEM_FROM && !name.includes(system);
  return ui.select({
    key: "device-select",
    menuKey: "device-menu",
    title: "Device",
    symbol: "phone",
    valueText: told ? name + " · " + system : name,
    compact: true,
    shrink: true,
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

function control(key, title, symbol, onPress, pressed) {
  return row({ opacity: onPress ? 1 : 0.5, shrink: false }, [
    iconButton({ key: "device-" + key, title, symbol, onPress, pressed }),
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
  const can = (what) => device.can?.includes(what);
  const canTurnOff = device.kind !== "phone" || device.source?.pool;
  return ui.toolbar([
    row({ grow: 1, minW: 0 }, [picker(input, device)]),
    ui.toolbarActions([
      device.platform === "android" ? control("back", "Back", "left", press("back")) : null,
      control("home", "Home", "home", press("home")),
      control("recents", "App switcher", "recents", press("recents")),
      can("rotate") ? control("rotate", "Rotate", "rotate", press("rotate")) : null,
      can("lock") ? control("lock", "Lock", "lock", press("lock")) : null,
      control("show-frame", "Device frame", "frame", session.toggleFrame, session.showFrame),
      can("tools")
        ? control(
            "tools",
            "Tools",
            "tools",
            on ? session.toggleTools : undefined,
            session.toolsOpen,
          )
        : null,
      canTurnOff ? row({ h: 16, px: 4, shrink: false }, [ui.divider({ vertical: true })]) : null,
      canTurnOff
        ? control(
            "power",
            (device.source?.pool ? "Give back " : "Turn off ") + device.name,
            "power",
            stoppable ? () => session.stop(device) : undefined,
          )
        : null,
    ]),
  ]);
}

/** The line above the screen, kept free so that nothing moves when it has something to say. */
const LINE = 36;

/** How wide a drawn frame is around the screen, and how round that screen, for its shorter side. */
const DRAWN = { edge: 0.035, roundness: 0.11 };
const BARE_ROUNDNESS = 0.06;
/** How far the picture runs under Apple's frame, and how round it is there, so no edge shows. */
const UNDER = { edge: 2, roundness: 0.8 };

/** The device around a picture of `size`: its whole size, and where its screen is. */
function bodyOf({ frame, showFrame }, size) {
  if (frame) {
    const { png: _art, ...body } = frame;
    return {
      ...body,
      under: UNDER.edge,
      screen: { ...body.screen, radius: body.screen.radius * UNDER.roundness },
    };
  }
  const side = Math.min(size.width, size.height);
  const edge = showFrame ? side * DRAWN.edge : 0;
  return {
    width: size.width + 2 * edge,
    height: size.height + 2 * edge,
    edge,
    screen: {
      x: edge,
      y: edge,
      ...size,
      radius: side * (showFrame ? DRAWN.roundness : BARE_ROUNDNESS),
    },
  };
}

/** The device as large as fits the pane below that line, and the room it takes there. */
function fitted(body, size, turned, width, height) {
  const long = turned ? { width: body.height, height: body.width } : body;
  const scale = Math.min((width - 2 * GAP) / long.width, (height - LINE - GAP) / long.height);
  const at = (points) => Math.round(points * scale);
  const { under = 0, screen: hole } = body;
  const across = at(hole.x + hole.width) - at(hole.x) + 2 * under;
  const down = (across * size.height) / size.width;
  return {
    room: { width: at(long.width), height: at(long.height) },
    width: at(body.width),
    height: at(body.height),
    edge: at(body.edge ?? 0),
    screen: {
      x: at(hole.x) - under,
      y: (hole.y + hole.height / 2) * scale - down / 2,
      width: across,
      height: down,
      radius: at(hole.radius),
    },
  };
}

const FILLS = { left: 0, right: 0, top: 0, bottom: 0 };

/** The device itself, with `picture` on its screen and `outlines` around what is in it. */
function phone({ frame, showFrame }, shown, picture, outlines) {
  const { width, height, edge, screen: hole } = shown;
  return box({ key: "device-body", w: width, h: height, shrink: false }, [
    showFrame && frame === false
      ? box({
          key: "device-drawn-frame",
          pin: FILLS,
          radius: hole.radius + edge,
          fill: "surface-3",
          border: "border-strong",
          borderWidth: 1,
          shadow: "raised",
        })
      : null,
    box(
      {
        key: "device-frame",
        pin: { left: hole.x, top: hole.y },
        w: hole.width,
        h: hole.height,
        radius: hole.radius,
        fill: "surface-1",
        shadow: showFrame ? undefined : "raised",
      },
      picture,
    ),
    frame
      ? box({ key: "device-frame-art", pin: FILLS }, [
          ui.image(
            { src: "data:image/png;base64," + frame.png, maxW: width, maxH: height, cover: true },
            [box({ w: width, h: height })],
          ),
        ])
      : null,
    ...outlines.map((area, index) =>
      box({
        key: "device-element-" + index,
        pin: { left: hole.x + area.x * hole.width, top: hole.y + area.y * hole.height },
        w: area.width * hole.width,
        h: area.height * hole.height,
        border: "accent",
        borderWidth: 1,
      }),
    ),
  ]);
}

/** Tools slides over the device, or beside it when this much is left for that. */
const BESIDE_FROM = 320;

function screen(input, device) {
  const { device: session, width, height } = input;
  const beside = session.toolsOpen && width - TOOLS_WIDTH >= BESIDE_FROM ? TOOLS_WIDTH : 0;
  const available = {
    width: Math.max(200, width - beside),
    height: Math.max(200, height - 44 - 1),
  };
  const size = session.size ?? session.frame?.screen ?? { width: 1080, height: 2400 };
  const turned = !!device.turned;
  const shown = fitted(bodyOf(session, size), size, turned, available.width, available.height);
  const target = { deviceId: device.deviceId };
  // The picture knows first that its machine is back.
  const unreachable =
    session.status !== "live" && session.listed.away.includes(device.machine ?? "");
  const away = unreachable || session.status === "away" || session.status === "failed";
  const starting = device.state !== "on";
  const { decoder, decoderError } = session;
  const card = (title, detail, action) =>
    col({ pin: FILLS, center: true, px: 16 }, [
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
    col({ pin: FILLS, center: true, gap: 8 }, [
      label(title, "control", { color: "text-weak" }),
      since ? ui.elapsed("device-starting", since, "meta") : null,
    ]);
  const still = () => {
    if (starting) return waiting("Starting", session.startedAt(device));
    if (decoder === "off" || decoderError) return null;
    if (decoder !== "ready") return waiting("Downloading the video decoder");
    return session.size || away ? null : waiting("Starting", session.startedAt(device));
  };
  const picture =
    starting || decoderError || decoder !== "ready"
      ? []
      : [
          ui.videoSurface({
            id: session.surface,
            label: device.name + " screen",
            stream: session.at(device, "machines.watch", "stream", "device.screen", target),
            send: session.at(device, "machines.call", "command", "device.input", target),
            width: shown.screen.width,
            height: shown.screen.height,
            radius: shown.screen.radius,
            onState: session.report,
          }),
        ];
  const outlines = session.tools?.outlined ? (session.tools.item?.elements ?? []) : [];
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
  return col({ w: "full", grow: 1, minH: 0, align: "center", clip: true, key: "device-stage" }, [
    row(
      {
        key: "device-line",
        w: "full",
        h: LINE,
        pl: GAP,
        pr: GAP + beside,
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
    col({ w: "full", grow: 1, minH: 0, pr: beside, pb: GAP, center: true }, [
      box(
        {
          key: "device-room",
          w: shown.room.width,
          h: shown.room.height,
          shrink: false,
          opacity: away ? 0.4 : 1,
        },
        [
          box(
            {
              pin: {
                left: (shown.room.width - shown.width) / 2,
                top: (shown.room.height - shown.height) / 2,
              },
            },
            [ui.turn({ degrees: turned ? -90 : 0 }, [phone(session, shown, picture, outlines)])],
          ),
          still(),
        ],
      ),
    ]),
    lost,
    session.toolsOpen ? tools(session.tools, width) : null,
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
