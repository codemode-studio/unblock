import * as Schema from "effect/Schema";

const DEVICES = {
  "iphone-se": { kind: "phone", width: 375, height: 667 },
  "iphone-16-pro": { kind: "phone", width: 402, height: 874 },
  "pixel-7": { kind: "phone", width: 412, height: 915 },
  "ipad-mini": { kind: "tablet", width: 768, height: 1024 },
  "ipad-air": { kind: "tablet", width: 820, height: 1180 },
  laptop: { kind: "desktop", width: 1280, height: 800 },
  desktop: { kind: "desktop", width: 1440, height: 900 },
  "large-desktop": { kind: "desktop", width: 1920, height: 1080 },
} as const;

export const DeviceId = Schema.Literals([
  "iphone-se",
  "iphone-16-pro",
  "pixel-7",
  "ipad-mini",
  "ipad-air",
  "laptop",
  "desktop",
  "large-desktop",
]);
export type DeviceId = typeof DeviceId.Type;

const side = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 240, maximum }));
export const Width = side(3840);
export const Height = side(2160);

/** The size a page has whatever room it is shown in. */
export const PageSize = Schema.Struct({
  width: Width,
  height: Height,
  /** The device it is the size of, upright or turned. */
  device: Schema.NullOr(DeviceId),
  /** A phone or tablet is touched, and its pages are told so. */
  kind: Schema.Literals(["desktop", "phone", "tablet"]),
});
export type PageSize = typeof PageSize.Type;

export const sizeOf = (device: DeviceId, turned = false): PageSize => {
  const { kind, width, height } = DEVICES[device];
  return turned ? { device, kind, width: height, height: width } : { device, kind, width, height };
};
