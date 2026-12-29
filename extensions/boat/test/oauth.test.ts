import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as OAuth from "../src/oauth.ts";

const request = globalThis.fetch;
const locationOf = (url: string) => {
  const params = new URL(url).searchParams;
  const callback = new URL(params.get("redirect_uri") ?? "");
  expect(callback.hostname).toBe("localhost");
  callback.search = new URLSearchParams({
    state: params.get("state") ?? "",
    iss: "https://boat.dev",
    code: "ok",
  }).toString();
  return callback;
};
const space = (initial?: string) => {
  let saved = initial;
  return {
    get: () => Effect.sync(() => saved),
    set: (_name: string, value: string) =>
      Effect.sync(() => {
        saved = value;
      }),
    remove: () =>
      Effect.sync(() => {
        saved = undefined;
      }),
  };
};
const reply = (refresh: string, scope = "sandbox.read ssh") =>
  Response.json({
    access_token: "boat_access",
    refresh_token: refresh,
    scope,
    expires_in: 3600,
    token_type: "Bearer",
  });
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Boat OAuth", () => {
  it.effect(
    "binds a single callback to this login, exchanges the matching verifier and enforces partial consent",
    () =>
      Effect.gen(function* () {
        const secrets = space();
        const { account, access } = yield* OAuth.make(secrets);
        const { url, flow } = yield* account.signIn;
        const authorize = new URL(url);
        const callback = locationOf(url);
        const params = authorize.searchParams;
        expect(authorize.origin).toBe("https://boat.dev");
        expect(params.get("code_challenge_method")).toBe("S256");
        expect(params.has("code_verifier")).toBe(false);
        expect(params.has("client_secret")).toBe(false);
        const send = vi.fn(async (_url: string, _init: RequestInit) => reply("boatrt_first"));
        vi.stubGlobal("fetch", send);
        for (const [name, value] of [
          ["iss", "https://example.org"],
          ["state", "wrong"],
          ["code", "duplicate"],
        ] as const) {
          const wrong = new URL(callback);
          if (name === "code") wrong.searchParams.append(name, value);
          else wrong.searchParams.set(name, value);
          expect((yield* Effect.promise(() => request(wrong))).status).toBe(400);
        }
        expect(send).not.toHaveBeenCalled();
        expect((yield* Effect.promise(() => request(callback))).status).toBe(200);
        yield* account.wait(flow);
        yield* Effect.flip(account.wait(flow));
        expect(send).toHaveBeenCalledTimes(1);
        const grant = new URLSearchParams(String(send.mock.calls[0]?.[1].body));
        expect(grant.has("client_secret")).toBe(false);
        expect(grant.get("redirect_uri")).toBe(params.get("redirect_uri"));
        expect(
          createHash("sha256")
            .update(grant.get("code_verifier") ?? "")
            .digest("base64url"),
        ).toBe(params.get("code_challenge"));
        expect(yield* secrets.get()).toBe("boatrt_first");
        expect(yield* account.status).toEqual({
          signedIn: true,
          canList: true,
          canConnect: true,
          canStop: false,
          canResume: false,
        });
        yield* Effect.flip(access("canStop"));
        yield* Effect.flip(access("canResume"));
        expect(Redacted.value(yield* access("canConnect"))).toBe("boat_access");
      }),
  );
  it.effect("cancels abandoned callbacks and never exchanges a denied login", () =>
    Effect.gen(function* () {
      const { account } = yield* OAuth.make(space());
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      const first = yield* account.signIn;
      yield* account.cancel(first.flow);
      yield* Effect.flip(account.wait(first.flow));
      const denied = yield* account.signIn;
      const url = locationOf(denied.url);
      url.searchParams.delete("code");
      url.searchParams.set("error", "access_denied");
      yield* Effect.promise(() => request(url));
      yield* Effect.flip(account.wait(denied.flow));
      expect((yield* account.status).signedIn).toBe(false);
      expect(send).not.toHaveBeenCalled();
    }),
  );
  it.effect(
    "rotates once for concurrent reads, restores a space after restart and revokes the latest grant",
    () =>
      Effect.gen(function* () {
        const secrets = space("boatrt_original");
        const grants: string[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
          const form = new URLSearchParams(String(init.body));
          grants.push(form.get("refresh_token") ?? form.get("token") ?? "");
          if (url.endsWith("/revoke")) return new Response(null, { status: 200 });
          return reply("boatrt_" + grants.length);
        });
        const first = yield* OAuth.make(secrets);
        const other = yield* OAuth.make(space());
        expect((yield* other.account.status).signedIn).toBe(false);
        yield* first.account.status;
        yield* TestClock.adjust("1 hour");
        yield* Effect.all(
          [first.account.status, first.access("canConnect"), first.access("canList")],
          { concurrency: "unbounded" },
        );
        expect(grants).toEqual(["boatrt_original", "boatrt_1"]);
        const restarted = yield* OAuth.make(secrets);
        yield* restarted.account.status;
        yield* restarted.account.signOut;
        expect(grants).toEqual(["boatrt_original", "boatrt_1", "boatrt_2", "boatrt_3"]);
        expect((yield* restarted.account.status).signedIn).toBe(false);
        expect(yield* secrets.get()).toBeUndefined();
      }),
  );
  it.effect(
    "recovers a lost rotation reply using the same grant and signs out locally when revocation fails",
    () =>
      Effect.gen(function* () {
        const secrets = space("boatrt_original");
        const { account } = yield* OAuth.make(secrets);
        const requests: string[] = [];
        vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
          requests.push(String(init.body));
          if (requests.length === 2) return reply("boatrt_rotated");
          throw new Error("Offline");
        });
        expect((yield* account.status).signedIn).toBe(true);
        expect(requests[0]).toBe(requests[1]);
        yield* Effect.flip(account.signOut);
        expect(requests[2]).toBe("token=boatrt_rotated");
        expect((yield* account.status).signedIn).toBe(false);
      }),
  );
  it.effect(
    "forgets revoked grants and keeps a network failure from deleting a usable session",
    () =>
      Effect.gen(function* () {
        const secrets = space("boatrt_saved");
        const { account } = yield* OAuth.make(secrets);
        vi.stubGlobal("fetch", async () => {
          throw new Error("boatrt_saved");
        });
        const offline = yield* account.status;
        expect(offline).toMatchObject({
          signedIn: true,
          canList: false,
          error: expect.any(String),
        });
        expect(JSON.stringify(offline)).not.toContain("boatrt_saved");
        expect(yield* secrets.get()).toBe("boatrt_saved");
        vi.stubGlobal("fetch", async () =>
          Response.json({ error: "invalid_grant" }, { status: 400 }),
        );
        expect((yield* account.status).signedIn).toBe(false);
        expect(yield* secrets.get()).toBeUndefined();
      }),
  );
});
