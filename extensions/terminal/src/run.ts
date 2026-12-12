import * as NodePath from "node:path";

/** The most text `terminal.run` returns, from the end of the command's output. */
export const OUTPUT_MOST = 16 * 1024;

/** The most raw output a run keeps while it waits for its end marker. */
const RAW_MOST = 4 * OUTPUT_MOST;

const quotePosix = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const quoteFish = (text: string) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/**
 * The line typed into the shell: `command` between two invisible OSC marks,
 * the second with its exit status. The echo shows `\033` as text, so only the
 * shell's own `printf` writes a mark.
 */
export const commandLine = (shell: string, nonce: string, command: string) => {
  const fish = NodePath.basename(shell) === "fish";
  const quoted = fish ? quoteFish(command) : quotePosix(command);
  const status = fish ? "$status" : '"$?"';
  return ` printf '\\033]6973;start;%s\\007' ${nonce}; eval ${quoted}; printf '\\033]6973;end;%s;%s\\007' ${nonce} ${status}\n`;
};

const ESC = "\x1b";
const BEL = "\x07";
const MARK = `${ESC}]6973;`;

const isFinal = (char: string) => char >= "@" && char <= "~";

/** Visible text from terminal output: escape sequences, bells and carriage returns removed. */
export const plainText = (raw: string) => {
  let text = "";
  let at = 0;
  while (at < raw.length) {
    const char = raw[at]!;
    if (char === ESC && raw[at + 1] === "[") {
      at += 2;
      while (at < raw.length && !isFinal(raw[at]!)) at += 1;
      at += 1;
    } else if (char === ESC && raw[at + 1] === "]") {
      const bell = raw.indexOf(BEL, at);
      const terminator = raw.indexOf(`${ESC}\\`, at);
      const ends = [bell < 0 ? raw.length : bell + 1, terminator < 0 ? raw.length : terminator + 2];
      at = Math.min(...ends);
    } else if (char === ESC) {
      at += 2;
    } else {
      if (char !== "\r" && char !== BEL) text += char;
      at += 1;
    }
  }
  return text;
};

export interface Finished {
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
}

/** Follows a run's raw output until its end mark, keeping at most `RAW_MOST` of what came between. */
export const follower = (nonce: string) => {
  const start = `${MARK}start;${nonce}${BEL}`;
  const end = `${MARK}end;${nonce};`;
  let pending = "";
  let started = false;
  let truncated = false;
  const keep = (text: string) => {
    if (text.length <= RAW_MOST) return text;
    truncated = true;
    return text.slice(-RAW_MOST);
  };
  const shown = (raw: string) => {
    const text = plainText(raw).replace(/^\n/, "");
    if (text.length <= OUTPUT_MOST) return { output: text, truncated };
    return { output: text.slice(-OUTPUT_MOST), truncated: true };
  };
  return {
    push: (chunk: string): Finished | undefined => {
      pending += chunk;
      if (!started) {
        const at = pending.indexOf(start);
        if (at < 0) {
          pending = pending.slice(-start.length);
          return undefined;
        }
        started = true;
        pending = pending.slice(at + start.length);
      }
      const at = pending.indexOf(end);
      const close = at < 0 ? -1 : pending.indexOf(BEL, at);
      if (close < 0) {
        pending = keep(pending);
        return undefined;
      }
      const exitCode = Number(pending.slice(at + end.length, close));
      return { exitCode, ...shown(pending.slice(0, at)) };
    },
    /** What came so far, for a run that stopped waiting. */
    sofar: () => (started ? shown(pending) : { output: "", truncated: false }),
  };
};
