import * as NodeCrypto from "node:crypto";

import type { Secrets } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "vite-plus/test";

import type * as Trigger from "../src/trigger.ts";
import * as Webhook from "../src/webhook.ts";

const memorySecrets = () => {
  const map = new Map<string, string>();
  let awaited: { readonly ending: string; readonly read: Deferred.Deferred<void> } | undefined;
  const service: Secrets.Secrets["Service"] = {
    get: (name) =>
      Effect.sync(() => {
        if (awaited !== undefined && name.endsWith(awaited.ending)) {
          Deferred.doneUnsafe(awaited.read, Exit.void);
          awaited = undefined;
        }
        return map.get(name);
      }),
    set: (name, value) =>
      Effect.sync(() => {
        map.set(name, value);
      }),
    remove: (name) =>
      Effect.sync(() => {
        map.delete(name);
      }),
  };
  /** Resolves when the next secret whose name ends with `ending` is read. */
  const nextRead = (ending: string) =>
    Effect.sync(() => {
      const read = Deferred.makeUnsafe<void>();
      awaited = { ending, read };
      return Deferred.await(read);
    });
  return { map, service, nextRead };
};

const hmac = (secret: string, body: string, encoding: "hex" | "base64" = "hex") =>
  NodeCrypto.createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest(encoding);

