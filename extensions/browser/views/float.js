const ui = require("./view");
const browser = require("./browser");
const { box, col, row, icon, label, iconButton, radius } = ui;

const MARGIN = 12;
/** How wide a page is drawn, or how tall by `TALL` when that comes first. */
const SIZE = { least: 180, most: 560 };
const TALL = 1.1;
const UNSEEN = { width: 1280, height: 800 };
/** How many seconds further than where it was let go of it would have gone. */
const MOMENTUM = 0.18;

/** Where a person left the page that floats, which the next one takes. */
let place = { corner: "top-right", size: 320 };
let restored = false;

function restore(saved) {
  if (restored || !saved) return;
  restored = true;
  if (corners.includes(saved.corner)) place.corner = saved.corner;
  if (saved.size >= SIZE.least && saved.size <= SIZE.most) place.size = saved.size;
}

const corners = ["top-left", "top-right", "bottom-left", "bottom-right"];
const sides = (corner) => corner.split("-");
const clamp = (value, least, most) => Math.max(least, Math.min(most, value));

/** How large `page` is drawn at `size`, in an area that leaves `room` for it. */
function drawn(page, size, room) {
  const scale = Math.min(
    1,
    size / page.width,
    (size * TALL) / page.height,
    room.width / page.width,
    room.height / page.height,
  );
  return { scale, width: page.width * scale, height: page.height * scale };
}

/** The page of one Browser tab, drawn small over the thread it belongs to. */
module.exports = function float({ threadId, tabId, machine, place: saved }, call, interrupt) {
  restore(saved);
  let stream = call("stream.subscribe", "browser.tabs", { threadId });
  const key = threadId + "-" + tabId;
  let entry = browser.known.get(key) ?? null;
  let told = {};
  let resized = null;

  function receive(frame) {
    if (!stream || frame.id !== stream) return false;
    if (!frame.chunk) {
      stream = null;
      return true;
    }
    for (const { item } of frame.result) {
      if (item.type === "snapshot") entry = item.tabs.find((each) => each.tabId === tabId) ?? null;
      else if (item.type === "updated" && item.tab.tabId === tabId) entry = item.tab;
      else if (item.type === "closed" && item.tabId === tabId) entry = null;
    }
    if (entry) browser.known.set(key, entry);
    return true;
  }

  function resizing({ phase, x, y }, at, keep) {
    resized ??= { from: at, size: place.size };
    const [vertical, horizontal] = sides(place.corner);
    const { from, size } = resized;
    const wider = (horizontal === "left" ? x : -x) / from.width;
    const taller = (vertical === "top" ? y : -y) / from.height;
    const by = 1 + (Math.abs(wider) > Math.abs(taller) ? wider : taller);
    const next = phase === "cancel" ? size : clamp(Math.round(size * by), SIZE.least, SIZE.most);
    place = { ...place, size: next };
    if (phase === "move") return;
    resized = null;
    keep(place);
  }

  function render({ area, floor, keep, open, close }) {
    const room = { width: area.width - 2 * MARGIN, height: floor - 2 * MARGIN };
    if (!entry?.url || room.width < SIZE.least || room.height < SIZE.least / 2) return null;
    const page = entry.size ?? browser.laid(threadId, entry.tabId) ?? UNSEEN;
    const at = drawn(page, place.size, room);
    const [vertical, horizontal] = sides(place.corner);
    const x = horizontal === "left" ? MARGIN : area.width - MARGIN - at.width;
    const y = vertical === "top" ? MARGIN : floor - MARGIN - at.height;
    const title = told.title || entry.title || entry.url.replace(/^[a-z]+:\/\//i, "").split("/")[0];
    const fills = { left: 0, right: 0, top: 0, bottom: 0 };
    const unseen = told.shown === false || told.failure || told.refused || told.elsewhere;
    const asks = told.dialog || told.auth || told.permission;
    return ui.floatingBox(
      {
        id: threadId,
        [horizontal]: MARGIN,
        [vertical]: vertical === "top" ? MARGIN : area.height - floor + MARGIN,
        x,
        y,
        width: at.width,
        height: at.height,
        onPress: open,
        onDrop(dropped) {
          const middle = {
            x: dropped.x + at.width / 2 + dropped.vx * MOMENTUM,
            y: dropped.y + at.height / 2 + dropped.vy * MOMENTUM,
          };
          place = {
            ...place,
            corner:
              (middle.y < floor / 2 ? "top" : "bottom") +
              "-" +
              (middle.x < area.width / 2 ? "left" : "right"),
          };
          keep(place);
        },
      },
      [
        box(
          {
            key: "browser-float",
            label: title,
            w: "full",
            h: "full",
            radius: radius.lg,
            fill: "bg-base",
            shadow: "floating",
            hoverGroup: true,
            hoverTransition: 0.15,
            enter: "fade scale:0.95 spring:0.2",
          },
          [
            box({ pin: fills, radius: radius.lg, clip: true }, [
              ui.browserSurface({
                id: "float-" + threadId + "-" + entry.tabId,
                machine: machine ?? "",
                threadId,
                tabId: entry.tabId,
                url: entry.url,
                revision: entry.revision,
                holder: entry.window ?? undefined,
                openedBy: entry.openedBy,
                label: title,
                width: at.width,
                height: at.height,
                size: entry.size ?? undefined,
                scale: at.scale,
                pictured: true,
                onState: (next) => {
                  told = next;
                },
              }),
              unseen
                ? col({ pin: fills, fill: "bg-base", center: true, gap: 6, px: 12 }, [
                    icon("globe", "icon-weak", 18),
                    label(title, "meta", { color: "text-weak", truncate: true, minW: 0 }),
                  ])
                : null,
            ]),
            asks
              ? box({ pin: { left: 8, top: 8 } }, [icon("attention", "status-warning", 16)])
              : null,
            row(
              {
                pin: { right: 6, top: 6 },
                pad: 2,
                gap: 2,
                radius: radius.md,
                fill: "surface-floating",
                shadow: "raised",
                revealOnHover: true,
                hoverTransition: 0.15,
              },
              [
                iconButton({
                  key: "browser-float-open",
                  title: "Open in the right panel",
                  symbol: "panel",
                  size: 24,
                  onPress: open,
                }),
                iconButton({
                  key: "browser-float-close",
                  title: "Close preview",
                  symbol: "close",
                  size: 24,
                  onPress: close,
                }),
              ],
            ),
            ui.dragGrip(
              {
                direction: (vertical === "top") === (horizontal === "left") ? "down" : "up",
                onMove: (move) => resizing(move, at, keep),
              },
              [
                box({
                  key: "browser-float-grip",
                  label: "Resize preview",
                  w: 16,
                  h: 16,
                  pin: {
                    [vertical === "top" ? "bottom" : "top"]: 0,
                    [horizontal === "left" ? "right" : "left"]: 0,
                  },
                }),
              ],
            ),
          ],
        ),
      ],
    );
  }

  return {
    threadId,
    tabId,
    receive,
    render,
    detach() {
      if (stream) interrupt(stream);
      stream = null;
    },
  };
};
