import * as NodeCrypto from "node:crypto";

import { newShortCode, readShortCode, type ShortCode } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as CodeExchange from "../src/code-exchange.ts";

const code = (text: string) => readShortCode(text) as ShortCode;
const key = () => `ed25519:${NodeCrypto.randomBytes(32).toString("base64url")}`;
const session = (): CodeExchange.Session => ({
  client: key(),
  server: key(),
  exporter: NodeCrypto.randomBytes(32),
});
const hex = (text: string) => Buffer.from(text.replace(/\s/g, ""), "hex").toString("base64url");

/** One exchange, with what each side holds and what crosses between them. */
const exchange = (options: {
  readonly shown: ShortCode;
  readonly typed: ShortCode;
  readonly here: CodeExchange.Session;
  readonly there: CodeExchange.Session;
}) =>
  Effect.gen(function* () {
    const { shown, typed, here, there } = options;
    const begun = yield* CodeExchange.start(typed);
    const { state, response } = yield* CodeExchange.challenge(shown, begun.start, there);
    const finished = yield* CodeExchange.finish(typed, begun.state, response, here);
    return { begun, state, response, finished };
  });

describe("proving a short code", () => {
  it("reproduces RFC 9807's registration vector with the build it ships", async () => {
    const { ready, server } = await import("@serenity-kit/opaque");
    await ready;
    // https://www.rfc-editor.org/rfc/rfc9807.html#appendix-C.1.1
    const serverPublicKey = "b2fe7af9f48cc502d016729d2fe25cdd433f2c4bc904660b2a382c9b79df1a78";
    const { registrationResponse } = server.createRegistrationResponse({
      serverSetup: hex(`
        f433d0227b0b9dd54f7c4422b600e764e47fb503f1f9a0f0a47c6606b054a7fd
        c65347f1a08f277e22358bbabe26f823fca82c7848e9a75661f4ec5d5c1989ef
        47451a85372f8b3537e249d7b54188091fb18edde78094b43e2ba42b5eb89f0d
        ${serverPublicKey}`),
      userIdentifier: "1234",
      registrationRequest: hex("5059ff249eb1551b7ce4991f3336205bde44a105a032e747d21bf382e75f7a71"),
    });
    expect(registrationResponse).toBe(
      hex(`7408a268083e03abc7097fc05b587834539065e86fb0c7b6342fcf5e01e5b019 ${serverPublicKey}`),
    );
  });

  it("proves the code to both ends of one session, and to neither with another code, key or session", async () => {
    const own = session();
    const cases = {
      same: [own, own],
      "another client's key": [own, { ...own, client: key() }],
      "another server's key": [own, { ...own, server: key() }],
      "another session": [own, { ...own, exporter: NodeCrypto.randomBytes(32) }],
    } as const;
    const shown = code("K7M4QX");
    const results = await Effect.runPromise(
      Effect.forEach(Object.entries(cases), ([name, [here, there]]) =>
        Effect.gen(function* () {
          const right = yield* exchange({ shown, typed: shown, here, there });
          const wrong = yield* exchange({ shown, typed: code("K7M4QY"), here, there });
          return [
            name,
            {
              right:
                right.finished !== undefined &&
                (yield* CodeExchange.proves(right.state, right.finished, there)),
              wrong: wrong.finished !== undefined,
            },
          ] as const;
        }),
      ),
    );
    const failed = { right: false, wrong: false };
    expect(Object.fromEntries(results)).toEqual({
      same: { right: true, wrong: false },
      "another client's key": failed,
      "another server's key": failed,
      "another session": failed,
    });
  });

  it("gives someone who recorded a run nothing that tells the right code from a wrong one", async () => {
    const own = session();
    const right = code("K7M4QX");
    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const { begun, state, response, finished } = yield* exchange({
          shown: right,
          typed: right,
          here: own,
          there: own,
        });
        const guesses = [right, ...Array.from({ length: 300 }, newShortCode)];
        const told = yield* Effect.forEach(guesses, (guess) =>
          Effect.gen(function* () {
            const mine = yield* CodeExchange.start(guess);
            const posing = yield* CodeExchange.challenge(guess, begun.start, own);
            return [
              yield* CodeExchange.finish(guess, mine.state, response, own),
              yield* CodeExchange.proves(posing.state, finished ?? "", own),
            ];
          }),
        );
        const ends = yield* CodeExchange.proves(state, finished ?? "", own);
        return { ends, told: [...new Set(told.map((each) => JSON.stringify(each)))] };
      }),
    );
    expect(outcomes).toEqual({ ends: true, told: ["[null,false]"] });
  });

  it("fails on a message it can't read, as many times as it is sent one, and goes on working", async () => {
    const own = session();
    const right = code("K7M4QX");
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const read = yield* Effect.forEach(Array.from({ length: 500 }), (_, index) =>
          CodeExchange.challenge(
            right,
            NodeCrypto.randomBytes([0, 1, 95, 96, 97, 2000][index % 6]!).toString("base64url"),
            own,
          ).pipe(Effect.match({ onSuccess: () => "answered", onFailure: (error) => error })),
        );
        const after = yield* exchange({ shown: right, typed: right, here: own, there: own });
        return { read: [...new Set(read)], after: after.finished !== undefined };
      }),
    );
    expect(outcome.after).toBe(true);
    expect(outcome.read).toContain("unreadable");
  });
});
