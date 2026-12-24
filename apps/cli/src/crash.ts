/** The line Node ends the report of a crash with, below the error and its stack. */
const CRASHED = /^Node\.js v\d/;
const THROWN = /^(?:\w*Error|\w*Exception)\b.*?: /;

/** What a program that crashed threw, from the report Node printed of it. Undefined when `text` doesn't end in one. */
export const thrownIn = (text: string) => {
  const lines = text.trimEnd().split("\n");
  return CRASHED.test(lines.at(-1) ?? "")
    ? lines.findLast((line) => THROWN.test(line))?.trim()
    : undefined;
};
