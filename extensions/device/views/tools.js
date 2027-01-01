const ui = require("./view");
const { clock } = require("./time");
const { box, button, col, label, row } = ui;

const WIDTH = 300;
const PAD = 16;

const APPEARANCES = [
  { key: "light", title: "Light" },
  { key: "dark", title: "Dark" },
];
const GLASS = [
  { key: "clear", title: "Clear" },
  { key: "tinted", title: "Tinted" },
];
const TEXT_SIZES = [
  { value: "extra-small", title: "Extra small" },
  { value: "small", title: "Small" },
  { value: "medium", title: "Medium" },
  { value: "large", title: "Large" },
  { value: "extra-large", title: "Extra large" },
  { value: "extra-extra-large", title: "2× extra large" },
  { value: "extra-extra-extra-large", title: "3× extra large" },
  { value: "accessibility-medium", title: "Accessibility medium" },
  { value: "accessibility-large", title: "Accessibility large" },
  { value: "accessibility-extra-large", title: "Accessibility extra large" },
  { value: "accessibility-extra-extra-large", title: "Accessibility 2× extra large" },
  { value: "accessibility-extra-extra-extra-large", title: "Accessibility 3× extra large" },
];
const FILTERS = [
  { value: "none", title: "None" },
  { value: "grayscale", title: "Grayscale" },
  { value: "red-green", title: "Red/Green" },
  { value: "green-red", title: "Green/Red" },
  { value: "blue-yellow", title: "Blue/Yellow" },
];
const CITIES = [
  { value: "san-francisco", title: "San Francisco", latitude: 37.7749, longitude: -122.4194 },
  { value: "sao-paulo", title: "São Paulo", latitude: -23.5505, longitude: -46.6333 },
  { value: "london", title: "London", latitude: 51.5072, longitude: -0.1276 },
  { value: "tokyo", title: "Tokyo", latitude: 35.6764, longitude: 139.65 },
];
const PERMISSIONS = [
  { value: "camera", title: "Camera" },
  { value: "microphone", title: "Microphone" },
  { value: "photos", title: "Photos" },
  { value: "contacts", title: "Contacts" },
  { value: "calendar", title: "Calendar" },
  { value: "location", title: "Location" },
  { value: "motion", title: "Motion" },
];
/** What each system calls its settings, and what it has of each. */
const SYSTEMS = {
  ios: {
    text: ["Text size", TEXT_SIZES],
    switches: [
      ["reduceMotion", "Reduce Motion"],
      ["increaseContrast", "Increase Contrast"],
      ["reduceTransparency", "Reduce Transparency"],
      ["showBorders", "Show Borders"],
      ["voiceOver", "VoiceOver"],
    ],
    permissions: [
      ...PERMISSIONS,
      { value: "reminders", title: "Reminders" },
      { value: "media-library", title: "Media library" },
      { value: "siri", title: "Siri" },
    ],
    pushes: true,
    filter: "Color filter",
    lacks: [],
  },
  android: {
    text: [
      "Font size",
      [
        { value: "small", title: "85%" },
        { value: "large", title: "100%" },
        { value: "extra-large", title: "115%" },
        { value: "extra-extra-large", title: "130%" },
        { value: "extra-extra-extra-large", title: "150%" },
        { value: "accessibility-medium", title: "180%" },
        { value: "accessibility-large", title: "200%" },
      ],
    ],
    switches: [
      ["reduceMotion", "Remove animations"],
      ["increaseContrast", "High contrast text"],
      ["voiceOver", "TalkBack"],
    ],
    permissions: [
      ...PERMISSIONS,
      { value: "media-library", title: "Music and audio" },
      { value: "notifications", title: "Notifications" },
    ],
    pushes: false,
    filter: "Color correction",
    lacks: ["liquidGlass"],
  },
};

const section = (title, children) =>
  col({ key: "device-tools-" + title, w: "full", gap: 4, shrink: false }, [
    ui.sectionHeading({ title }),
    ...children,
  ]);

const line = (title, control) =>
  row({ w: "full", h: 36, gap: 12, align: "center", shrink: false }, [
    label(title, "control", { grow: 1, minW: 0, truncate: true, color: "text-strong" }),
    control,
  ]);

const fields = (children) =>
  row({ w: "full", h: 36, gap: 8, align: "center", shrink: false }, children);

const degrees = (text, most) => {
  const value = Number(text.trim().replace(",", "."));
  return text.trim() && Math.abs(value) <= most ? value : null;
};

