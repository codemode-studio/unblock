import { Duplex } from "node:stream";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class LineRefused extends Schema.TaggedError<LineRefused>()("LineRefused", {
  reason: Schema.Literals(["closed", "too-long"]),
}) {
  override get message() {
    switch (this.reason) {
      case "closed":
        return "The connection closed before a whole line arrived.";
      case "too-long":
        return "The line was longer than allowed.";
    }
  }
}

/**
 * Reads one line of at most `limit` bytes, newline included, from a paused
 * `stream`, and leaves what follows it unread.
 */
export const readLine = (stream: Duplex, limit: number) =>
  Effect.callback<string, LineRefused>((resume) => {
    let buffered = Buffer.alloc(0);
    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("close", onClose);
      stream.off("end", onClose);
    };
    const finish = (effect: Effect.Effect<string, LineRefused>) => {
      cleanup();
      resume(effect);
    };
    function onClose() {
      finish(Effect.fail(new LineRefused({ reason: "closed" })));
    }
    function onReadable() {
      let chunk: Buffer | null;
      while ((chunk = stream.read() as Buffer | null) !== null) {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf(10);
        if (end === -1 ? buffered.length >= limit : end + 1 > limit) {
          return finish(Effect.fail(new LineRefused({ reason: "too-long" })));
        }
        if (end === -1) continue;
        if (end + 1 < buffered.length) stream.unshift(buffered.subarray(end + 1));
        return finish(Effect.succeed(buffered.subarray(0, end).toString("utf8")));
      }
    }
    stream.on("readable", onReadable);
    stream.once("close", onClose);
    stream.once("end", onClose);
    onReadable();
    return Effect.sync(cleanup);
  });

/**
 * `stream` as a duplex whose reading side ends at the first line longer than
 * `limit` bytes, newline aside: that line is never passed on, `over` is
 * called, and both are destroyed. A failed write, such as one the channel
 * cancels after the reader left, destroys it without an unhandled 'error'.
 */
export const capLines = (stream: Duplex, limit: number, over: () => void): Duplex => {
  let run = 0;
  const capped: Duplex = new Duplex({
    read: () => void stream.resume(),
    write: (chunk, encoding, callback) => void stream.write(chunk, encoding, callback),
    final: (callback) => void stream.end(callback),
    destroy: (error, callback) => {
      stream.destroy();
      callback(error);
    },
  });
  stream.on("data", (chunk: Buffer) => {
    let start = 0;
    while (true) {
      const end = chunk.indexOf(10, start);
      run += (end === -1 ? chunk.length : end) - start;
      if (run > limit) {
        over();
        capped.destroy();
        return;
      }
      if (end === -1) break;
      run = 0;
      start = end + 1;
    }
    if (!capped.push(chunk)) stream.pause();
  });
  stream.once("end", () => capped.push(null));
  stream.once("close", () => capped.destroy());
  stream.on("error", (error) => capped.destroy(error));
  capped.on("error", () => undefined);
  return capped;
};
