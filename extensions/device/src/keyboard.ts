export const LEFT_SHIFT = 0xe1;

/** What a USB keyboard calls the keys that type nothing. */
export const USAGES = {
  enter: 0x28,
  escape: 0x29,
  backspace: 0x2a,
  tab: 0x2b,
  delete: 0x4c,
  right: 0x4f,
  left: 0x50,
  down: 0x51,
  up: 0x52,
};

/** The characters of a US keyboard from `usage` on, plain and with Shift. */
const ROWS = [
  [0x04, "abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ"],
  [0x1e, "1234567890", "!@#$%^&*()"],
  [0x2c, " -=[]\\", " _+{}|"],
  [0x33, ";'`,./", ':"~<>?'],
] as const;

interface Stroke {
  readonly usage: number;
  readonly shift: boolean;
}

const CHARACTERS = new Map<string, Stroke>(
  ROWS.flatMap(([usage, plain, shifted]) => [
    ...[...shifted].map(
      (character, at) => [character, { usage: usage + at, shift: true }] as const,
    ),
    ...[...plain].map((character, at) => [character, { usage: usage + at, shift: false }] as const),
  ]),
);

/** The keys that type `text`, or undefined when a US keyboard has none for some of it. */
export const strokesOf = (text: string): ReadonlyArray<Stroke> | undefined => {
  const strokes = [...text].map((character) => CHARACTERS.get(character));
  return strokes.every((stroke) => stroke !== undefined) ? strokes : undefined;
};
