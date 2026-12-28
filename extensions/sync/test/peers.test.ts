import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { From, pieceOf, receiving } from "../src/peers.ts";

it("takes in only what is wanted, whole and in order, and forgets what broke off", async () => {
  const bytes = new Uint8Array(300 * 1024).fill(7);
  const kept = new Map<string, Uint8Array>();
  const { take, drop } = receiving({
    wants: (hash) => Effect.succeed(hash === "cost"),
    keep: (hash, whole) => Effect.sync(() => void kept.set(hash, whole)),
  });
  const send = (hash: string, from: number) =>
    Effect.runPromise(take("pc", { hash, from, piece: pieceOf(bytes, from) }));
  const next = 128 * 1024;

  await expect(send("other", 0)).rejects.toThrow("Nothing here waits");
  await expect(send("cost", next)).rejects.toThrow("out of order");
  await send("cost", 0);
  await Effect.runPromise(drop("pc"));
  await expect(send("cost", next)).rejects.toThrow("out of order");
  await send("cost", 0);
  await expect(send("other", next)).rejects.toThrow("Nothing here waits");
  await expect(send("cost", next)).rejects.toThrow("out of order");
  expect(kept.size).toBe(0);
  for (const from of [0, next, 2 * next]) await send("cost", from);
  expect(kept.get("cost")).toEqual(Buffer.from(bytes));
  expect([-1, 0].map((from) => Schema.is(From)(from))).toEqual([false, true]);
});
