import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CodeNotGiven extends Schema.TaggedError<CodeNotGiven>()("CodeNotGiven", {}) {
  override get message() {
    return "Give the code from `un pair` on the machine: type it when asked, pipe it in, or set UNBLOCK_PAIRING_CODE. Or ask its owner with --request.";
  }
}

export class CodeNotPiped extends Schema.TaggedError<CodeNotPiped>()("CodeNotPiped", {}) {
  override get message() {
    return "No pairing code arrived on stdin within 10 seconds. Pipe it in (`echo <code> | un connect …`), set UNBLOCK_PAIRING_CODE, or ask the machine's owner with --request.";
  }
}

/** How long a pipe on stdin gets to give its first line. */
export const CODE_WAIT = "10 seconds";

const lineOf = (text: string) => text.trim().split(/\r?\n/)[0]?.trim() || undefined;

/**
 * The first non-empty line `input` gives, or undefined when it ends without
 * one. It stops reading at that line, so a pipe left open does not hold it.
 */
export const firstLine = (input: NodeJS.ReadableStream) =>
  Effect.callback<string | undefined>((resume) => {
    let text = "";
    const stop = () => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      input.pause();
    };
    function onData(chunk: Buffer | string) {
      text += String(chunk);
      const line = /\n/.test(text) ? lineOf(text) : undefined;
      if (line === undefined) return;
      stop();
      resume(Effect.succeed(line));
    }
    function onEnd() {
      stop();
      resume(Effect.succeed(lineOf(text)));
    }
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onEnd);
    input.resume();
    return Effect.sync(stop);
  });

/** `input`'s first line within `CODE_WAIT`, or `CodeNotPiped`. */
export const pipedCode = (input: NodeJS.ReadableStream) =>
  firstLine(input).pipe(
    Effect.timeoutOrElse({ duration: CODE_WAIT, orElse: () => Effect.fail(new CodeNotPiped()) }),
  );

/** Asks on stderr and reads one line from the terminal without showing what is typed. */
const asked = (question: string) =>
  Effect.callback<string, CodeNotGiven>((resume) => {
    const stdin = process.stdin;
    let typed = "";
    let done = false;
    const finish = (effect: Effect.Effect<string, CodeNotGiven>) => {
      if (done) return;
      done = true;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      resume(effect);
    };
    function onData(chunk: Buffer) {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") return finish(Effect.succeed(typed.trim()));
        if (character === "\u0003") return finish(Effect.interrupt);
        if (character === "\u0004") return finish(Effect.fail(new CodeNotGiven()));
        if (character === "\u007f" || character === "\b") typed = typed.slice(0, -1);
        else typed += character;
      }
    }
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.on("data", onData);
    stdin.resume();
    return Effect.sync(() => finish(Effect.interrupt));
  });

/**
 * The pairing code given without asking, kept out of the process list: from
 * `UNBLOCK_PAIRING_CODE` when it is set, or the first line of stdin when that
 * is not a terminal, waiting at most `CODE_WAIT` for it. Undefined when
 * neither holds one.
 */
export const givenCode = Effect.suspend(() => {
  const fromEnvironment = process.env.UNBLOCK_PAIRING_CODE?.trim();
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return Effect.succeed<string | undefined>(fromEnvironment);
  }
  if (process.stdin.isTTY) return Effect.succeed(undefined);
  return pipedCode(process.stdin);
});

/** What is typed at a prompt that does not echo, when stdin is a terminal. */
const typed = (question: string) =>
  Effect.suspend(() =>
    process.stdin.isTTY
      ? asked(question).pipe(
          Effect.flatMap((text) =>
            text === "" ? Effect.fail(new CodeNotGiven()) : Effect.succeed(text),
          ),
        )
      : Effect.fail(new CodeNotGiven()),
  );

/** The pairing code typed at a prompt that does not echo, when stdin is a terminal. */
export const typedCode = typed("Pairing code from Share or `un pair` on the machine: ");

/** The pairing link given as `givenCode` takes a code, or typed at a prompt that does not echo. */
export const pairingLinkText = Effect.flatMap(givenCode, (given) =>
  given === undefined
    ? typed("Pairing link from Share or `un pair` on the machine: ")
    : Effect.succeed(given),
);
