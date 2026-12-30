export const PLACEHOLDER = "[secret]";

/** A shorter secret is likely to be part of ordinary text, so it is only replaced as a whole word. */
const LONG = 8;
/** A secret this short is a whole word of ordinary text too often. */
const LEAST = 4;
/** What a field with one of these names says is Unblock's own, and a short secret can equal it. */
const OWN_FIELD = /^(?:id|type|kind|status|role|driver)$|Ids?$/;

type Replace = (text: string) => string;

interface Replacers {
  readonly anywhere: Replace;
  readonly words: Replace;
}

const each =
  (replace: ReadonlyArray<Replace>): Replace =>
  (text) =>
    replace.reduce((said, next) => next(said), text);

const replacersOf = (secrets: ReadonlyArray<string>): Replacers => {
  const longest = secrets.toSorted((a, b) => b.length - a.length);
  const long = longest.filter((secret) => secret.length >= LONG);
  const short = longest.filter((secret) => secret.length < LONG);
  return {
    anywhere: each(long.map((secret) => (text) => text.replaceAll(secret, PLACEHOLDER))),
    words: each(
      short.map((secret) => {
        const literal = secret.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
        const word = new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, "gu");
        return (text) => text.replace(word, PLACEHOLDER);
      }),
    ),
  };
};

const replaceIn = (value: unknown, { anywhere, words }: Replacers, own = false): unknown => {
  if (typeof value === "string") return own ? anywhere(value) : words(anywhere(value));
  if (Array.isArray(value)) {
    const replaced = value.map((item) => replaceIn(item, { anywhere, words }, own));
    return replaced.some((item, index) => item !== value[index]) ? replaced : value;
  }
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const entries = Object.entries(value);
  const replaced = entries.map(
    ([key, item]) => [key, replaceIn(item, { anywhere, words }, OWN_FIELD.test(key))] as const,
  );
  return replaced.some(([, item], index) => item !== entries[index]?.[1])
    ? Object.fromEntries(replaced)
    : value;
};

const known = new WeakMap<ReadonlyArray<string>, Replacers>();

/**
 * `value` with each of `secrets` in its strings, in plain objects and arrays,
 * replaced by a placeholder; `value` itself when it holds none. A short secret
 * is replaced where it is a whole word, and not in ids and kinds.
 */
export const redact = <A>(value: A, secrets: ReadonlyArray<string>): A => {
  if (secrets.length === 0) return value;
  let replacers = known.get(secrets);
  if (replacers === undefined) known.set(secrets, (replacers = replacersOf(secrets)));
  return replaceIn(value, replacers) as A;
};

/** Whether `redact` can keep `secret` out of text without taking ordinary words out too. */
export const canRedact = (secret: string) =>
  secret.length >= LONG || (secret.length >= LEAST && /[^\p{L}\s]/u.test(secret));
