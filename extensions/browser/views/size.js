const ui = require("./view");
const groups = require("./browser-devices");
const { box, row, label, iconButton, radius } = ui;

const BAR = 36;
/** What a page keeps clear of the edges of its panel, where the grips are. */
const MARGIN = { x: 22, y: 20 };
const WIDTH = { least: 240, most: 3840 };
const HEIGHT = { least: 240, most: 2160 };
const FIT = "fit";
const TYPED_MS = 500;

const devices = groups.flatMap(({ kind, devices: some }) =>
  some.map((device) => ({ ...device, kind })),
);
const deviceOf = (size) => devices.find(({ id }) => id === size.device);
const isTurned = (size) => !!size.device && deviceOf(size)?.width !== size.width;
const sizeOf = ({ id, kind, width, height }) => ({ device: id, kind, width, height });
const custom = (width, height) => ({ device: null, kind: "desktop", width, height });
const within = (length, { least, most }) => Math.max(least, Math.min(most, Math.round(length)));
const rotated = (size) => ({
  ...size,
  width: within(size.height, WIDTH),
  height: within(size.width, HEIGHT),
});

/** The size a page gets when someone asks for one without saying which. */
let last = sizeOf(devices.find(({ id }) => id === "iphone-16-pro"));

/** How much smaller a page of `size` is drawn to be seen whole in `room`. */
const fitted = (size, room) => Math.min(1, room.width / size.width, room.height / size.height);

const choices = [
  { value: FIT, title: "Fit the panel" },
  ...groups.flatMap(({ title, devices: some }) => [
    { heading: title },
    ...some.map(({ id, name, width, height }) => ({
      value: id,
      title: name,
      detail: width + " × " + height,
    })),
  ]),
];

