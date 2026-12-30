import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { bearerChallenge } from "../src/oauth.ts";
import * as Reach from "../src/reach.ts";

const isGiven = (address: string, near: Reach.Place) =>
  Effect.runSync(
    Effect.match(Reach.given(address, near), { onSuccess: () => true, onFailure: () => false }),
  );

/** The addresses a server at `near` may give. */
const from = (near: Reach.Place) =>
  [
    "https://login.example.com/token",
    "http://login.example.com/token",
    "http://127.0.0.1:9000/token",
    "https://127.0.0.1:9000/token",
    "https://10.1.2.3/token",
    "https://[::ffff:10.1.2.3]/token",
    "https://[64:ff9b::a01:203]/token",
    "https://169.254.169.254/latest/meta-data",
    "https://user:password@login.example.com/token",
  ].filter((address) => isGiven(address, near));

describe("where a server may point a sign-in", () => {
  it("is public over https, or as near as the server itself", () => {
    expect(from("public")).toEqual(["https://login.example.com/token"]);
    expect(from("private")).toEqual([
      "https://login.example.com/token",
      "https://10.1.2.3/token",
      "https://[::ffff:10.1.2.3]/token",
      "https://[64:ff9b::a01:203]/token",
    ]);
    expect(from("loopback")).toEqual([
      "https://login.example.com/token",
      "http://127.0.0.1:9000/token",
      "https://127.0.0.1:9000/token",
    ]);
  });
});

describe("a server's challenge", () => {
  it("is read past other schemes and commas in quotes", () => {
    const header =
      'Basic realm="a, Bearer b", Bearer error="insufficient_scope", scope="notes.read notes.write", resource_metadata="https://notes.example.com/meta"';

    expect(Object.fromEntries(bearerChallenge(header) ?? [])).toEqual({
      error: "insufficient_scope",
      scope: "notes.read notes.write",
      resource_metadata: "https://notes.example.com/meta",
    });
    expect(bearerChallenge('Basic realm="notes"')).toBeUndefined();
  });
});
