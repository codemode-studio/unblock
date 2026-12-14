import * as KernelClient from "@unblock/client";
import { RemoteDialer } from "@unblock/kernel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { KeyPair } from "./identity.ts";
import * as Remote from "./remote.ts";

const { ANSWER_LIMIT, DialAnswerTooLarge, DialFailed, DialLost } = RemoteDialer;

/** How long trying every address may take in all, as `un connect` gives it. */
const ALL_ADDRESSES = "30 seconds";

type Failure = Effect.Error<ReturnType<typeof Remote.connect>>;

const failed = (urls: ReadonlyArray<string>, error: Failure) => {
  const reason = (() => {
    switch (error._tag) {
      case "CantReach":
      case "Declined":
        return "cant-reach" as const;
      case "WrongMachine":
        return "wrong-machine" as const;
      case "KeyExchangeRefused":
      case "HandshakeFailed":
      case "CryptoUnavailable":
        return "handshake" as const;
      case "NoAnswer":
        return "no-answer" as const;
      case "ConnectionLost":
      case "RemoteLeft":
        return "lost" as const;
      case "RemoteRefused":
        return "refused" as const;
    }
  })();
  return new DialFailed({
    reason,
    ...(error._tag === "RemoteRefused" ? { refusal: error.reason } : {}),
    urls,
    detail: error.message,
  });
};

/**
 * Dials other kernels with this kernel's `key`: `Remote.connect` at each
 * address in turn, moving past one only when it can't be reached, with every
 * answer line cut at `ANSWER_LIMIT`.
 */
export const layer = (key: KeyPair) =>
  Layer.succeed(RemoteDialer.RemoteDialer, {
    dial: ({ urls, pin, open }) =>
      Effect.gen(function* () {
        let openingAt: string | undefined;
        const found = yield* Remote.firstOf(
          urls,
          (url, reachWithin) =>
            Remote.connect({
              url,
              key,
              pin,
              open: () => {
                openingAt = url;
                return open;
              },
              reachWithin,
              answerLimit: ANSWER_LIMIT,
            }),
          (error) => error._tag === "CantReach",
        ).pipe(
          Effect.mapError((error) => failed(urls, error)),
          Effect.timeoutOrElse({
            duration: ALL_ADDRESSES,
            orElse: () =>
              Effect.fail(
                openingAt === undefined
                  ? failed(urls, new Remote.CantReach({ url: urls.join(", ") }))
                  : new DialFailed({
                      reason: "no-answer",
                      urls,
                      detail: `The machine at ${openingAt} took the connection but didn't answer before the deadline.`,
                    }),
              ),
          }),
        );
        if (found._tag === "Unreached") {
          return yield* failed(
            urls,
            found.passed.at(-1)?.error ?? new Remote.CantReach({ url: urls.join(", ") }),
          );
        }
        const { url, value } = found;
        const client = Context.get(value.client, KernelClient.KernelClient);
        return {
          machine: value.kernel,
          accepted: value.accepted,
          url,
          invoke: (id, input, caller) =>
            client["command.invoke"]({ id, input, caller }).pipe(
              Effect.catchTag("RpcClientError", () =>
                Effect.fail(value.cut() ? new DialAnswerTooLarge({ url }) : new DialLost({ url })),
              ),
              Effect.catchTag("CredentialInvalid", () => Effect.fail(new DialLost({ url }))),
            ),
        };
      }),
    leave: (urls, id) =>
      Remote.firstOf(
        urls,
        (url, reachWithin) =>
          Remote.connect({
            url,
            key,
            pin: { _tag: "Key", id },
            open: { _tag: "Leave" },
            reachWithin,
          }),
        (error) => error._tag === "CantReach",
      ).pipe(
        Effect.scoped,
        Effect.map(() => "unreachable" as const),
        Effect.catch((error) =>
          Effect.succeed(
            error._tag === "RemoteLeft"
              ? ("left" as const)
              : error._tag === "RemoteRefused" && error.reason === "unpaired"
                ? ("unpaired" as const)
                : ("unreachable" as const),
          ),
        ),
        Effect.timeoutOrElse({
          duration: ALL_ADDRESSES,
          orElse: () => Effect.succeed("unreachable" as const),
        }),
      ),
  });
