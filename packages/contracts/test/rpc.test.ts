import * as Effect from "effect/Effect";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { describe, expect, it } from "vite-plus/test";

import { serialization } from "../src/rpc.ts";

const parser = () =>
  Effect.runSync(
    Effect.map(RpcSerialization.RpcSerialization, (each) => each.makeUnsafe()).pipe(
      Effect.provide(serialization),
    ),
  );

const line = (id: number, text: string) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method: "command.invoke", params: { text } })}\n`;

describe("the protocol's lines", () => {
  it("gives every message once, whatever pieces its bytes arrive in", () => {
    const sent = [line(1, "plain"), line(2, "é, 🧵 and \n"), "\n", line(3, "x".repeat(100))];
    const bytes = new TextEncoder().encode(sent.join(""));
    const received = [1, 7, 64, bytes.length].map((size) => {
      const { decode } = parser();
      const messages: Array<unknown> = [];
      for (let at = 0; at < bytes.length; at += size) {
        messages.push(...decode(bytes.subarray(at, at + size)));
      }
      return messages;
    });

    expect(received[0]).toMatchObject([
      { id: 1, payload: { text: "plain" } },
      { id: 2, payload: { text: "é, 🧵 and \n" } },
      { id: 3, payload: { text: "x".repeat(100) } },
    ]);
    for (const messages of received) expect(messages).toEqual(received[0]);
  });

  it("refuses a line past 16 MiB before its end arrives", () => {
    const { decode } = parser();
    const piece = "x".repeat(1024 * 1024);
    for (let sent = 0; sent < 16; sent += 1) expect(decode(piece)).toEqual([]);
    expect(() => decode("x")).toThrow();
  });
});
