export const PLACEHOLDER = "[secret]";

const replaceIn = (value: unknown, secrets: ReadonlyArray<string>): unknown => {
  if (typeof value === "string") {
    return secrets.reduce(
      (text, secret) => (text.includes(secret) ? text.split(secret).join(PLACEHOLDER) : text),
      value,
    );
  }
  if (Array.isArray(value)) {
    const replaced = value.map((each) => replaceIn(each, secrets));
    return replaced.some((each, index) => each !== value[index]) ? replaced : value;
  }
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const entries = Object.entries(value);
  const replaced = entries.map(([key, each]) => [key, replaceIn(each, secrets)] as const);
  return replaced.some(([, each], index) => each !== entries[index]?.[1])
    ? Object.fromEntries(replaced)
    : value;
};

/**
 * `value` with each of `secrets` in its strings, in plain objects and arrays,
 * replaced by a placeholder; `value` itself when it holds none.
 */
export const redact = <A>(value: A, secrets: ReadonlyArray<string>): A =>
  secrets.length === 0 ? value : (replaceIn(value, secrets) as A);
