import * as NodeCrypto from "node:crypto";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import {
  type AccessEvent,
  DeviceId,
  type DeviceKind,
  MachineId,
  phraseOf,
  type ShortCode,
} from "@unblock/contracts/machine";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as CodeExchange from "../src/code-exchange.ts";
import { Devices, MachineIdentity, RemoteListener, Settings } from "../src/index.ts";

const newKey = () =>
  Schema.decodeSync(DeviceId)(`ed25519:${NodeCrypto.randomBytes(32).toString("base64url")}`);
const MACHINE = Schema.decodeSync(MachineId)(newKey());
const owner: Caller = { who: "person", level: "full-access" };
const manifest = { name: "machines", version: "1.0.0", capabilities: ["devices" as const] };
const machines = Schema.decodeSync(ExtensionId)("machines");

/**
 * A kernel's device list kept in `files`, so a second run reads what the first
 * wrote. Each write waits for `writes` when it is given.
 */
const devicesIn = (files: Map<string, string>, writes?: Effect.Effect<void>) =>
  Devices.layer.pipe(
    Layer.provide(Layer.succeed(MachineIdentity.MachineIdentity, { id: MACHINE })),
    Layer.provide(
      Layer.succeed(RemoteListener.RemoteListener, {
        listen: () => Effect.die("This test does not listen."),
      }),
    ),
    Layer.provide(Layer.succeed(Devices.DevicesConfig, { file: "devices.json" })),
    Layer.provide(
      Layer.succeed(Settings.SecretStore, {
        read: (path) => Effect.sync(() => files.get(path)),
        write: (path, value) =>
          Effect.andThen(
            writes ?? Effect.void,
            Effect.sync(() => void files.set(path, value)),
          ),
        remove: (path) => Effect.sync(() => void files.delete(path)),
      }),
    ),
  );

const run = <A, E>(
  effect: Effect.Effect<A, E, Devices.Devices | Scope.Scope>,
  files = new Map<string, string>(),
  writes?: Effect.Effect<void>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(devicesIn(files, writes)),
      Effect.scoped,
      Effect.provide(TestClock.layer()),
    ),
  );

const machine = Effect.map(Devices.Devices, (devices) =>
  devices.forExtension({ id: machines, manifest }),
);

const peer = (key = newKey(), address: string = NodeCrypto.randomUUID()): Devices.Peer => ({
  key,
  binding: NodeCrypto.randomBytes(8),
  route: "direct",
  address,
});

const settledLevel = (admitted: Devices.Admitted) => ({ accepted: admitted.device.level });

/** The level a connection got, or the refusal it got, its scope closed again. */
const tried = (at: Devices.Peer, open: Devices.Entry) =>
  Effect.flatMap(Devices.Devices, (devices) =>
    devices
      .admit(at, open, () => Effect.void)
      .pipe(
        Effect.match({ onSuccess: settledLevel, onFailure: (refusal) => refusal }),
        Effect.scoped,
      ),
  );

/** Admits `at` in a scope the test closes, as a connection that stays open. */
const held = (at: Devices.Peer) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const devices = yield* Devices.Devices;
    const admitted = yield* devices
      .admit(at, { _tag: "Connect" }, () => Effect.void)
      .pipe(Scope.provide(scope));
    return { ...admitted, close: Scope.close(scope, Exit.void) };
  });

const paired = (at: Devices.Peer, level: Caller["level"] = "auto") =>
  Effect.gen(function* () {
    const { code } = yield* (yield* machine).pair({ level, by: owner });
    return yield* tried(at, { _tag: "Redeem", code, name: "laptop" });
  });

/** Asks for approval from `at` and resolves once the request is listed. */
const asking = (at: Devices.Peer) =>
  Effect.gen(function* () {
    const devices = yield* Devices.Devices;
    const listed = yield* Deferred.make<Devices.Waiting>();
    const fiber = yield* devices
      .admit(at, { _tag: "Request", name: "phone" }, (reply) => Deferred.succeed(listed, reply))
      .pipe(
        Effect.match({ onSuccess: settledLevel, onFailure: (refusal) => refusal }),
        Effect.scoped,
        Effect.forkChild,
      );
    const waiting = yield* Effect.raceFirst(Deferred.await(listed), Fiber.join(fiber));
    return { fiber, request: "request" in waiting ? waiting.request : undefined };
  });

/** The access feed from after its snapshot. */
const feed = Effect.gen(function* () {
  const events = yield* Queue.unbounded<AccessEvent>();
  yield* (yield* machine).access.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  yield* Queue.take(events);
  const next = <Tag extends AccessEvent["_tag"]>(tag: Tag) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        if (event._tag === tag) return event as Extract<AccessEvent, { _tag: Tag }>;
      }
    });
  return next;
});

const codeInvalid = Devices.refused("code-invalid");

const swapped = (code: string, prefix: string) => `${prefix}${code.slice(3)}`;

/** What each of `callers` got from `each`: "done", or the tag of its failure. */
const tags = <B, E extends { readonly _tag: string }>(
  callers: ReadonlyArray<B>,
  each: (by: B) => Effect.Effect<unknown, E>,
) =>
  Effect.forEach(callers, (by) =>
    Effect.match(each(by), { onSuccess: () => "done", onFailure: (error) => error._tag }),
  );