/** Its fields, selects and switches, for the device `model` is about. */
function tools(model, width) {
  const { item, form, set, adjust, launch, close } = model;
  const { app, settings, activity } = item ?? {};
  const system = SYSTEMS[model.platform];
  const has = (name) => (item ? settings[name] !== undefined : !system.lacks.includes(name));

  const choose = (name, title, options, value, onSelect, rest = {}) =>
    ui.select({
      key: "device-" + name,
      title,
      compact: true,
      width: 240,
      value,
      options,
      open: form.menu === name,
      onOpen: () => (form.menu = name),
      onDismiss: () => (form.menu = null),
      onSelect,
      ...rest,
    });
  const picked = (name, title, options) =>
    has(name)
      ? line(
          title,
          choose(name, title, options, settings?.[name], (value) => set(name, value), {
            disabled: !item,
          }),
        )
      : null;
  const either = (name, title, options) =>
    has(name)
      ? line(
          title,
          box({ shrink: false, opacity: item ? 1 : 0.5 }, [
            ui.segments(
              options,
              settings?.[name],
              (value) => item && set(name, value),
              "device-" + name,
              true,
            ),
          ]),
        )
      : null;
  const toggle = (name, title, checked, onPress) =>
    line(
      title,
      ui.settingsSwitch({
        key: "device-" + name,
        title,
        checked: !!checked,
        disabled: !item,
        compact: true,
        onPress,
      }),
    );

  const field = (name, placeholder, rest) =>
    ui.input({
      id: "device-" + name,
      name: placeholder,
      placeholder,
      compact: true,
      grow: 1,
      minW: 0,
      transient: true,
      ...rest,
    });
  const send = (name, title, disabled = false) =>
    ui.submitField({ field: "device-" + name }, [
      button({ key: "device-" + name + "-send", title, compact: true, disabled }),
    ]);
  const ask = (name, placeholder, title, onText, disabled) => {
    const submit = ({ text }) => text.trim() && onText(text.trim());
    return fields([
      field(name, placeholder, { onSubmit: disabled ? undefined : submit }),
      disabled
        ? button({ key: "device-" + name + "-send", title, compact: true, disabled })
        : send(name, title),
    ]);
  };

  const place = (at) => adjust({ do: "locate", at });
  const fill = (latitude, longitude, city) => {
    Object.assign(form, { latitude, longitude, city });
    form.version += 1;
  };
  const latitude = degrees(form.latitude, 90);
  const longitude = degrees(form.longitude, 180);
  const placeable = latitude !== null && longitude !== null;
  const coordinate = (name, title) =>
    field(name, title, {
      keepText: true,
      initial: form[name],
      value: form[name],
      valueVersion: form.version,
      onChange: ({ text }) => {
        form[name] = text;
        form.city = null;
      },
      onSubmit: () => placeable && place({ latitude, longitude }),
    });

  const permit = (access, title, quiet) =>
    button({
      key: "device-permission-" + access,
      title,
      compact: true,
      quiet,
      disabled: !app,
      onPress: () => adjust({ do: "permit", app, permission: form.permission, access }),
    });

  const [first, ...rest] = [
    section("App", [
      line(
        "Foreground",
        label(app ?? "None", "control", {
          minW: 0,
          maxW: 180,
          truncate: true,
          ...(app ? {} : { color: "text-weaker" }),
        }),
      ),
      ask("url", "https:// or myapp://", "Open", launch),
      ask("bundle", "com.example.app", "Launch", launch),
    ]),
    section("Display", [
      either("appearance", "Appearance", APPEARANCES),
      picked("textSize", ...system.text),
      either("liquidGlass", "Liquid Glass", GLASS),
      picked("colorFilter", system.filter, FILTERS),
    ]),
    section("Accessibility", [
      ...system.switches.map(([name, title]) =>
        has(name) ? toggle(name, title, settings?.[name], () => set(name, !settings[name])) : null,
      ),
      toggle("elements", "Element frames", model.outlined, model.outline),
    ]),
    section("Location", [
      line(
        "City",
        choose(
          "city",
          "City",
          CITIES,
          form.city,
          (_, city) => {
            fill(String(city.latitude), String(city.longitude), city.value);
            place({ latitude: city.latitude, longitude: city.longitude });
          },
          form.city ? {} : { valueText: "Choose", valueColor: "text-weak" },
        ),
      ),
      fields([
        coordinate("latitude", "Latitude"),
        coordinate("longitude", "Longitude"),
        button({
          key: "device-location-set",
          title: "Set",
          compact: true,
          disabled: !placeable,
          onPress: () => place({ latitude, longitude }),
        }),
      ]),
      fields([
        button({
          key: "device-location-clear",
          title: "Clear location",
          compact: true,
          onPress: () => {
            fill("", "", null);
            place(null);
          },
        }),
      ]),
    ]),
    section("Permissions", [
      line(
        "Permission",
        choose(
          "permission",
          "Permission",
          system.permissions,
          form.permission,
          (value) => (form.permission = value),
        ),
      ),
      fields([
        permit("grant", "Grant"),
        permit("revoke", "Revoke"),
        permit("reset", "Reset", true),
      ]),
    ]),
    system.pushes
      ? section("Push notification", [
          ask("push", "Alert text", "Send", (text) => adjust({ do: "notify", app, text }), !app),
        ])
      : null,
    activity?.length
      ? section(
          "Event log",
          activity.map(({ at, what }, index) =>
            row({ key: at + index, w: "full", gap: 8, py: 3, shrink: false }, [
              label(clock(new Date(at)), "meta", { shrink: false, tabular: true }),
              ui.wrapAnywhere({}, [
                label(what, "meta", { grow: 1, minW: 0, wrap: true, color: "text-strong" }),
              ]),
            ]),
          ),
        )
      : null,
  ];

  return col(
    {
      key: "device-tools-panel",
      role: "group",
      label: "Tools",
      pin: { right: 0, top: 0, bottom: 0 },
      w: Math.min(WIDTH, width),
      fill: "bg-base",
      shadow: "floating",
      enter: "slide-left:" + WIDTH + " spring:0.26",
      exit: "slide-right:" + WIDTH + " spring:0.2",
    },
    [
      col(
        {
          key: "device-tools-list",
          w: "full",
          grow: 1,
          minH: 0,
          scrollY: true,
          px: PAD,
          pt: 8,
          pb: PAD,
          gap: 20,
        },
        [ui.shortcuts({ keys: ["escape"], onPress: close }, [first]), ...rest],
      ),
    ],
  );
}

module.exports = { tools, WIDTH };
