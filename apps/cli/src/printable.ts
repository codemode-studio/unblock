const UNSAFE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const escape = (character: string) =>
  Array.from(
    { length: character.length },
    (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
  ).join("");

/**
 * `text` with every control, format and separator character but newline and
 * tab written as a `\uXXXX` escape, so text from another machine or device
 * cannot move the cursor, hide itself or reorder what a terminal shows. JSON
 * stays the same JSON, since it holds newlines and tabs only between values.
 */
export const printable = (text: string) => text.replace(UNSAFE, escape);