describe("Devices", () => {
  it("pairs a device once per code, on the key TLS proved, and refuses every invalid code alike", async () => {
    const laptop = peer();
    const phone = peer();

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const { code } = yield* service.pair({ level: "auto", by: owner });
        const fingerprint = code.split("-")[1];
        const first = yield* tried(laptop, { _tag: "Redeem", code, name: "laptop" });
        const listed = yield* service.devices;
        const again = yield* tried(phone, { _tag: "Redeem", code, name: "phone" });
        const unknown = yield* tried(phone, {
          _tag: "Redeem",
          code: `un1-${fingerprint}-${"a".repeat(16)}`,
          name: "phone",
        });
        const bound = yield* service.pair({ level: "auto", by: owner, forDevice: laptop.key });
        const otherKey = yield* tried(phone, { _tag: "Redeem", code: bound.code, name: "phone" });
        const boundAfter = yield* tried(laptop, {
          _tag: "Redeem",
          code: bound.code,
          name: "laptop",
        });
        const late = yield* service.pair({ level: "auto", by: owner });
        yield* TestClock.adjust("5 minutes");
        const expired = yield* tried(phone, { _tag: "Redeem", code: late.code, name: "phone" });
        return { first, listed, refusals: [again, unknown, otherKey, boundAfter, expired] };
      }),
    );

    expect(result.first).toEqual({ accepted: "auto" });
    expect(result.listed).toMatchObject([
      {
        id: laptop.key,
        name: "laptop",
        level: "auto",
        pairedBy: "code",
        grantedBy: "local",
        granter: { who: "person" },
      },
    ]);
    expect(result.refusals).toEqual(Array(5).fill(codeInvalid));
  });

  it("never lets a code or an approval grant more than its granter has", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const by: Caller = { who: "person", level: "auto", device: newKey() };
        const code = yield* Effect.flip(service.pair({ level: "full-access", by }));
        const { request } = yield* asking(peer());
        const approval = yield* Effect.flip(
          service.approve(request!, { level: "full-access", by }),
        );
        return { code: code._tag, approval: approval._tag };
      }),
    );

    expect(result).toEqual({ code: "LevelTooHigh", approval: "LevelTooHigh" });
  });

  it("lists a request with its phrase and source address, and ends it when it is approved, denied, left for five minutes or its connection closes", async () => {
    const first = peer();

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const next = yield* feed;

        const approved = yield* asking(first);
        const added = yield* next("RequestAdded");
        yield* service.approve(approved.request!, { level: "read-only", by: owner });
        const approval = {
          admitted: yield* Fiber.join(approved.fiber),
          outcome: (yield* next("RequestEnded")).outcome,
        };

        const denied = yield* asking(peer());
        yield* service.deny(denied.request!);
        const denial = {
          admitted: yield* Fiber.join(denied.fiber),
          outcome: (yield* next("RequestEnded")).outcome,
        };

        const forgotten = yield* asking(peer());
        yield* TestClock.adjust("5 minutes");
        const timeout = {
          admitted: yield* Fiber.join(forgotten.fiber),
          outcome: (yield* next("RequestEnded")).outcome,
        };

        const closed = yield* asking(peer());
        yield* Fiber.interrupt(closed.fiber);
        const withdrawal = {
          outcome: (yield* next("RequestEnded")).outcome,
          approveLater: (yield* Effect.flip(
            service.approve(closed.request!, { level: "read-only", by: owner }),
          )).message,
        };

        return {
          phrase: added.request.phrase,
          address: added.request.address,
          approval,
          denial,
          timeout,
          withdrawal,
        };
      }),
    );

    expect(result).toEqual({
      phrase: phraseOf(first.binding),
      address: first.address,
      approval: { admitted: { accepted: "read-only" }, outcome: "approved" },
      denial: { admitted: Devices.refused("denied"), outcome: "denied" },
      timeout: { admitted: Devices.refused("timed-out"), outcome: "expired" },
      withdrawal: { outcome: "withdrawn", approveLater: "That request is no longer waiting." },
    });
  });

  it("lets two requests wait from one address and eight in all, refuses past either, and lets a device replace its own", async () => {
    const repeated = peer(newKey(), "10.0.0.1");

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const original = yield* asking(repeated);
        yield* asking(peer(newKey(), "10.0.0.1"));
        const third = yield* asking(peer(newKey(), "10.0.0.1"));
        for (let index = 0; index < 6; index++) yield* asking(peer());
        const ninth = yield* asking(peer());
        const replacement = yield* asking(repeated);
        return {
          third: yield* Fiber.join(third.fiber),
          ninth: yield* Fiber.join(ninth.fiber),
          original: yield* Fiber.join(original.fiber),
          waiting: (yield* service.requests).length,
          replaced: replacement.request !== undefined,
        };
      }),
    );

    expect(result).toEqual({
      third: Devices.refused("busy"),
      ninth: Devices.refused("busy"),
      original: Devices.refused("busy", "A newer request from this device replaced this one."),
      waiting: 8,
      replaced: true,
    });
  });

  it("pairs an approved device once, as approved, when its request is withdrawn while the approval is saved", async () => {
    const writing = Deferred.makeUnsafe<void>();
    const saved = Deferred.makeUnsafe<void>();
    const writes = Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(saved));

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const next = yield* feed;
        const phone = yield* asking(peer());
        const approval = yield* service
          .approve(phone.request!, { level: "read-only", by: owner })
          .pipe(Effect.forkChild);
        yield* Deferred.await(writing);
        yield* Fiber.interrupt(phone.fiber);
        yield* Deferred.succeed(saved, undefined);
        return {
          approved: (yield* Fiber.join(approval)).name,
          outcome: (yield* next("RequestEnded")).outcome,
          later: (yield* Effect.flip(
            service.approve(phone.request!, { level: "read-only", by: owner }),
          ))._tag,
          devices: (yield* service.devices).length,
        };
      }),
      new Map(),
      writes,
    );

    expect(result).toEqual({
      approved: "phone",
      outcome: "approved",
      later: "RequestNotWaiting",
      devices: 1,
    });
  });

  it("records who granted a device: an agent and its thread, or the device that approved it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const agent: Caller = { who: "agent", level: "full-access", thread: "t1", space: "work" };
        const { code } = yield* service.pair({ level: "auto", by: agent });
        const laptop = peer();
        yield* tried(laptop, { _tag: "Redeem", code, name: "laptop" });
        const approver: Caller = { who: "person", level: "full-access", device: laptop.key };
        const { request } = yield* asking(peer());
        const phone = yield* service.approve(request!, { level: "read-only", by: approver });
        const [first] = yield* service.devices;
        return { laptop: first, phone, approver: laptop.key };
      }),
    );

    expect(result.laptop).toMatchObject({
      grantedBy: "local",
      granter: { who: "agent", thread: "t1" },
    });
    expect(result.laptop?.granter).not.toHaveProperty("space");
    expect(result.phone).toMatchObject({
      grantedBy: result.approver,
      granter: { who: "person", device: result.approver },
    });
  });

  it("gives a subscriber that falls behind a fresh snapshot instead of an ever longer queue", async () => {
    const result = await run(
      Effect.gen(function* () {
        const hold = yield* Deferred.make<void>();
        const seen = yield* Queue.unbounded<AccessEvent>();
        yield* (yield* machine).access.pipe(
          Stream.runForEach((event) =>
            Effect.andThen(Queue.offer(seen, event), Deferred.await(hold)),
          ),
          Effect.forkScoped,
        );
        yield* Queue.take(seen);
        for (let index = 0; index < 150; index++) {
          const { fiber } = yield* asking(peer());
          yield* Fiber.interrupt(fiber);
        }
        yield* Deferred.succeed(hold, undefined);
        return (yield* Queue.take(seen))._tag;
      }),
    );

    expect(result).toBe("Snapshot");
  });

  it("refuses an unknown key, the machine's own key and a device unused for thirty days, but not one that stays connected", async () => {
    const laptop = peer();
    const phone = peer();

    const result = await run(
      Effect.gen(function* () {
        const unpaired = yield* tried(peer(), { _tag: "Connect" });
        const self = yield* tried(
          { ...peer(), key: Schema.decodeSync(DeviceId)(MACHINE) },
          { _tag: "Connect" },
        );
        yield* paired(laptop);
        yield* paired(phone);
        const connection = yield* held(laptop);
        yield* TestClock.adjust("31 days");
        yield* connection.close;
        return {
          unpaired,
          self,
          unused: yield* tried(phone, { _tag: "Connect" }),
          connected: yield* tried(laptop, { _tag: "Connect" }),
        };
      }),
    );

    expect(result).toEqual({
      unpaired: Devices.refused("unpaired"),
      self: Devices.refused("self"),
      unused: Devices.refused("expired"),
      connected: { accepted: "auto" },
    });
  });

  it("narrows only downward, and narrowing or forgetting ends the device's connections", async () => {
    const laptop = peer();

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        yield* paired(laptop);
        const before = yield* held(laptop);
        const wider = (yield* Effect.flip(service.narrow(laptop.key, "full-access")))._tag;
        yield* service.narrow(laptop.key, "read-only");
        yield* before.ended;
        const narrowed = yield* held(laptop);
        yield* service.forget(laptop.key);
        yield* narrowed.ended;
        return {
          wider,
          narrowedTo: narrowed.device.level,
          afterForget: yield* tried(laptop, { _tag: "Connect" }),
        };
      }),
    );

    expect(result).toEqual({
      wider: "NotNarrower",
      narrowedTo: "read-only",
      afterForget: Devices.refused("unpaired"),
    });
  });

  it("returns a failed redemption's slot before the connection scope closes", async () => {
    const laptop = peer();
    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        yield* paired(laptop);
        for (let index = 0; index < 15; index++) yield* held(laptop);
        const invalid = yield* Effect.flip(
          devices.admit(
            laptop,
            { _tag: "Redeem", code: "invalid", name: "laptop" },
            () => Effect.void,
          ),
        );
        return { invalid, next: yield* tried(laptop, { _tag: "Connect" }) };
      }),
    );
    expect(result).toMatchObject({
      invalid: { reason: "code-invalid" },
      next: { accepted: "auto" },
    });
  });

  it("keeps each device to sixteen connections without replacing its grant at capacity", async () => {
    const laptop = peer();
    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        yield* paired(laptop);
        const pending = yield* asking(laptop);
        const first = yield* held(laptop);
        for (let index = 1; index < 16; index++) yield* held(laptop);
        const approval = yield* Effect.result(
          service.approve(pending.request!, { level: "read-only", by: owner }),
        );
        const { code } = yield* service.pair({ level: "read-only", by: owner });
        const redeem = tried(laptop, { _tag: "Redeem", code, name: "again" });
        const busy = yield* tried(laptop, { _tag: "Connect" });
        const refused = yield* redeem;
        const previous = (yield* service.devices)[0]!.level;
        yield* first.close;
        return {
          busy,
          refused,
          previous,
          approval: approval._tag,
          waiting: yield* Fiber.join(pending.fiber),
          retry: yield* redeem,
        };
      }),
    );
    expect(result).toMatchObject({
      busy: { reason: "busy" },
      refused: { reason: "busy" },
      previous: "auto",
      approval: "Failure",
      waiting: { reason: "busy" },
      retry: { accepted: "read-only" },
    });
  });

  it("doesn't count the connections of a machine linked with full access", async () => {
    const result = await run(
      Effect.forEach(["full-access", "auto-accept-edits"] as const, (level) =>
        Effect.gen(function* () {
          const macbook = peer();
          const { code } = yield* (yield* machine).pair({ level, by: owner, kind: "link" });
          yield* tried(macbook, { _tag: "Redeem", code, name: "macbook" });
          for (let index = 0; index < 16; index++) yield* held(macbook);
          return yield* tried(macbook, { _tag: "Connect" });
        }),
      ),
    );
    expect(result).toMatchObject([{ accepted: "full-access" }, { reason: "busy" }]);
  });

  it("leaves a link unpaired and its code usable when all 256 connections are taken", async () => {
    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        const full = yield* Scope.make();
        for (let index = 0; index < 16; index++) {
          const client = peer();
          yield* paired(client);
          for (let n = 0; n < 16; n++) {
            yield* devices
              .admit(client, { _tag: "Connect" }, () => Effect.void)
              .pipe(Scope.provide(full));
          }
        }
        const bot = peer();
        const { code } = yield* (yield* machine).pair({
          level: "read-only",
          by: owner,
          kind: "link",
        });
        const redeem = tried(bot, { _tag: "Redeem", code, name: "box" });
        const refused = yield* redeem;
        yield* Scope.close(full, Exit.void);
        return {
          refused,
          beforeRetry: yield* tried(bot, { _tag: "Connect" }),
          retry: yield* redeem,
        };
      }),
    );
    expect(result).toMatchObject({
      refused: { _tag: "Refused", reason: "busy" },
      beforeRetry: { _tag: "Refused", reason: "unpaired" },
      retry: { accepted: "read-only" },
    });
  });

  it("keeps paired devices across a restart, and refuses everyone without writing when the file is unreadable", async () => {
    const laptop = peer();
    const files = new Map<string, string>();
    await run(paired(laptop), files);
    const afterRestart = await run(tried(laptop, { _tag: "Connect" }), files);
    files.set("devices.json", "{ not json");

    const broken = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        return {
          connect: yield* tried(laptop, { _tag: "Connect" }),
          pair: (yield* Effect.flip(service.pair({ level: "read-only", by: owner })))._tag,
          forget: (yield* Effect.flip(service.forget(laptop.key)))._tag,
        };
      }),
      files,
    );

    expect(afterRestart).toEqual({ accepted: "auto" });
    expect(broken).toEqual({
      connect: Devices.refused("unavailable"),
      pair: "DevicesUnavailable",
      forget: "DevicesUnavailable",
    });
    expect(files.get("devices.json")).toBe("{ not json");
  });

  it("refuses everyone when a saved name holds control characters, and says which file", async () => {
    const laptop = peer();
    const files = new Map<string, string>();
    await run(paired(laptop), files);
    const saved = JSON.parse(files.get("devices.json")!) as { devices: Array<{ name: string }> };
    saved.devices[0]!.name = "\u001b[2Klaptop";
    files.set("devices.json", JSON.stringify(saved));

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        return {
          connect: yield* tried(laptop, { _tag: "Connect" }),
          listed: (yield* Effect.flip(service.devices)).message,
        };
      }),
      files,
    );

    expect(result).toEqual({
      connect: Devices.refused("unavailable"),
      listed: expect.stringMatching(/^The paired devices in devices\.json can't be used: /),
    });
  });

  it("mints link codes as ul1 and consumes a code sent under the other kind's prefix", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const link = yield* service.pair({ level: "auto-accept-edits", by: owner, kind: "link" });
        const client = yield* service.pair({ level: "auto", by: owner });
        const linkAsClient = yield* tried(peer(), {
          _tag: "Redeem",
          code: swapped(link.code, "un1"),
          name: "fsearch",
        });
        const clientAsLink = yield* tried(peer(), {
          _tag: "Redeem",
          code: swapped(client.code, "ul1"),
          name: "laptop",
        });
        const linkAfter = yield* tried(peer(), {
          _tag: "Redeem",
          code: link.code,
          name: "fsearch",
        });
        const clientAfter = yield* tried(peer(), {
          _tag: "Redeem",
          code: client.code,
          name: "laptop",
        });
        const fresh = yield* service.pair({ level: "auto-accept-edits", by: owner, kind: "link" });
        const bot = peer();
        const linked = yield* tried(bot, { _tag: "Redeem", code: fresh.code, name: "fsearch" });
        return {
          prefixes: [link.code.slice(0, 4), client.code.slice(0, 4)],
          refusals: [linkAsClient, clientAsLink, linkAfter, clientAfter],
          linked,
          kind: (yield* service.devices).find((each) => each.id === bot.key)?.kind,
        };
      }),
    );

    expect(result).toEqual({
      prefixes: ["ul1-", "un1-"],
      refusals: Array(4).fill(codeInvalid),
      linked: { accepted: "auto-accept-edits" },
      kind: "link",
    });
  });

  it("changes a paired key's kind only with a local person's code, and says what it replaced", async () => {
    const bot = peer();
    const laptop = peer();
    const agent: Caller = { who: "agent", level: "full-access" };

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const devices = yield* Devices.Devices;
        const redeem = (at: Devices.Peer, code: string) =>
          devices
            .admit(at, { _tag: "Redeem", code, name: "box" }, () => Effect.void)
            .pipe(
              Effect.match({
                onSuccess: (admitted) => ({ replaced: admitted.replaced }),
                onFailure: (refusal) => refusal,
              }),
              Effect.scoped,
            );
        const kinds = () =>
          Effect.map(service.devices, (all) => all.map((each) => [each.name, each.kind]));
        yield* redeem(
          bot,
          (yield* service.pair({ level: "auto-accept-edits", by: owner, kind: "link" })).code,
        );
        const byAgent = yield* redeem(
          bot,
          (yield* service.pair({ level: "auto", by: agent })).code,
        );
        const keptLink = yield* kinds();
        const byOwner = yield* redeem(
          bot,
          (yield* service.pair({ level: "auto", by: owner })).code,
        );
        yield* redeem(laptop, (yield* service.pair({ level: "auto", by: agent })).code);
        const relinked = yield* redeem(
          laptop,
          (yield* service.pair({ level: "auto-accept-edits", by: owner, kind: "link" })).code,
        );
        return { byAgent, keptLink, byOwner, relinked, after: yield* kinds() };
      }),
    );

    expect(result).toEqual({
      byAgent: codeInvalid,
      keptLink: [["box", "link"]],
      byOwner: { replaced: "link" },
      relinked: { replaced: "client" },
      after: [
        ["box", "client"],
        ["box", "link"],
      ],
    });
  });

  it("refuses to approve a request from a linked key", async () => {
    const bot = peer();

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const { code } = yield* service.pair({
          level: "auto-accept-edits",
          by: owner,
          kind: "link",
        });
        yield* tried(bot, { _tag: "Redeem", code, name: "fsearch" });
        const { request } = yield* asking(bot);
        const approval = yield* Effect.flip(
          service.approve(request!, { level: "read-only", by: owner }),
        );
        return { approval: approval.message, waiting: (yield* service.requests).length };
      }),
    );

    expect(result).toEqual({
      approval:
        "This key is linked here as fsearch. A request can't change that; pair it with a code from `un pair`, or unlink it first.",
      waiting: 1,
    });
  });

  it("lets only a local person mint link codes and narrow or forget a linked machine, and work from a link manage no device", async () => {
    const bot = peer();
    const notPeople: Array<Caller | undefined> = [
      { who: "agent", level: "full-access" },
      { who: "person", level: "full-access", device: newKey() },
      { who: "person", level: "auto" },
      undefined,
    ];
    const origin: Caller = {
      who: "agent",
      level: "full-access",
      origin: { link: bot.key, label: "fsearch" },
    };

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const { code } = yield* service.pair({
          level: "auto-accept-edits",
          by: owner,
          kind: "link",
        });
        yield* tried(bot, { _tag: "Redeem", code, name: "fsearch" });
        const codes = yield* tags(
          notPeople.flatMap((by) => (by ? [by] : [])),
          (by) => service.pair({ level: "read-only", by, kind: "link" }),
        );
        const narrows = yield* tags(notPeople, (by) => service.narrow(bot.key, "read-only", by));
        const forgets = yield* tags(notPeople, (by) => service.forget(bot.key, by));
        const { request } = yield* asking(peer());
        const attempts: Array<Effect.Effect<unknown, { readonly message: string }>> = [
          service.pair({ level: "read-only", by: origin }),
          service.pair({ level: "read-only", by: origin, kind: "link" }),
          service.approve(request!, { level: "read-only", by: origin }),
          service.deny(request!, origin),
          service.narrow(bot.key, "read-only", origin),
          service.forget(bot.key, origin),
        ];
        const fromOrigin = yield* Effect.forEach(attempts, (attempt) =>
          Effect.match(attempt, { onSuccess: () => "done", onFailure: (e) => e.message }),
        );
        const narrowed = yield* service.narrow(bot.key, "read-only", owner);
        yield* service.forget(bot.key, owner);
        return { codes, narrows, forgets, fromOrigin, narrowed: narrowed.level };
      }),
    );

    expect(result).toEqual({
      codes: Array(3).fill("LinkNeedsPerson"),
      narrows: Array(4).fill("LinkNeedsPerson"),
      forgets: Array(4).fill("LinkNeedsPerson"),
      fromOrigin: Array(6).fill(
        "Work that came through fsearch's link can't pair, approve, narrow or forget devices here.",
      ),
      narrowed: "read-only",
    });
  });

  it("unpairs a key that asks to leave and ends every connection it has", async () => {
    const laptop = peer();

    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        yield* paired(laptop);
        const first = yield* held(laptop);
        const second = yield* held(laptop);
        const left = yield* devices.leave(laptop);
        yield* first.ended;
        yield* second.ended;
        return {
          left,
          again: yield* Effect.flip(devices.leave(laptop)),
          devices: (yield* (yield* machine).devices).length,
        };
      }),
    );

    expect(result).toEqual({
      left: { _tag: "Left" },
      again: Devices.refused("unpaired"),
      devices: 0,
    });
  });

  it("reports a link's level now, never auto, and none once it is forgotten, has expired or the key is a client", async () => {
    const bot = peer();
    const monodrive = peer();
    const laptop = peer();

    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        const service = yield* machine;
        const linked = (at: Devices.Peer, level: Caller["level"]) =>
          Effect.flatMap(service.pair({ level, by: owner, kind: "link" }), ({ code }) =>
            tried(at, { _tag: "Redeem", code, name: "fsearch" }),
          );
        yield* linked(bot, "full-access");
        yield* linked(monodrive, "auto-accept-edits");
        yield* paired(laptop);
        const atFirst = yield* devices.linkLevelOf(bot.key);
        const atAuto = [
          (yield* Effect.flip(service.pair({ level: "auto", by: owner, kind: "link" }))).message,
          (yield* Effect.flip(service.narrow(bot.key, "auto", owner))).message,
        ];
        yield* service.narrow(bot.key, "auto-accept-edits", owner);
        const narrowed = yield* devices.linkLevelOf(bot.key);
        yield* service.forget(bot.key, owner);
        const forgotten = yield* devices.linkLevelOf(bot.key);
        const client = yield* devices.linkLevelOf(laptop.key);
        const before = yield* devices.linkLevelOf(monodrive.key);
        yield* TestClock.adjust("31 days");
        return {
          atAuto,
          levels: [atFirst, narrowed, forgotten, client, before],
          expired: yield* devices.linkLevelOf(monodrive.key),
        };
      }),
    );

    expect(result).toEqual({
      atAuto: Array(2).fill(
        "A link is at most auto-accept-edits, or full-access. Until agents run isolated, a link at auto could run shell commands here without anyone approving them.",
      ),
      levels: ["full-access", "auto-accept-edits", undefined, undefined, "auto-accept-edits"],
      expired: undefined,
    });
  });

  it("tells an extension its machine's id but nothing else without the devices capability", async () => {
    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        const service = devices.forExtension({
          id: machines,
          manifest: { name: "machines", version: "1.0.0" },
        });
        return { id: service.id, devices: (yield* Effect.flip(service.devices))._tag };
      }),
    );

    expect(result).toEqual({ id: MACHINE, devices: "MachineNotAllowed" });
  });

  it("returns an opaque invitationId only to a local full-access person, revokes pending invites without unpairing existing connections or writing to storage, and is harmless when already redeemed or expired", async () => {
    const files = new Map<string, string>();
    const laptop = peer();
    const bot = peer();
    const other = peer();

    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const shared = yield* service.pair({ level: "auto-accept-edits", by: owner });
        const auto = yield* service.pair({ level: "auto", by: owner });
        const link = yield* service.pair({ level: "full-access", by: owner, kind: "link" });
        const nonLocalHumans: ReadonlyArray<Caller> = [
          { who: "agent", level: "full-access" },
          { who: "person", level: "full-access", device: newKey() },
          { who: "person", level: "auto" },
          { who: "person", level: "full-access", thread: "t1" },
          { who: "bot", level: "full-access" },
        ];
        const nonHumanIds = yield* Effect.forEach(nonLocalHumans, (by) =>
          Effect.map(service.pair({ level: "read-only", by }), (pairing) => pairing.invitationId),
        );

        const filesBeforeRedeem = files.size;
        const revokedShared = yield* service.revokeInvitation!(shared.invitationId!, owner);
        const revokedSharedAgain = yield* service.revokeInvitation!(shared.invitationId!, owner);
        const redeemSharedClient = yield* tried(other, {
          _tag: "Redeem",
          code: shared.code,
          name: "other",
        });
        const redeemSharedLink = yield* tried(bot, {
          _tag: "Redeem",
          code: shared.code,
          name: "bot",
          kind: "link",
        });

        const nextEvent = yield* feed;
        const revokedByRawCode = yield* service.revokeInvitation!(auto.code, owner);
        const redeemedAuto = yield* tried(laptop, {
          _tag: "Redeem",
          code: auto.code,
          name: "laptop",
        });
        const live = yield* held(laptop);
        const consumed = yield* nextEvent("DeviceChanged");
        const revokedAfterRedeem = yield* service.revokeInvitation!(auto.invitationId!, owner);

        const replacement = yield* service.pair({
          level: "read-only",
          by: owner,
          forDevice: laptop.key,
        });
        const revokedReplacement = yield* service.revokeInvitation!(
          replacement.invitationId!,
          owner,
        );
        const redeemReplacement = yield* tried(laptop, {
          _tag: "Redeem",
          code: replacement.code,
          name: "laptop",
        });
        const stillConnected = yield* tried(laptop, { _tag: "Connect" });
        const liveStillOpen = yield* Effect.raceFirst(
          Effect.as(live.ended, false),
          Effect.succeed(true),
        );
        yield* live.close;

        const revokedLink = yield* service.revokeInvitation!(link.invitationId!, owner);
        const redeemRevokedLink = yield* tried(bot, {
          _tag: "Redeem",
          code: link.code,
          name: "bot",
        });

        const expiring = yield* service.pair({ level: "read-only", by: owner });
        yield* TestClock.adjust("5 minutes");
        const revokedExpired = yield* service.revokeInvitation!(expiring.invitationId!, owner);
        const revokedUnknown = yield* service.revokeInvitation!("no-such-invitation", owner);
        const saved = files.get("devices.json") ?? "";

        return {
          sharedId: shared.invitationId,
          consumedMatch: consumed.invitationId === auto.invitationId,
          sharedCode: shared.code,
          boundPrefix: replacement.code.slice(0, 4),
          autoId: auto.invitationId,
          linkId: link.invitationId,
          nonHumanIds,
          filesBeforeRedeem,
          revokedShared,
          revokedSharedAgain,
          redeemSharedClient,
          redeemSharedLink,
          revokedByRawCode,
          redeemedAuto,
          revokedAfterRedeem,
          revokedReplacement,
          redeemReplacement,
          stillConnected,
          liveStillOpen,
          pairedCount: (yield* service.devices).length,
          revokedLink,
          redeemRevokedLink,
          revokedExpired,
          revokedUnknown,
          leaksInFile:
            saved.includes(shared.invitationId ?? "missing") ||
            saved.includes(auto.invitationId ?? "missing") ||
            saved.includes(auto.code.split("-")[2] ?? "missing"),
        };
      }),
      files,
    );

    const sharedSecret = result.sharedCode.split("-")[2] ?? "";
    expect(result.sharedCode.slice(0, 4)).toBe("ui1-");
    expect(result.consumedMatch).toBe(true);
    expect(result.boundPrefix).toBe("un1-");
    expect(typeof result.sharedId).toBe("string");
    expect(result.sharedId!.length).toBeGreaterThan(0);
    expect(result.sharedId).not.toBe(result.sharedCode);
    expect(result.sharedId).not.toContain(sharedSecret);
    expect(result.autoId).toBeDefined();
    expect(result.autoId).not.toBe(result.sharedId);
    expect(result.linkId).toBeDefined();
    expect(result.nonHumanIds).toEqual(Array(5).fill(undefined));
    expect({
      filesBeforeRedeem: result.filesBeforeRedeem,
      revokedShared: result.revokedShared,
      revokedSharedAgain: result.revokedSharedAgain,
      redeemSharedClient: result.redeemSharedClient,
      redeemSharedLink: result.redeemSharedLink,
      revokedByRawCode: result.revokedByRawCode,
      redeemedAuto: result.redeemedAuto,
      revokedAfterRedeem: result.revokedAfterRedeem,
      revokedReplacement: result.revokedReplacement,
      redeemReplacement: result.redeemReplacement,
      stillConnected: result.stillConnected,
      liveStillOpen: result.liveStillOpen,
      pairedCount: result.pairedCount,
      revokedLink: result.revokedLink,
      redeemRevokedLink: result.redeemRevokedLink,
      revokedExpired: result.revokedExpired,
      revokedUnknown: result.revokedUnknown,
      leaksInFile: result.leaksInFile,
    }).toEqual({
      filesBeforeRedeem: 0,
      revokedShared: { revoked: true },
      revokedSharedAgain: { revoked: false },
      redeemSharedClient: codeInvalid,
      redeemSharedLink: codeInvalid,
      revokedByRawCode: { revoked: false },
      redeemedAuto: { accepted: "auto" },
      revokedAfterRedeem: { revoked: false },
      revokedReplacement: { revoked: true },
      redeemReplacement: codeInvalid,
      stillConnected: { accepted: "auto" },
      liveStillOpen: true,
      pairedCount: 1,
      revokedLink: { revoked: true },
      redeemRevokedLink: codeInvalid,
      revokedExpired: { revoked: false },
      revokedUnknown: { revoked: false },
      leaksInFile: false,
    });
  });

  it("refuses invitation revocation from non-local-human callers and extensions without devices capability, and keeps trial services side-effect free", async () => {
    const bot = peer();
    const origin: Caller = {
      who: "agent",
      level: "full-access",
      origin: { link: newKey(), label: "fsearch" },
    };
    const notLocalHumans: ReadonlyArray<Caller> = [
      { who: "agent", level: "full-access" },
      { who: "person", level: "full-access", device: newKey() },
      { who: "person", level: "auto" },
      { who: "person", level: "full-access", thread: "t1" },
      { who: "bot", level: "full-access" },
    ];

    const result = await run(
      Effect.gen(function* () {
        const devices = yield* Devices.Devices;
        const service = yield* machine;
        const pending = yield* service.pair({ level: "auto-accept-edits", by: owner });
        const refused = yield* tags(notLocalHumans, (by) =>
          service.revokeInvitation!(pending.invitationId!, by),
        );
        const refusedMessages = yield* Effect.forEach(notLocalHumans, (by) =>
          Effect.map(
            Effect.flip(service.revokeInvitation!(pending.invitationId!, by)),
            (e) => e.message,
          ),
        );
        const fromOrigin = (yield* Effect.flip(
          service.revokeInvitation!(pending.invitationId!, origin),
        ))._tag;

        const noCap = devices.forExtension({
          id: machines,
          manifest: { name: "machines", version: "1.0.0" },
        });
        const withoutCap = (yield* Effect.flip(
          noCap.revokeInvitation!(pending.invitationId!, owner),
        ))._tag;

        const trial = devices.forTrial({ id: machines, manifest });
        const trialPair = yield* trial.pair({ level: "auto-accept-edits", by: owner });
        const trialPairAgent = yield* trial.pair({
          level: "read-only",
          by: { who: "agent", level: "full-access" },
        });
        const redeemTrial = yield* tried(peer(), {
          _tag: "Redeem",
          code: trialPair.code,
          name: "trial",
        });
        const trialRevoke = yield* trial.revokeInvitation!(pending.invitationId!, owner);
        const trialRevokeAgent = (yield* Effect.flip(
          trial.revokeInvitation!(pending.invitationId!, { who: "agent", level: "full-access" }),
        ))._tag;

        const redeemedReal = yield* tried(bot, {
          _tag: "Redeem",
          code: pending.code,
          name: "bot",
          kind: "link",
        });
        return {
          refused,
          leaksSecret: refusedMessages.some(
            (message) =>
              message.includes(pending.code) || message.includes(pending.invitationId ?? "missing"),
          ),
          fromOrigin,
          withoutCap,
          trialHasId:
            typeof trialPair.invitationId === "string" && trialPair.invitationId.length > 0,
          trialAgentId: trialPairAgent.invitationId,
          redeemTrial,
          trialRevoke,
          trialRevokeAgent,
          redeemedReal,
        };
      }),
    );

    expect(result).toEqual({
      refused: Array(5).fill("InvitationNeedsPerson"),
      leaksSecret: false,
      fromOrigin: "OriginManagesNoDevice",
      withoutCap: "MachineNotAllowed",
      trialHasId: true,
      trialAgentId: undefined,
      redeemTrial: codeInvalid,
      trialRevoke: { revoked: false },
      trialRevokeAgent: "InvitationNeedsPerson",
      redeemedReal: { accepted: "auto-accept-edits" },
    });
  });
});

