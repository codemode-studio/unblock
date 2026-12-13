export const PLACEHOLDER = "[secret]";

const replaceIn = (value: unknown, secrets: ReadonlyArray<string>): unknown => {
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => text.split(secret).join(PLACEHOLDER), value);
  }
  if (Array.isArray(value)) return value.map((each) => replaceIn(each, secrets));
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, each]) => [key, replaceIn(each, secrets)]),
  );
};

const serialized = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return undefined;
  }
};

/**
 * `value` with each of `secrets` in its strings, in plain objects and arrays,
 * replaced by a placeholder; `value` itself when it holds none.
 */
export const redact = <A>(value: A, secrets: ReadonlyArray<string>): A => {
  if (secrets.length === 0) return value;
  const text = serialized(value);
  const found =
    text === undefined
      ? secrets
      : secrets.filter((secret) => text.includes(JSON.stringify(secret).slice(1, -1)));
  return found.length === 0 ? value : (replaceIn(value, found) as A);
};