/** The size of the page in one tab, which `live.resize` keeps. */
module.exports = function pageSize(id) {
  let open = false;
  /** What a drag has made of it so far. */
  let dragged = null;
  let typing;
  const typed = { text: null, from: null, version: 0 };

  const current = (live) => dragged?.size ?? live.tab?.size ?? null;

  function choose(live, size) {
    clearTimeout(typing);
    typed.text = null;
    dragged = null;
    if (size) last = size;
    live.resize(size);
  }

  function button(live) {
    if (live.tab?.size === undefined) return null;
    const size = current(live);
    return iconButton({
      key: "browser-size",
      title: "Page size",
      symbol: "phone",
      pressed: !!size,
      onPress: () => choose(live, size ? null : last),
    });
  }

  function typeIn(live, side, text) {
    typed.text = { ...typed.text, [side]: text };
    clearTimeout(typing);
    typing = setTimeout(() => take(live), TYPED_MS);
  }

  /** Uses what was typed if it is a size, and puts back what was there otherwise. */
  function take(live, entered = false) {
    clearTimeout(typing);
    const size = current(live);
    if (!typed.text || !size) return;
    const read = (side, { least, most }) => {
      const text = typed.text[side];
      const length = text === undefined ? size[side] : Number(text.trim() || NaN);
      return Number.isInteger(length) && length >= least && length <= most ? length : null;
    };
    const [width, height] = [read("width", WIDTH), read("height", HEIGHT)];
    if (width !== null && height !== null) {
      if (width !== size.width || height !== size.height) choose(live, custom(width, height));
      else typed.text = null;
    } else if (entered) {
      typed.text = null;
      typed.version++;
    }
  }

  function field(live, side, title) {
    const size = current(live);
    const length = String(size[side]);
    return ui.input({
      key: "browser-" + side + "-box",
      id: "browser-" + side + "-" + id,
      name: title,
      compact: true,
      mono: true,
      transient: true,
      keepText: true,
      w: 58,
      initial: length,
      value: length,
      valueVersion: typed.version,
      onChange: ({ text }) => typeIn(live, side, text),
      onSubmit: () => take(live, true),
    });
  }

  function bar(live, scale) {
    const size = current(live);
    const dimensions = size.width + "x" + size.height;
    if (typed.from !== dimensions) {
      typed.from = dimensions;
      typed.version++;
    }
    return row(
      {
        key: "browser-size-bar",
        w: "full",
        h: BAR,
        pl: 8,
        pr: 12,
        pb: 8,
        gap: 4,
        align: "center",
        shrink: false,
        enter: "none",
        exit: "none",
      },
      [
        ui.select({
          key: "browser-device",
          title: "Page size",
          compact: true,
          width: 232,
          align: "start",
          open,
          value: size.device,
          valueText: deviceOf(size)?.name ?? "Custom",
          options: choices,
          onOpen() {
            open = true;
          },
          onDismiss() {
            open = false;
          },
          onSelect: (picked) =>
            choose(
              live,
              picked === FIT ? null : sizeOf(devices.find((each) => each.id === picked)),
            ),
        }),
        field(live, "width", "Width"),
        label("×", "meta", { color: "text-weaker" }),
        field(live, "height", "Height"),
        iconButton({
          key: "browser-rotate",
          title: "Rotate",
          symbol: "rotate",
          onPress: () => choose(live, rotated(size)),
        }),
        box({ grow: 1 }),
        scale < 1
          ? label(Math.round(scale * 100) + "%", "meta", { color: "text-weaker", tabular: true })
          : null,
      ],
    );
  }

  /** Where the page is in a room of `width` and `height`, and how much smaller it is drawn. */
  function place(live, width, height) {
    const size = current(live);
    if (!size) return { left: 0, top: 0, width, height, scale: 1, size: null };
    const room = {
      width: Math.max(1, width - 2 * MARGIN.x),
      height: Math.max(1, height - 2 * MARGIN.y),
    };
    const fits = fitted(size, room);
    const scale = dragged ? Math.min(dragged.scale, fits) : fits;
    return {
      size,
      scale,
      width: size.width * scale,
      height: size.height * scale,
      left: Math.round((width - size.width * scale) / 2),
      top: Math.round((height - size.height * scale) / 2),
    };
  }

  /** What a person drags to give the page another size. It stays in the middle. */
  function grips(live, at) {
    if (!at.size) return [];
    const onMove = ({ phase, x, y }, across, down) => {
      dragged ??= { from: at.size, scale: at.scale, size: at.size };
      const { from, scale } = dragged;
      if (phase === "cancel") {
        dragged = null;
        return;
      }
      dragged.size = custom(
        across ? within(from.width + (2 * x) / scale, WIDTH) : from.width,
        down ? within(from.height + (2 * y) / scale, HEIGHT) : from.height,
      );
      if (phase === "drop") choose(live, dragged.size);
    };
    const grip = (name, title, direction, pin, size, mark) =>
      ui.dragGrip(
        {
          direction,
          onMove: (move) => onMove(move, direction !== "y", direction !== "x"),
        },
        [
          row(
            {
              key: "browser-grip-" + name,
              label: title,
              pin,
              ...size,
              center: true,
              hoverGroup: true,
            },
            [
              box({ ...mark, fill: "border-base", radius: radius.xs }, [
                box({
                  pin: { left: 0, right: 0, top: 0, bottom: 0 },
                  fill: "icon-weak",
                  radius: radius.xs,
                  revealOnHover: true,
                  hoverTransition: 0.15,
                }),
              ]),
            ],
          ),
        ],
      );
    const right = at.left + at.width;
    const bottom = at.top + at.height;
    return [
      grip(
        "width",
        "Resize width",
        "x",
        { left: right, top: at.top },
        { w: 16, h: at.height },
        { w: 4, h: 32 },
      ),
      grip(
        "height",
        "Resize height",
        "y",
        { left: at.left, top: bottom },
        { w: at.width, h: 16 },
        { w: 32, h: 4 },
      ),
      grip(
        "both",
        "Resize page",
        "down",
        { left: right, top: bottom },
        { w: 16, h: 16 },
        { w: 8, h: 8 },
      ),
    ];
  }

  return { button, bar, place, grips, current };
};
Object.assign(module.exports, { BAR, isTurned, fitted });