/** Types `code` at `at`, holding its proof back until `proof` when given, and says how it went. */
const typing = (
  at: Devices.Peer,
  code: ShortCode,
  options: { readonly proof?: Effect.Effect<void>; readonly kind?: DeviceKind } = {},
) =>
  Effect.gen(function* () {
    const devices = yield* Devices.Devices;
    const session = NodeCrypto.randomBytes(32);
    const begun = yield* CodeExchange.start(code);
    return yield* devices
      .admit(at, { _tag: "Code", start: begun.start }, () => Effect.void, {
        session,
        ask: ({ response }) =>
          Effect.gen(function* () {
            yield* options.proof ?? Effect.void;
            const finish = yield* CodeExchange.finish(code, begun.state, response, {
              client: at.key,
              server: MACHINE,
              exporter: session,
            });
            if (finish === undefined) return yield* Effect.fail("closed" as const);
            const kind = options.kind ?? "link";
            return JSON.stringify({ _tag: "Proof", finish, name: "laptop", kind });
          }),
      })
      .pipe(
        Effect.match({
          onSuccess: ({ device }) => `${device.kind} at ${device.level}`,
          onFailure: ({ message }) => message,
        }),
        Effect.scoped,
      );
  });

const other = (code: ShortCode) =>
  `${code.startsWith("2") ? "3" : "2"}${code.slice(1)}` as ShortCode;
