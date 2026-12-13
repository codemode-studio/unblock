import { PassThrough } from "node:stream";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { pipedCode } from "../src/pairing-code.ts";

describe("a pairing code on a pipe", () => {
  it("takes the first line without waiting for the pipe to close, takes none from a pipe that ends empty, and gives up on a silent open pipe after 10 seconds, saying what to do", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const open = new PassThrough();
        const reading = yield* Effect.forkChild(pipedCode(open));
        open.write("\n  un1-abc  \nmore");
        const line = yield* Fiber.join(reading);

        const empty = new PassThrough();
        empty.end("\n");
        const ended = yield* pipedCode(empty);

        const silent = yield* Effect.forkChild(Effect.flip(pipedCode(new PassThrough())));
        yield* TestClock.adjust("9999 millis");
        const early = silent.pollUnsafe() === undefined;
        yield* TestClock.adjust("1 millis");
        const failed = yield* Fiber.join(silent);
        return { line, ended, early, failed: failed.message };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      line: "un1-abc",
      ended: undefined,
      early: true,
      failed:
        "No pairing code arrived on stdin within 10 seconds. Pipe it in (`echo <code> | un connect …`), set UNBLOCK_PAIRING_CODE, or ask the machine's owner with --request.",
    });
  });
});