describe("webhook trigger", () => {
  it("validates webhook trigger fields and rejects unknown or unsafe paths", async () => {
    const valid = await Effect.runPromise(
      Webhook.check({
        id: "t1",
        kind: "webhook",
        signature: { header: "X-Hub-Signature-256", prefix: "sha256=", encoding: "hex" },
        headers: { "X-GitHub-Event": ["push", "pull_request"] },
        match: { action: "opened", "pull_request.draft": false },
        idempotencyHeader: "X-GitHub-Delivery",
      }),
    );
    expect(valid).toEqual({
      id: "t1",
      kind: "webhook",
      signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
      headers: { "x-github-event": ["push", "pull_request"] },
      match: { action: "opened", "pull_request.draft": false },
      idempotencyHeader: "x-github-delivery",
    });

    const cases: ReadonlyArray<Trigger.Trigger> = [
      { id: "t1", kind: "webhook", unknownField: true },
      { id: "t1", kind: "webhook", signature: { header: "bad header!" } },
      { id: "t1", kind: "webhook", signature: { header: "x-sig", encoding: "utf8" } },
      { id: "t1", kind: "webhook", headers: { authorization: "Bearer x" } },
      { id: "t1", kind: "webhook", match: { "__proto__.polluted": true } },
      { id: "t1", kind: "webhook", match: { "a.constructor.b": "x" } },
      { id: "t1", kind: "webhook", idempotencyHeader: "authorization" },
      {
        id: "t1",
        kind: "webhook",
        signature: { header: "x-sig" },
        idempotencyHeader: "X-Sig",
      },
    ];
    const exits = await Promise.all(cases.map((bad) => Effect.runPromiseExit(Webhook.check(bad))));
    for (const exit of exits) {
      expect(exit._tag).toBe("Failure");
    }
  });

  it("listens only while armed, authenticates bearer + HMAC, filters, deduplicates, strips secrets and stops cleanly", async () => {
    const { map: secretMap, service: secrets, nextRead } = memorySecrets();
    const trigger: Trigger.Trigger = {
      id: "gh",
      kind: "webhook",
      signature: { header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
      headers: { "x-github-event": ["pull_request"] },
      match: { action: "opened", "pull_request.draft": false },
    };
    const automationId = "automation-11111111-1111-4111-8111-111111111111";

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* Webhook.make({
            secrets,
            bind: Effect.succeed({ host: "127.0.0.1", port: 0 }),
          });
          const armed = yield* SubscriptionRef.make<ReadonlyArray<Trigger.Armed>>([]);
          const firings = yield* Queue.unbounded<Trigger.Firing>();
          let failNextFire = false;
          let holdNextFire:
            | {
                readonly entered: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
                readonly fail: boolean;
              }
            | undefined;
          yield* service.implementation.follow!(SubscriptionRef.changes(armed), (firing) =>
            Effect.gen(function* () {
              if (firing.verifyDispatch !== undefined && !(yield* firing.verifyDispatch())) return;
              if (holdNextFire !== undefined) {
                const hold = holdNextFire;
                holdNextFire = undefined;
                yield* Deferred.succeed(hold.entered, undefined);
                yield* Deferred.await(hold.release);
                if (hold.fail) return yield* Effect.die("held storage failure");
              }
              if (failNextFire) {
                failNextFire = false;
                return yield* Effect.die("simulated storage failure");
              }
              yield* Queue.offer(firings, firing);
            }),
          );

          // Disabled before arming: not listening, token still minted cleanly.
          const beforeArm = yield* service.endpoint({
            automationId,
            triggerId: "gh",
            enabled: false,
            trigger,
          });
          expect(beforeArm.listening).toBe(false);
          expect(beforeArm.url).toBeNull();
          expect(beforeArm.token.length).toBeGreaterThanOrEqual(32);

          // Arm the trigger and inspect live endpoint.
          yield* SubscriptionRef.set(armed, [
            { automationId, projectId: "project:unblock", trigger },
          ]);
          const live = yield* service.endpoint({
            automationId,
            triggerId: "gh",
            enabled: true,
            trigger,
          });
          expect(live.listening).toBe(true);
          expect(live.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/webhooks\//);
          expect(live.hasSigningSecret).toBe(false);
          const url = live.url!;

          // GET is rejected with 405.
          const wrongMethod = yield* Effect.promise(() => fetch(url, { method: "GET" }));
          expect(wrongMethod.status).toBe(405);

          // A URL that does not parse is the sender's mistake, not a server error.
          const malformed = yield* Effect.promise(() =>
            fetch(`${new URL(url).origin}//`, { method: "POST" }),
          );
          expect(malformed.status).toBe(400);
          expect(yield* Effect.promise(() => malformed.text())).not.toContain("TypeError");

          // Unknown route is 404.
          const notFound = yield* Effect.promise(() =>
            fetch(url.replace("/gh", "/missing"), { method: "POST" }),
          );
          expect(notFound.status).toBe(404);

          // Missing token is 401.
          const noToken = yield* Effect.promise(() => fetch(url, { method: "POST", body: "{}" }));
          expect(noToken.status).toBe(401);

          // Valid token but HMAC secret not configured yet -> fails closed with 401.
          const noHmacSecret = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${live.token}`,
                "content-type": "application/json",
              },
              body: "{}",
            }),
          );
          expect(noHmacSecret.status).toBe(401);

          // Configure HMAC signing secret.
          const configured = yield* service.endpoint({
            automationId,
            triggerId: "gh",
            enabled: true,
            trigger,
            signingSecret: "top-secret-hmac-key",
          });
          expect(configured.hasSigningSecret).toBe(true);

          const payload = JSON.stringify({
            action: "opened",
            pull_request: { number: 42, draft: false, title: "Add webhooks" },
          });

          // Bad HMAC fails with 401.
          const badHmac = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${configured.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-hub-signature-256": `sha256=${hmac("wrong-secret", payload)}`,
              },
              body: payload,
            }),
          );
          expect(badHmac.status).toBe(401);

          // Valid token + HMAC but non-matching header -> 202 filtered, no firing.
          const filteredBody = JSON.stringify({ action: "opened", pull_request: { draft: true } });
          const filtered = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${configured.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", filteredBody)}`,
              },
              body: filteredBody,
            }),
          );
          expect(filtered.status).toBe(202);
          expect(yield* Effect.promise(() => filtered.json())).toEqual({
            accepted: false,
            filtered: true,
          });

          // Valid delivery via query ?token= + HMAC + sensitive headers -> fires with credentials stripped.
          const deliveryUrl = `${url}?token=${encodeURIComponent(configured.token)}&source=github`;
          const accepted = yield* Effect.promise(() =>
            fetch(deliveryUrl, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-100",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
                cookie: "session=super-secret",
                "x-api-key": "raw-api-key",
              },
              body: payload,
            }),
          );
          expect(accepted.status).toBe(202);
          const fired = yield* Queue.take(firings);

          // Duplicate delivery with same x-github-delivery -> 200 duplicate, no second firing.
          const duplicate = yield* Effect.promise(() =>
            fetch(deliveryUrl, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-100",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(duplicate.status).toBe(200);
          expect(yield* Effect.promise(() => duplicate.json())).toEqual({
            accepted: true,
            duplicate: true,
            automationId,
            triggerId: "gh",
          });

          // Invalid JSON -> 400.
          const badJsonBody = "{not-json";
          const badJson = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${configured.token}`,
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", badJsonBody)}`,
              },
              body: badJsonBody,
            }),
          );
          expect(badJson.status).toBe(400);

          // Oversized body -> 413.
          const huge = "x".repeat(Webhook.MAX_BODY_BYTES + 128);
          const tooLarge = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${configured.token}`,
                "content-type": "text/plain",
              },
              body: huge,
            }),
          );
          expect(tooLarge.status).toBe(413);

          // Rotating token invalidates the previous token without consuming deliveryId.
          const rotated = yield* service.endpoint({
            automationId,
            triggerId: "gh",
            enabled: true,
            trigger,
            rotateToken: true,
          });
          expect(rotated.token).not.toBe(configured.token);
          const oldToken = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${configured.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-retry-200",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(oldToken.status).toBe(401);

          // Retrying the same deliveryId with the new token succeeds and fires once.
          const retried = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${rotated.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-retry-200",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(retried.status).toBe(202);
          const retriedFired = yield* Queue.take(firings);
          expect(retriedFired.eventKey).toBe("webhook:deliv-retry-200");

          // A storage/dispatch failure after verifyDispatch returns 500 and releases deliveryId so retry succeeds.
          failNextFire = true;
          const storageFailed = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${rotated.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-storage-500",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(storageFailed.status).toBe(500);
          const afterStorageFailure = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${rotated.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": "deliv-storage-500",
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(afterStorageFailure.status).toBe(202);
          const recoveredFired = yield* Queue.take(firings);
          expect(recoveredFired.eventKey).toBe("webhook:deliv-storage-500");

          // P2-2: concurrent duplicate arriving while first attempt is in flight and fails (500)
          // waits for release instead of receiving a false 200 duplicate, then succeeds (202).
          const entered = Deferred.makeUnsafe<void>();
          const release = Deferred.makeUnsafe<void>();
          holdNextFire = { entered, release, fail: true };
          const req1Promise = fetch(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${rotated.token}`,
              "content-type": "application/json",
              "x-github-event": "pull_request",
              "x-github-delivery": "deliv-concurrent-race",
              "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
            },
            body: payload,
          });
          yield* Deferred.await(entered);
          const secondVerified = yield* nextRead(".hmac");
          const req2Promise = fetch(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${rotated.token}`,
              "content-type": "application/json",
              "x-github-event": "pull_request",
              "x-github-delivery": "deliv-concurrent-race",
              "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
            },
            body: payload,
          });
          yield* secondVerified;
          yield* Deferred.succeed(release, undefined);
          const [res1, res2] = yield* Effect.promise(() => Promise.all([req1Promise, req2Promise]));
          expect(res1.status).toBe(500);
          expect(res2.status).toBe(202);
          const concurrentFired = yield* Queue.take(firings);
          expect(concurrentFired.eventKey).toBe("webhook:deliv-concurrent-race");

          // P2-8: two distinct delivery IDs sharing the first 128 characters do not collide.
          const prefix = "d".repeat(130);
          const long1 = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${rotated.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": `${prefix}-alpha`,
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          const long2 = yield* Effect.promise(() =>
            fetch(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${rotated.token}`,
                "content-type": "application/json",
                "x-github-event": "pull_request",
                "x-github-delivery": `${prefix}-beta`,
                "x-hub-signature-256": `sha256=${hmac("top-secret-hmac-key", payload)}`,
              },
              body: payload,
            }),
          );
          expect(long1.status).toBe(202);
          expect(long2.status).toBe(202);
          const longFired1 = yield* Queue.take(firings);
          const longFired2 = yield* Queue.take(firings);
          expect(longFired1.eventKey).not.toBe(longFired2.eventKey);

          // Resetting credentials rotates token, clears signing secret, and allows reused delivery ids.
          yield* service.resetCredentials(automationId, "gh");
          const recreated = yield* service.endpoint({
            automationId,
            triggerId: "gh",
            enabled: true,
            trigger,
          });
          expect(recreated.token).not.toBe(rotated.token);
          expect(recreated.hasSigningSecret).toBe(false);

          // Cleanup removes both secrets.
          yield* service.cleanup(automationId, "gh");
          expect(secretMap.size).toBe(0);

          // Disarming closes the listener cleanly.
          yield* SubscriptionRef.set(armed, []);
          const remainingCount = yield* Queue.size(firings);
          return { fired, remainingCount, url };
        }),
      ),
    );

    expect(result.remainingCount).toBe(0);
    expect(result.fired.automationId).toBe(automationId);
    expect(result.fired.triggerId).toBe("gh");
    expect(result.fired.eventKey).toBe("webhook:deliv-100");
    const serialized = JSON.stringify(result.fired.data);
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("raw-api-key");
    expect(serialized).not.toContain("x-hub-signature-256");
    expect(serialized).not.toContain("top-secret-hmac-key");
    expect(result.fired.data).toEqual(
      expect.objectContaining({
        method: "POST",
        deliveryId: "deliv-100",
        query: { source: "github" },
        body: {
          action: "opened",
          pull_request: { number: 42, draft: false, title: "Add webhooks" },
        },
      }),
    );

    // Server is closed after scope exit.
    await expect(fetch(result.url, { method: "POST" })).rejects.toThrow();
  });
});