const sharing = (level: Caller["level"] = "auto-accept-edits", by = owner) =>
  Effect.gen(function* () {
    const pairing = yield* (yield* machine).pair({ level, by });
    return { ...pairing, shortCode: pairing.shortCode! };
  });
const codeStatus = Effect.gen(function* () {
  const [state] = yield* Stream.runCollect(Stream.take((yield* machine).shortCode, 1));
  return state && `${state.status}, ${state.wrongTries} wrong`;
});
const NOT_OPEN = "That machine has no code open now. Open Share there for a new one.";
const SPENT = "That code has had too many tries. Make a new one in Share there.";
const WRONG = "That code doesn't match.";

describe("a short code", () => {
  it("lets in one device, for the link and the code together, whichever comes first", async () => {
    const result = await run(
      Effect.gen(function* () {
        const [one, two] = [peer(), peer()];
        const byCode = yield* sharing();
        const first = yield* typing(one, byCode.shortCode);
        const again = yield* typing(two, byCode.shortCode);
        const link = yield* tried(two, { _tag: "Redeem", code: byCode.code, name: "late" });
        const used = yield* codeStatus;

        const byLink = yield* sharing();
        yield* tried(two, { _tag: "Redeem", code: byLink.code, name: "two", kind: "client" });
        const late = yield* typing(one, byLink.shortCode);

        const raced = yield* sharing();
        const race = yield* Effect.all(
          [typing(peer(), raced.shortCode), typing(peer(), raced.shortCode)],
          { concurrency: "unbounded" },
        );
        const { devices } = yield* machine;
        return {
          first,
          again,
          link,
          used,
          late,
          race: race.toSorted(),
          all: (yield* devices).length,
        };
      }),
    );
    expect(result).toEqual({
      first: "link at auto-accept-edits",
      again: NOT_OPEN,
      link: expect.objectContaining({ reason: "code-invalid" }),
      used: "used, 0 wrong",
      late: NOT_OPEN,
      race: [NOT_OPEN, "link at auto-accept-edits"],
      all: 3,
    });
  });

  it("allows five tries in all, also when they overlap, and leaves its link working", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { code, shortCode } = yield* sharing();
        const seen: Array<string | undefined> = [];
        yield* typing(peer(), other(shortCode));
        seen.push(yield* codeStatus);

        const proof = yield* Deferred.make<void>();
        const waiting = yield* Effect.forEach(Array.from({ length: 4 }), () =>
          typing(peer(), other(shortCode), { proof: Deferred.await(proof) }).pipe(
            Effect.forkChild({ startImmediately: true }),
          ),
        );
        yield* Effect.yieldNow;
        const sixth = yield* typing(peer(), shortCode);
        yield* Deferred.succeed(proof, undefined);
        const wrong = yield* Effect.forEach(waiting, Fiber.join);
        seen.push(yield* codeStatus);
        const after = yield* typing(peer(), shortCode);
        const link = yield* tried(peer(), { _tag: "Redeem", code, name: "by link" });
        return { sixth, wrong, seen, after, link };
      }),
    );
    expect(result).toEqual({
      sixth: SPENT,
      wrong: [WRONG, WRONG, WRONG, WRONG],
      seen: ["open, 1 wrong", "cancelled, 5 wrong"],
      after: NOT_OPEN,
      link: { accepted: "auto-accept-edits" },
    });
  });

  it("ends after five minutes, when replaced and when closed, also for a proof already under way", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* machine;
        const pairing = yield* sharing();
        yield* TestClock.adjust("299 seconds");
        const before = yield* codeStatus;
        const proof = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const slow = yield* typing(peer(), pairing.shortCode, {
          proof: Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(proof)),
        }).pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("2 seconds");
        const expired = yield* codeStatus;
        yield* Deferred.succeed(proof, undefined);
        const late = yield* Fiber.join(slow);

        const old = yield* sharing();
        const next = yield* sharing("full-access");
        const replaced = yield* typing(peer(), old.shortCode);
        const oldLink = yield* tried(peer(), { _tag: "Redeem", code: old.code, name: "old" });
        yield* service.revokeInvitation!(next.invitationId!, owner, { keepLink: true });
        const closed = yield* codeStatus;
        const closedTry = yield* typing(peer(), next.shortCode);
        const nextLink = yield* tried(peer(), { _tag: "Redeem", code: next.code, name: "next" });
        return { before, expired, late, replaced, oldLink, closed, closedTry, nextLink };
      }),
    );
    expect(result).toEqual({
      before: "open, 0 wrong",
      expired: "expired, 0 wrong",
      late: NOT_OPEN,
      replaced: WRONG,
      oldLink: { accepted: "auto-accept-edits" },
      closed: "closed, 1 wrong",
      closedTry: NOT_OPEN,
      nextLink: { accepted: "full-access" },
    });
  });

  it("counts one that never answers as wrong, and stops making codes after twenty in an hour", async () => {
    const result = await run(
      Effect.gen(function* () {
        const quiet = yield* sharing();
        const asked = yield* Deferred.make<void>();
        const silent = yield* typing(peer(), quiet.shortCode, {
          proof: Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
        }).pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("10 seconds");
        const silence = [yield* Fiber.join(silent), yield* codeStatus];

        const made: Array<boolean> = [];
        for (let round = 0; round < 5; round += 1) {
          const { shortCode } = yield* sharing();
          made.push(shortCode !== undefined);
          if (shortCode === undefined) break;
          yield* Effect.forEach(Array.from({ length: 5 }), () => typing(peer(), other(shortCode)));
        }
        yield* TestClock.adjust("1 hour");
        const later = (yield* sharing()).shortCode !== undefined;
        return { silence, made, later };
      }),
    );
    expect(result).toEqual({
      silence: [WRONG, "open, 1 wrong"],
      made: [true, true, true, false],
      later: true,
    });
  });

  it("is only for a local person, and keeps to the kind and level of its invitation", async () => {
    const result = await run(
      Effect.gen(function* () {
        const agent: Caller = { who: "agent", level: "full-access" };
        const inThread: Caller = { ...owner, thread: "t1" };
        const laptop = peer();
        const service = yield* machine;
        const none = [
          (yield* service.pair({ level: "auto", by: agent })).shortCode,
          (yield* service.pair({ level: "auto", by: inThread })).shortCode,
          (yield* service.pair({ level: "auto", by: owner, forDevice: laptop.key })).shortCode,
        ];
        const deviceOnly = yield* sharing("auto");
        const asLink = yield* typing(laptop, deviceOnly.shortCode);
        const asDevice = yield* typing(laptop, deviceOnly.shortCode, { kind: "client" });
        return { none, asLink, asDevice };
      }),
    );
    expect(result).toEqual({
      none: [undefined, undefined, undefined],
      asLink: "That code is only for pairing a device.",
      asDevice: "client at auto",
    });
  });
});
