const MINIMUM = 4.5;
const STEP = 0.05;
const DISTINCT = 40;

const channels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

export const mix = (from: string, to: string, amount: number) => {
  const target = channels(to);
  return (
    "#" +
    channels(from)
      .map((value, i) => Math.round(value + ((target[i] ?? value) - value) * amount))
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("")
  );
};

/** WCAG 2 relative luminance. */
const luminance = (hex: string) => {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export const ratio = (a: string, b: string) => {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].toSorted((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
};

const legible = (color: string, surface: string) => ratio(color, surface) >= MINIMUM;

/**
 * `color`, moved toward `ink` only as far as small text needs to be read on every surface, some of
 * which may be tinted with the color itself.
 */
export const readable = (
  color: string,
  surfaces: (color: string) => ReadonlyArray<string>,
  ink: string,
) => {
  for (let amount = 0; amount < 1; amount += STEP) {
    const candidate = mix(color, ink, amount);
    if (surfaces(candidate).every((surface) => legible(candidate, surface))) return candidate;
  }
  return ink;
};

/** Whether two colors are far enough apart to tell a word in one from the words around it. */
export const distinct = (a: string, b: string) => {
  const other = channels(b);
  return Math.hypot(...channels(a).map((value, i) => value - (other[i] ?? value))) > DISTINCT;
};

/** The first of `inks` that reads on `fill`, else black or white, one of which always does. */
export const inkOn = (fill: string, inks: ReadonlyArray<string>) =>
  inks.find((ink) => legible(ink, fill)) ?? (legible("#000000", fill) ? "#000000" : "#FFFFFF");
