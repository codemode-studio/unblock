// The shell reading (COMMAND_START to carriedText) is ported from T3 Code
// (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/PullRequestSyncReactor.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { CreatedItem, ToolCall } from "@unblock/extension-source-control/provider";

// Where a shell starts a command, past `NAME=value` and wrappers like `timeout 60` or `env -u NAME`.
// A create command anywhere else, as in `echo "gh pr create"`, is text, not a command that runs.
// A value may start with one `$(...)`. The lookahead leaves a single way to match it; without it,
// repeated assignments backtrack exponentially.
const COMMAND_START =
  "(?:^|[;&|({`\\n]|\\b(?:do|then|else)\\s)\\s*(?:(?:\\w+=(?:\\$\\([^()\\n]*\\)|(?!\\$\\([^()\\n]*\\)))\\S*|env(?:[ \\t]+(?:-u[ \\t]*|--unset(?:=|[ \\t]+))[^\\s\\\\=;&|(){}`'\"<>]+)*|time|nohup|timeout\\s+\\S+)\\s+)*";

// Codex runs each command as `/bin/zsh -lc <script>`, quoting the script in pieces such as
// `"a "'`b`'" c"`.
const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?=["'])([\s\S]*)$/u;
const SHELL_WORD_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])|(\S)/gu;
const HEREDOC_OPENER = /<<-?[ \t]*(['"]?)(\w+)\1/uy;
const COMMAND_SEPARATOR = /&&|\|\||[;|\n]/u;

function shellScript(input: string): string {
  const [, wrapped] = SHELL_WRAPPER.exec(input) ?? [];
  return wrapped === undefined
    ? input
    : Array.from(
        wrapped.matchAll(SHELL_WORD_PIECE),
        ([, double, single, escaped, bare]) =>
          double?.replace(/\\(["\\$`])/gu, "$1") ?? single ?? escaped ?? bare,
      ).join("");
}

function heredocOpener(script: string, at: number) {
  HEREDOC_OPENER.lastIndex = at;
  const [, , tag] = HEREDOC_OPENER.exec(script) ?? [];
  return tag === undefined ? undefined : { end: HEREDOC_OPENER.lastIndex, tag };
}

/** Where a heredoc body starting after the newline at `lineStart` ends, or at EOF. */
function heredocBodyEnd(script: string, lineStart: number, tag: string): number {
  while (lineStart !== -1) {
    const lineEnd = script.indexOf("\n", lineStart + 1);
    const end = lineEnd === -1 ? script.length : lineEnd;
    if (script.slice(lineStart + 1, end).trim() === tag) return end;
    lineStart = lineEnd;
  }
  return script.length;
}

/** Where a heredoc opened at `at` ends: after its terminator line, or at the end of the script. */
function heredocEnd(script: string, at: number): number | undefined {
  const heredoc = heredocOpener(script, at);
  if (heredoc === undefined) return undefined;
  const lineStart = script.indexOf("\n", heredoc.end);
  return lineStart === -1 ? undefined : heredocBodyEnd(script, lineStart, heredoc.tag);
}

/** Where a double-quoted string opened at `at` ends. A heredoc that `$(` opens inside it is read first. */
function doubleQuoteEnd(script: string, at: number): number {
  let index = at + 1;
  while (index < script.length) {
    const char = script[index];
    if (char === '"') return index + 1;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (script.startsWith("$(", index)) {
      let opener = index + 2;
      while (opener < script.length && !'"()'.includes(script[opener] ?? "")) {
        if (script.startsWith("<<", opener)) break;
        opener++;
      }
      index = heredocEnd(script, opener) ?? index + 2;
      continue;
    }
    index++;
  }
  return script.length;
}

type CarriedText = {
  readonly start: number;
  readonly end: number;
  readonly kind: "escape" | "text" | "heredoc";
};

/**
 * The text a script carries rather than runs: escapes, quoted strings, comments and heredoc
 * bodies, read in one left-to-right scan as the shell does. A `#` opens a comment only where an
 * unquoted, unescaped separator comes before it. An unclosed quote carries the rest of the script.
 */
function carriedText(script: string): ReadonlyArray<CarriedText> {
  const pieces: Array<CarriedText> = [];
  const pending: Array<string> = [];
  let wordStart = true;
  let index = 0;
  const carry = (end: number, kind: CarriedText["kind"]) => {
    pieces.push({ start: index, end: Math.min(end, script.length), kind });
    index = end;
    wordStart = false;
  };
  while (index < script.length) {
    const char = script[index] ?? "";
    if (char === "\n" && pending.length > 0) {
      for (const tag of pending) {
        if (index >= script.length) break;
        const end = heredocBodyEnd(script, index, tag);
        pieces.push({ start: index, end, kind: "heredoc" });
        index = end;
      }
      pending.length = 0;
    } else if (char === "\\") carry(index + 2, "escape");
    else if (script.startsWith("$'", index)) {
      let end = index + 2;
      while (end < script.length && script[end] !== "'") end += script[end] === "\\" ? 2 : 1;
      carry(end + 1, "text");
    } else if (char === "'") {
      const close = script.indexOf("'", index + 1);
      carry(close === -1 ? script.length : close + 1, "text");
    } else if (char === '"') carry(doubleQuoteEnd(script, index), "text");
    else if (char === "#" && wordStart) {
      const lineEnd = script.indexOf("\n", index);
      carry(lineEnd === -1 ? script.length : lineEnd, "text");
    } else if (script.startsWith("<<<", index)) {
      // A here-string, not a heredoc whose tag starts after its second `<`.
      index += 3;
      wordStart = false;
    } else {
      const heredoc = char === "<" ? heredocOpener(script, index) : undefined;
      if (heredoc !== undefined) {
        pending.push(heredoc.tag);
        index = heredoc.end;
        wordStart = false;
      } else {
        wordStart = /[\s;&|(]/u.test(char);
        index++;
      }
    }
  }
  return pieces;
}

const QUOTED_WORD = /^(["'])([\w./{}:=@+-]+)\1$/u;

const QUOTED_COMMAND = /^"\$\(([\s\S]*)\)"$/u;

/** What a script runs, without the text it carries; a quoted single word or `"$(...)"` stays. */
function shellCode(script: string): string {
  let code = "";
  let index = 0;
  for (const { start, end, kind } of carriedText(script)) {
    const text = script.slice(start, end);
    code += script.slice(index, start);
    if (kind === "escape") code += text === "\\\n" ? " " : text;
    else if (kind === "text") {
      const inner = QUOTED_COMMAND.exec(text)?.[1];
      code +=
        inner === undefined ? (QUOTED_WORD.exec(text)?.[2] ?? "''") : `$(${shellCode(inner)})`;
    }
    index = end;
  }
  return code + script.slice(index);
}

const GH = `${COMMAND_START}(?:[^\\s'"=]*/)?gh\\s+`;
const CREATES = new RegExp(`${GH}(pr|issue)\\s+(?:create|new)(?=$|[\\s;&|)])`, "u");
const API = new RegExp(`${GH}api\\s`, "u");
const API_CREATES = /\s\/?repos\/[^/\s]+\/[^/\s]+\/(pulls|issues)(?=$|[\s)])/u;
const API_WRITES =
  /\s(?:(?:-X\s*|--method[\s=])POST|-[fF]|--field|--raw-field|--input)(?=$|[\s=\w])/u;
const API_METHOD = /\s(?:-X\s*|--method[\s=])(\w+)/u;
const OPENS_NOTHING = /\s(?:--dry-run|--web|-w|--help|-h)(?=$|[\s)])/u;
const LISTS = /\bgh\s+(?:(?:pr|issue)\s+(?:list|status)|search|api)\b/u;

const URL_LINE = /^[ \t]*(https:\/\/\S+)[ \t\r]*$/u;
const ALREADY_EXISTS = /\balready exists:[ \t\r]*$/u;

type Kind = CreatedItem["kind"];

const ITEM_PAGE: Record<Kind, RegExp> = {
  "pull-request": /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*$/u,
  issue: /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/issues\/[1-9]\d*$/u,
};

const createdBy = (command: string): Kind | undefined => {
  if (OPENS_NOTHING.test(command)) return undefined;
  const kind = CREATES.exec(command)?.[1];
  if (kind !== undefined) return kind === "pr" ? "pull-request" : "issue";
  if (!API.test(command) || !API_WRITES.test(command)) return undefined;
  if ((API_METHOD.exec(command)?.[1] ?? "POST") !== "POST") return undefined;
  const path = API_CREATES.exec(command)?.[1];
  return path === undefined ? undefined : path === "pulls" ? "pull-request" : "issue";
};

const parsed = (text: string): unknown => {
  if (!/^\s*[[{]/u.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The addresses a tool's answer gives the item it is about, whichever way its client wraps it. */
const answeredUrls = (answer: unknown, depth = 0): ReadonlyArray<string> => {
  if (depth > 4 || answer === null) return [];
  if (typeof answer === "string") return answeredUrls(parsed(answer) ?? null, depth + 1);
  if (Array.isArray(answer)) return answer.flatMap((each) => answeredUrls(each, depth + 1));
  if (typeof answer !== "object") return [];
  const fields = answer as Readonly<Record<string, unknown>>;
  const own = fields.html_url ?? fields.url;
  return typeof own === "string"
    ? [own]
    : ["content", "text", "structuredContent", "result", "output"].flatMap((name) =>
        fields[name] === undefined ? [] : answeredUrls(fields[name], depth + 1),
      );
};

const fromShell = (input: string, output: string): ReadonlyArray<CreatedItem> => {
  if (!/\bgh\b/u.test(input)) return [];
  const creating: Record<Kind, number> = { "pull-request": 0, issue: 0 };
  let lists = false;
  for (const command of shellCode(shellScript(input)).split(COMMAND_SEPARATOR)) {
    const kind = createdBy(command);
    if (kind !== undefined) creating[kind]++;
    else if (LISTS.test(command)) lists = true;
  }
  if (lists || creating["pull-request"] + creating.issue === 0) return [];
  const lines = output.split("\n");
  const urls = [
    ...answeredUrls(output).map((url) => ({ url, existed: false })),
    ...lines.flatMap((line, at) => {
      const url = URL_LINE.exec(line)?.[1];
      return url === undefined ? [] : [{ url, existed: ALREADY_EXISTS.test(lines[at - 1] ?? "") }];
    }),
  ];
  return (["pull-request", "issue"] as const).flatMap((kind) => {
    const found = new Map(
      urls
        .filter(({ url }) => ITEM_PAGE[kind].test(url))
        .map(({ url, existed }) => [url, { kind, url, existed }]),
    );
    return found.size > creating[kind] ? [] : [...found.values()];
  });
};

const TOOL = /(?:^|[^a-z])(create_pull_request|create_issue|issue_write)(?=$|[^a-z_])/iu;

const fromTool = (name: string, input: unknown, output: unknown): ReadonlyArray<CreatedItem> => {
  const tool = TOOL.exec(name)?.[1]?.toLowerCase();
  if (tool === undefined) return [];
  if (tool === "issue_write" && !/"method":"create"/u.test(JSON.stringify(input) ?? "")) return [];
  const kind = tool === "create_pull_request" ? "pull-request" : "issue";
  const urls = new Set(answeredUrls(output).filter((url) => ITEM_PAGE[kind].test(url)));
  return urls.size === 1 ? [...urls].map((url) => ({ kind, url, existed: false })) : [];
};

/**
 * The pull requests and issues a finished tool call says it opened: with `gh pr create`,
 * `gh issue create` or a `gh api` call that posts one, whose output is its address, or with a
 * GitHub MCP server's tool. An address beside a command that lists others is not taken, nor are
 * more addresses than commands that open something.
 */
export const created = (call: ToolCall): ReadonlyArray<CreatedItem> =>
  call.type === "tool"
    ? fromTool(call.name, call.input, call.output)
    : typeof call.output === "string"
      ? fromShell(call.command, call.output)
      : [];
