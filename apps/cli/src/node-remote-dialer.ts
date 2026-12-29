import * as KernelClient from "@unblock/client";
import { PROTOCOL_VERSION } from "@unblock/contracts/kernel";
import { RemoteDialer } from "@unblock/kernel";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { KeyPair } from "./identity.ts";
import * as Remote from "./remote.ts";

const { ANSWER_LIMIT, DialAnswerTooLarge, DialFailed, DialLost } = RemoteDialer;

/** How long trying every address may take in all, as `un connect` gives it. */
const ALL_ADDRESSES = "30 seconds";

type Failure = Effect.Error<ReturnType<typeof Remote.connect>>;

/** Items of one stream held for its reader, so all a reopened thread missed stays together. */
const STREAM_BUFFER = 256;

const failed = (urls: ReadonlyArray<string>, error: Failure) => {
  const reason = (() => {
    switch (error._tag) {
      case "CantReach":
      case "Declined":
        return "cant-reach" as const;
      case "WrongMachine":
        return "wrong-machine" as const;
      case "CodeRefused":
        return "code-refused" as const;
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

/** An address nothing was written to, since nothing answered there or another machine did. */
const elsewhere = (error: Failure) => error._tag === "CantReach" || error._tag === "WrongMachine";

/**
 * Dials other kernels with this kernel's `key`: `Remote.connect` at each
 * address, moving past one that can't be reached or where another machine
 * answers, with every answer line cut at `lineLimit`.
 */
export const layer = (key: KeyPair) =>
  Layer.succeed(RemoteDialer.RemoteDialer, {
    dial: ({ urls, pin, open, lineLimit = ANSWER_LIMIT }) =>
      Effect.gen(function* () {
        let openingAt: string | undefined;
        const found = yield* Remote.firstOf(
          urls,
          (url, turn) =>
            Remote.connect({
              url,
              key,
              pin,
              open: () => {
                openingAt = url;
                return open;
              },
              ...turn,
              answerLimit: lineLimit,
            }),
          elsewhere,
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
            found.passed.find(({ error }) => error._tag === "CantReach")?.error ??
              found.passed.at(-1)?.error ??
              new Remote.CantReach({ url: urls.join(", ") }),
          );
        }
        const { url, value } = found;
        const client = Context.get(value.client, KernelClient.KernelClient);
        const lost = () => (value.cut() ? new DialAnswerTooLarge({ url }) : new DialLost({ url }));
        /** A machine that stops may interrupt what it was answering before it ends the connection. */
        const interruptedThere = <E>(cause: Cause.Cause<E>) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.fail(new DialLost({ url }))
            : Effect.failCause(cause);
        return {
          machine: value.kernel,
          accepted: value.accepted,
          url,
          ended: value.ended,
          name: client["kernel.hello"]({ protocol: PROTOCOL_VERSION }).pipe(
            Effect.map(({ machine }) => machine.name),
            Effect.orElseSucceed(() => undefined),
          ),
          invoke: (id, input, caller) =>
            client["command.invoke"]({ id, input, caller }).pipe(
              Effect.catchTag("RpcClientError", () => Effect.fail(lost())),
              Effect.catchTag("CredentialInvalid", () => Effect.fail(new DialLost({ url }))),
              Effect.catchCause(interruptedThere),
            ),
          subscribe: (subscription, caller) =>
            client["stream.subscribe"](
              { ...subscription, caller },
              { streamBufferSize: STREAM_BUFFER },
            ).pipe(
              Stream.catchTag("RpcClientError", () => Stream.fail(lost())),
              Stream.catchTag("CredentialInvalid", () => Stream.fail(new DialLost({ url }))),
              Stream.catchCause((cause) => Stream.fromEffect(interruptedThere(cause))),
            ),
        };
      }),
    leave: (urls, id, pairedAt) =>
      Remote.firstOf(
        urls,
        (url, turn) =>
          Remote.connect({
            url,
            key,
            pin: { _tag: "Key", id },
            open: { _tag: "Leave", ...(pairedAt === undefined ? {} : { pairedAt }) },
            ...turn,
          }),
        elsewhere,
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
