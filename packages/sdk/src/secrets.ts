import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A secret's name: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
export const SecretName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
);

export class SecretsUnavailable extends Schema.TaggedError<SecretsUnavailable>()(
  "SecretsUnavailable",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

/**
 * Values this extension keeps by a name of its own choosing, such as each
 * server's token, where a setting's fixed fields cannot hold them. The kernel
 * keeps each in a file only the user can read, beside the space's other
 * secrets, and no client or other extension ever reads one. Needs the
 * `secrets` capability.
 */
export class Secrets extends Context.Service<
  Secrets,
  {
    readonly get: (name: string) => Effect.Effect<string | undefined, SecretsUnavailable>;
    readonly set: (name: string, value: string) => Effect.Effect<void, SecretsUnavailable>;
    readonly remove: (name: string) => Effect.Effect<void, SecretsUnavailable>;
  }
>()("unblock/sdk/Secrets") {}

const TOKENS =
  /\b(?:gh[oprsu]_[A-Za-z0-9]{36}|github_pat_\w{40}|glpat-[\w-]{20}|npm_[A-Za-z0-9]{36}|sk-(?=[\w-]*\d)[\w-]{30}|xox[abeoprs]-[\w-]{20}|AKIA[A-Z0-9]{16}|AIza[\w-]{35})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Whether `text` has a token in it that a known service gives out. */
export const holdsToken = (text: string) => TOKENS.test(text);

const NAME =
  "(?:token|secret|passwd|password|passphrase|pwd|apikey|jwt|bearer|(?<![a-z])(?:key|pat)|auth|authorization|credentials?|cookie|signature|sig)";
/** What ends a name that says where a secret is, or something about it, and isn't one. */
const ABOUT =
  "(?![\\w-]*[-_](?:file|path|dir|env|name|type|id|mode|method|count|limit|size|length|ttl|url)(?![\\w-]))";
const NAMED = `${NAME}${ABOUT}(?:[-_]\\w+)*`;
/** One that refers to a variable, as `$TOKEN` does, gives nothing away. */
const VALUE = `["']?(?![$<{%]|(?:bearer|basic)\\s)[^\\s"'&]{4,}`;
const GIVEN = [
  new RegExp(`(?:^|\\s)-[\\w-]*${NAMED}[=\\s]\\s*${VALUE}`, "i"),
  new RegExp(`${NAMED}["']?\\s*=\\s*${VALUE}`, "i"),
  // A plain word after a colon is prose, as in `key: ready`.
  new RegExp(`${NAMED}["']?\\s*:(?!\\s+[a-z]+["']?(?:\\s|$))\\s*${VALUE}`, "i"),
  /\b(?:bearer|basic)\s+["']?(?![$<{%])[\w.~+/=-]{8,}/i,
  // Two equal words or two numbers are a user and a group.
  /(?:^|\s)(?:-u|--user)[=\s]?\s*["']?(?!\d+:\d+\b)([^\s:$"']+):(?!\1(?:["'\s]|$)|[$<{%])[^\s"']+/,
  /:\/\/[^\s/@]+:(?![$<{%])[^\s/@]+@/,
];
/** What names exact code to run, as a commit or an image does. */
const DIGESTS = /sha(?:256|512)[:-][\w+/=]{40,}|[#@][0-9a-f]{40}\b/g;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
const isRandom = (word: string) =>
  (/[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word)) ||
  word.split(/[_-]/).some((part) => part.length >= 20 && /\d/.test(part) && /[a-z]/i.test(part));

/**
 * Whether a command line or an address seems to have a secret in it: a known token, what is given
 * to something named like a secret, or long random text.
 */
export const seemsSecret = (text: string) => {
  const rest = text.replaceAll(DIGESTS, "");
  return (
    holdsToken(text) ||
    GIVEN.some((given) => given.test(rest)) ||
    UUID.test(rest) ||
    (rest.match(/[\w-]{20,}/g) ?? []).some(isRandom)
  );
};

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Shorter ones are too likely to be common words to look for. */
const PART_LEAST = 8;

/**
 * A secret, and what of it gives it away by itself: what follows a scheme such as `Bearer`, and of
 * a URL its password, and those parts of its path and query that seem to be a secret.
 */
export const partsOf = (secret: string): ReadonlyArray<string> => {
  const whole = secret.trim();
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(whole) ? URL.parse(whole) : null;
  const given = [...(url?.searchParams ?? [])].filter((pair) => seemsSecret(pair.join("=")));
  const parts = [
    whole,
    /^\S+\s+(.+)$/s.exec(whole)?.[1] ?? "",
    url?.href ?? "",
    decoded(url?.password ?? ""),
    ...given.map(([, value]) => value),
    ...(url?.pathname.split("/").filter(seemsSecret) ?? []),
  ];
  return parts.filter((part) => part.length >= PART_LEAST);
};

/** Whether `text` has one of the secrets this computer keeps for its user, or a part of one, in it. */
export type Holds = (text: string) => Effect.Effect<boolean, SecretsUnavailable>;
