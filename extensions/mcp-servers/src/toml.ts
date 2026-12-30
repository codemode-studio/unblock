export type Value = string | number | boolean | ReadonlyArray<Value> | Table;
export interface Table {
  readonly [key: string]: Value;
}
interface Open {
  [key: string]: Value;
}

const ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};

const isOpen = (value: Value | undefined): value is Open =>
  typeof value === "object" && !Array.isArray(value);

/**
 * Reads TOML 1.0 for what it says, leniently where a file repeats a table. Dates stay as text.
 * Throws at the first thing it can't read, naming only the line.
 */
export const parse = (text: string): Table => {
  let at = 0;

  const refuse = (): never => {
    throw new SyntaxError(`Line ${text.slice(0, at).split("\n").length} is not TOML.`);
  };
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found !== null) at += found[0].length;
    return found;
  };
  const need = (pattern: RegExp) => take(pattern) ?? refuse();
  const space = () => take(/[ \t]*/y);
  const lines = () => take(/(?:[ \t\r\n]|#[^\n]*)*/y);

  const unescaped = (raw: string, isLong: boolean) =>
    (isLong ? raw.replace(/((?:^|[^\\])(?:\\\\)*)\\[ \t]*\r?\n\s*/g, "$1") : raw).replace(
      /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(.))/g,
      (_, short: string, long: string, byte: string, letter: string) =>
        letter === undefined
          ? String.fromCodePoint(Number.parseInt(short ?? long ?? byte, 16))
          : (ESCAPES[letter] ?? refuse()),
    );

  const string = () => {
    const long = take(/"""(?:\r?\n)?((?:[^\\]|\\[\s\S])*?"{0,2})"""(?!")/y);
    if (long !== null) return unescaped(long[1] ?? "", true);
    const longLiteral = take(/'''(?:\r?\n)?([\s\S]*?'{0,2})'''(?!')/y);
    if (longLiteral !== null) return longLiteral[1] ?? "";
    const plain = take(/"((?:[^"\\\n]|\\.)*)"/y);
    if (plain !== null) return unescaped(plain[1] ?? "", false);
    return take(/'([^'\n]*)'/y)?.[1];
  };

  const key = () => {
    const path = [];
    do {
      space();
      path.push(take(/[A-Za-z0-9_-]+/y)?.[0] ?? string() ?? refuse());
      space();
    } while (take(/\./y) !== null);
    return path;
  };

  const enter = (table: Open, path: ReadonlyArray<string>) =>
    path.reduce((current, name) => {
      const known = current[name];
      const next = Array.isArray(known) ? known.at(-1) : known;
      if (next !== undefined) return isOpen(next) ? next : refuse();
      const made: Open = Object.create(null);
      current[name] = made;
      return made;
    }, table);

  const assign = (table: Open) => {
    const path = key();
    need(/=[ \t]*/y);
    const [name = "", within] = [path.at(-1), enter(table, path.slice(0, -1))];
    if (within[name] !== undefined) refuse();
    within[name] = value();
  };

  const value = (): Value => {
    const quoted = string();
    if (quoted !== undefined) return quoted;
    if (take(/\[/y) !== null) {
      const items: Array<Value> = [];
      for (;;) {
        lines();
        if (take(/\]/y) !== null) return items;
        items.push(value());
        lines();
        if (take(/,/y) === null) {
          need(/\]/y);
          return items;
        }
      }
    }
    if (take(/\{/y) !== null) {
      const table: Open = Object.create(null);
      for (;;) {
        lines();
        if (take(/\}/y) !== null) return table;
        assign(table);
        lines();
        if (take(/,/y) === null) {
          need(/\}/y);
          return table;
        }
      }
    }
    const [word] = need(
      /\d{4}-\d\d-\d\d(?:[Tt ]\d\d:[\d:.]+(?:[Zz]|[+-]\d\d:\d\d)?)?|[A-Za-z0-9_.:+-]+/y,
    );
    if (word === "true" || word === "false") return word === "true";
    if (!/^[+-]?(?:\d|inf$|nan$)/.test(word)) refuse();
    const number = Number(word.replaceAll("_", ""));
    return Number.isNaN(number) ? word : number;
  };

  const root: Open = Object.create(null);
  let table = root;
  for (lines(); at < text.length; lines()) {
    if (take(/\[\[/y) !== null) {
      const path = key();
      need(/\]\]/y);
      const [name = "", within] = [path.at(-1), enter(root, path.slice(0, -1))];
      const known = within[name] ?? [];
      if (!Array.isArray(known)) return refuse();
      table = Object.create(null);
      within[name] = [...known, table];
    } else if (take(/\[/y) !== null) {
      const path = key();
      need(/\]/y);
      table = enter(root, path);
    } else {
      assign(table);
    }
    need(/[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y);
  }
  return root;
};
