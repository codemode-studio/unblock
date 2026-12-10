import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CodeNotGiven extends Schema.TaggedError<CodeNotGiven>()("CodeNotGiven", {}) {
  override get message() {
    return "Give the code from `un pair` on the machine: type it when asked, pipe it in, or set UNBLOCK_PAIRING_CODE. Or ask its owner with --request.";
  }
}

const firstLine = (text: string) => text.trim().split(/\r?\n/)[0]?.trim() ?? "";

const piped = Effect.tryPromise({
  try: async () => {
    let text = "";
    for await (const chunk of process.stdin) text += String(chunk);
    return firstLine(text);
  },
  catch: () => new CodeNotGiven(),
});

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
 * `UNBLOCK_PAIRING_CODE` when it is set, or from stdin when that is not a
 * terminal. Undefined when neither holds one.
 */
export const givenCode = Effect.suspend(() => {
  const fromEnvironment = process.env.UNBLOCK_PAIRING_CODE?.trim();
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return Effect.succeed<string | undefined>(fromEnvironment);
  }
  if (process.stdin.isTTY) return Effect.succeed(undefined);
  return piped.pipe(
    Effect.map((code) => (code === "" ? undefined : code)),
    Effect.orElseSucceed(() => undefined),
  );
});

/** The pairing code typed at a prompt that does not echo, when stdin is a terminal. */
export const typedCode = Effect.suspend(() =>
  process.stdin.isTTY
    ? asked("Pairing code from `un pair` on the machine: ").pipe(
        Effect.flatMap((code) =>
          code === "" ? Effect.fail(new CodeNotGiven()) : Effect.succeed(code),
        ),
      )
    : Effect.fail(new CodeNotGiven()),
);
