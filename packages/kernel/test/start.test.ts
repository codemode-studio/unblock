import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vite-plus/test";

import { Start } from "../src/index.ts";

const outcomeOf = (exit: Exit.Exit<string, { readonly _tag: string; readonly limit?: string }>) =>
  Exit.isSuccess(exit)
    ? exit.value
    : (exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ?? "interrupted");

describe("the start gate", () => {
  it("refuses a connection's waiting call past its cap and any past the kernel's, frees the place of a caller that left, and runs the rest once started", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* Start.make;
        const wait = (connection: string) =>
          Effect.forkChild(start.gate(connection, Effect.succeed(connection)), {
            startImmediately: true,
          });
        const waiting = (connection: string, count: number) =>
          Effect.forEach(Array.from({ length: count }), () => wait(connection));
        const settledAtOnce = (connection: string) =>
          Effect.gen(function* () {
            const fiber = yield* wait(connection);
            yield* Effect.yieldNow;
            const exit = fiber.pollUnsafe();
            return exit === undefined ? "still waiting" : outcomeOf(exit);
          });

        const first = yield* waiting("first", Start.WAITING_PER_CONNECTION);
        const pastConnection = yield* settledAtOnce("first");
        yield* Fiber.interrupt(first[0]!);
        const afterLeaving = yield* wait("first");

        const others = Start.WAITING_IN_ALL / Start.WAITING_PER_CONNECTION - 1;
        const rest = yield* Effect.forEach(Array.from({ length: others }), (_, n) =>
          waiting(`other-${n}`, Start.WAITING_PER_CONNECTION),
        );
        const pastKernel = yield* settledAtOnce("last");

        yield* start.finish;
        const ran = yield* Effect.forEach(
          [...first.slice(1), afterLeaving, ...rest.flat()],
          (fiber) => Effect.map(Fiber.await(fiber), outcomeOf),
        );
        return {
          pastConnection,
          pastKernel,
          ran: ran.length,
          refused: ran.filter((each) => each === "ConnectionBusy").length,
        };
      }),
    );

    expect(result).toEqual({
      pastConnection: "ConnectionBusy",
      pastKernel: "ConnectionBusy",
      ran: Start.WAITING_IN_ALL,
      refused: 0,
    });
  });
});
