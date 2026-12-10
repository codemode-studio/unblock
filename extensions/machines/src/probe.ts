import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { CHANNEL_SUBPROTOCOL, type ProbeResult } from "@unblock/contracts/machine";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export const PROBE_DEADLINE = "2 seconds";
export const PROBES_AT_ONCE = 8;
export const CACHE_LIFE_MS = 60_000;

/** Where to probe `url`, only when it is exactly `ws://host:port/ws`. */
const asked = (url: string) => {
  if (!URL.canParse(url) || /[?#@]/.test(url)) return undefined;
  const parsed = new URL(url);
  if (
    parsed.protocol !== "ws:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/ws" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return undefined;
  }
  return {
    host: parsed.hostname.replace(/^\[(.*)\]$/, "$1"),
    port: Number(parsed.port || 80),
    path: "/ws",
  };
};

/**
 * Asks `url` for a WebSocket upgrade to `unblock.1` and nothing more: no
 * `Origin`, no credentials, no TLS, no opening line. It stops at the reply's
 * status line and headers, never reading a body, and gives up after
 * `PROBE_DEADLINE`. Only `ws://host:port/ws` URLs are probed: no other path,
 * query, fragment or user info.
 */
export const probe = (url: string): Effect.Effect<ProbeResult> => {
  const target = asked(url);
  if (target === undefined) return Effect.succeed("not-probed");
  return Effect.callback<ProbeResult>((resume) => {
    const request = NodeHttp.request({
      ...target,
      method: "GET",
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": NodeCrypto.randomBytes(16).toString("base64"),
        "Sec-WebSocket-Protocol": CHANNEL_SUBPROTOCOL,
      },
    });
    request.once("upgrade", (response, socket) => {
      socket.destroy();
      const protocol = response.headers["sec-websocket-protocol"];
      resume(Effect.succeed(protocol === CHANNEL_SUBPROTOCOL ? "unblock" : "other"));
    });
    request.once("response", (response) => {
      response.destroy();
      request.destroy();
      resume(Effect.succeed("other"));
    });
    request.once("error", (error: NodeJS.ErrnoException) => {
      resume(Effect.succeed(error.code === "ECONNREFUSED" ? "none" : "no-answer"));
    });
    request.end();
    return Effect.sync(() => request.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: PROBE_DEADLINE,
      orElse: () => Effect.succeed<ProbeResult>("no-answer"),
    }),
  );
};

/**
 * Probes for `machines.nearby`: at most `PROBES_AT_ONCE` at a time, each URL's
 * answer kept for `CACHE_LIFE_MS`, and callers asking for the same URL at once
 * share one probe. A probe runs in `scope`, so a caller that goes away doesn't
 * end it for the others.
 */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const permits = yield* Semaphore.make(PROBES_AT_ONCE);
  const answers = new Map<
    string,
    { readonly at: number; readonly result: Deferred.Deferred<ProbeResult> }
  >();

  const answer = (url: string, refresh: boolean) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const [key, kept] of answers) {
        if (now - kept.at >= CACHE_LIFE_MS && Deferred.isDoneUnsafe(kept.result)) {
          answers.delete(key);
        }
      }
      const kept = answers.get(url);
      if (kept !== undefined && (!refresh || !Deferred.isDoneUnsafe(kept.result))) {
        return yield* Deferred.await(kept.result);
      }
      const result = yield* Deferred.make<ProbeResult>();
      answers.set(url, { at: now, result });
      yield* permits.withPermit(probe(url)).pipe(
        Effect.flatMap((found) => Deferred.succeed(result, found)),
        Effect.forkIn(scope),
      );
      return yield* Deferred.await(result);
    });

  /** What `addresses` answer, in order, stopping at the first that answers at all. */
  const first = (addresses: ReadonlyArray<string>, refresh: boolean) =>
    Effect.gen(function* () {
      let found: ProbeResult = "not-probed";
      for (const url of addresses) {
        if (asked(url) === undefined) continue;
        found = yield* answer(url, refresh);
        if (found !== "no-answer") return found;
      }
      return found;
    });

  return { first };
});
