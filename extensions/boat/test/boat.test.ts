import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as Boat from "../src/boat.ts";

const id = "bx_23456789";
const sandbox = { id, name: "Unblock", access: "owner", state: "idle", snapshots: true };
const token = "boat_fake_secret";
const boat = Boat.make(() => Effect.succeed(Redacted.make(token)));
const access = { sshUser: "user", machineIp: "203.0.113.10", hostKey: "ssh-ed25519 AAAA" };

const server = (...answers: (object | Error)[]) => {
  const calls = vi.fn(async (_url: string, _init: RequestInit) => {
    const answer = answers.shift();
    if (answer === undefined || answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    return Response.json({ ok: true, ...answer });
  });
  vi.stubGlobal("fetch", calls);
  return calls.mock.calls;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Boat sandboxes", () => {
  it.effect(
    "reads the current access token for each operation and keeps credentials out of failures",
    () =>
      Effect.gen(function* () {
        let current = token;
        const provider = Boat.make(() => Effect.sync(() => Redacted.make(current)));
        const calls = server(
          new Response(token, { status: 401 }),
          { sandboxes: [{ id: token }] },
          { sandboxes: [] },
        );
        const denied = yield* Effect.flip(provider.list());
        const malformed = yield* Effect.flip(provider.list());
        expect(JSON.stringify([denied, malformed])).not.toContain(token);
        current = "boat_new";
        expect(yield* provider.list()).toEqual([]);
        expect(calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual([
          "Bearer " + token,
          "Bearer " + token,
          "Bearer boat_new",
        ]);
      }),
  );

  it.effect(
    "distinguishes duplicate names across pages without authorizing access or leaking desktop URLs",
    () =>
      Effect.gen(function* () {
        const calls = server(
          {
            sandboxes: [
              { ...sandbox, desktopUrl: "https://example.com/?token=private" },
              { ...sandbox, access: "view" },
            ],
            pageInfo: { hasMore: true, nextCursor: "a+b=" },
          },
          {
            sandboxes: [
              { ...sandbox, id: "bx_2345678a", state: "archived", access: "use" },
              { ...sandbox, id: "bx_2345678b", state: "archiving" },
              { ...sandbox, id: "bx_2345678c", name: "Studio", state: "provisioning" },
              { ...sandbox, id: "bx_2345678d", state: "archived", dataExpiredAt: "2026-06-01" },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          },
          { user: { zeroDataRetention: false } },
        );
        expect(yield* boat.list()).toMatchObject([
          { id, name: "Unblock (bx_23456789)", state: "running" },
          { id: "bx_2345678a", name: "Unblock (bx_2345678a)", state: "stopped" },
          { id: "bx_2345678b", name: "Unblock (bx_2345678b)", state: "stopping" },
          { id: "bx_2345678c", name: "Studio", state: "starting" },
          { id: "bx_2345678d", name: "Unblock (bx_2345678d)", state: "unavailable" },
        ]);
        expect(calls.map(([url, init]) => [init.method, url])).toEqual([
          ["GET", "https://boat.dev/api/v1/sandboxes?limit=200&include=awakeSince"],
          ["GET", "https://boat.dev/api/v1/sandboxes?limit=200&include=awakeSince&cursor=a%2Bb%3D"],
          ["GET", "https://boat.dev/api/v1/me"],
        ]);
      }),
  );

  it.effect("only offers Stop for the owner's recoverable disks", () =>
    Effect.gen(function* () {
      const sandboxes = [
        sandbox,
        { ...sandbox, id: "bx_2345678a", access: "use" },
        { ...sandbox, id: "bx_2345678b", snapshots: false },
      ];
      server(
        { sandboxes },
        { user: { zeroDataRetention: false } },
        { sandboxes },
        { user: { zeroDataRetention: true } },
      );
      expect((yield* boat.list()).map((row) => row.canStop)).toEqual([true, false, false]);
      expect((yield* boat.list()).map((row) => row.canStop)).toEqual([false, false, false]);
    }),
  );

  it.effect("does not wake a stopped sandbox or authorize a mismatched or private sandbox", () =>
    Effect.gen(function* () {
      const calls = server(
        { sandbox: { ...sandbox, state: "archived" } },
        { sandbox: { ...sandbox, id: "bx_2345678a" } },
        { sandbox: { ...sandbox, access: "view" } },
      );
      yield* Effect.flip(boat.authorize("../me", "key"));
      for (let n = 0; n < 3; n++) yield* Effect.flip(boat.authorize(id, "key"));
      expect(calls.map(([, init]) => init.method)).toEqual(["GET", "GET", "GET"]);
    }),
  );

  it.effect(
    "authorizes the same public key at the new endpoint and host key after a cold resume",
    () =>
      Effect.gen(function* () {
        const calls = server(
          { sandbox },
          access,
          { sandbox },
          { user: { zeroDataRetention: false } },
          { id, status: "archiving" },
          { sandbox: { ...sandbox, state: "archived" } },
          { id, status: "resuming" },
          { sandbox: { ...sandbox, state: "ready" } },
          { ...access, sshEndpoint: "203.0.113.42:22001", hostKey: "ssh-ed25519 BBBB" },
        );
        expect(yield* boat.authorize(id, "key")).toEqual({
          host: access.machineIp,
          port: 22,
          user: "user",
          hostKey: access.hostKey,
        });
        yield* boat.stop(id);
        yield* boat.resume(id);
        expect(yield* boat.authorize(id, "key")).toEqual({
          host: "203.0.113.42",
          port: 22001,
          user: "user",
          hostKey: "ssh-ed25519 BBBB",
        });
        const writes = calls.filter(([, init]) => init.method === "POST");
        expect(writes.map(([url, init]) => [new URL(url).pathname, init.body])).toEqual([
          [`/api/v1/sandboxes/${id}/sshkey`, '{"key":"key"}'],
          [`/api/v1/sandboxes/${id}/stop`, "{}"],
          [`/api/v1/sandboxes/${id}/resume`, "{}"],
          [`/api/v1/sandboxes/${id}/sshkey`, '{"key":"key"}'],
        ]);
      }),
  );

  it.effect("rejects a missing host key or broken forwarded address even with a machine IP", () =>
    Effect.gen(function* () {
      const calls = server(
        { sandbox },
        { ...access, hostKey: undefined },
        { sandbox },
        { ...access, sshEndpoint: "203.0.113.42:66000" },
      );
      yield* Effect.flip(boat.authorize(id, "key"));
      yield* Effect.flip(boat.authorize(id, "key"));
      expect(calls).toHaveLength(4);
    }),
  );

  it.effect("never stops if a disk could be lost or its retention cannot be verified", () =>
    Effect.gen(function* () {
      const calls = server(
        { sandbox: { ...sandbox, snapshots: false } },
        { sandbox: { ...sandbox, access: "use" } },
        { sandbox },
        { user: { zeroDataRetention: true } },
        { sandbox },
        new Response(null, { status: 403 }),
      );
      for (let n = 0; n < 4; n++) yield* Effect.flip(boat.stop(id));
      expect(calls.map(([, init]) => init.method)).toEqual(Array(6).fill("GET"));
    }),
  );

  it.effect(
    "reconciles a lost resume response on the next attempt without sending a second write",
    () =>
      Effect.gen(function* () {
        const calls = server({ sandbox: { ...sandbox, state: "archived" } }, new Error(token), {
          sandbox: { ...sandbox, state: "provisioning" },
        });
        const error = yield* Effect.flip(boat.resume(id));
        expect(error.reason).not.toContain(token);
        yield* boat.resume(id);
        expect(calls.map(([, init]) => init.method)).toEqual(["GET", "POST", "GET"]);
      }),
  );

  it.effect("aborts a stalled request when its deadline elapses", () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<AbortSignal>();
      vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => {
        if (signal) Deferred.doneUnsafe(sent, Effect.succeed(signal));
        return new Promise(() => {});
      });
      const pending = yield* Effect.forkChild(Effect.flip(boat.list()));
      const signal = yield* Deferred.await(sent);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(pending);
      expect(signal.aborted).toBe(true);
    }),
  );
});
