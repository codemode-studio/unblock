import type { Duplex } from "node:stream";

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
