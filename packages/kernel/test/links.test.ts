import * as NodeCrypto from "node:crypto";

import type { Caller } from "@unblock/contracts/caller";
import {
  CommandFailed,
  CommandFenced,
  CommandInputInvalid,
  CommandNotAllowed,
  CommandNotExposed,
  CommandNotFound,
  LinkGone,
} from "@unblock/contracts/command";
import { ExtensionId } from "@unblock/contracts/extension";
import type { Link, LinksFile } from "@unblock/contracts/link";
import { SettingsUnavailable } from "@unblock/contracts/setting";
import { StreamEnded, StreamNotFound } from "@unblock/contracts/stream";
import {
  base32,
  codeFingerprint,
  DeviceId,
  type LinkCode,
  MachineId,
  type Open,
} from "@unblock/contracts/machine";
import { Machine } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { Links, MachineIdentity, RemoteDialer, Settings } from "../src/index.ts";

const newKey = () => `ed25519:${NodeCrypto.randomBytes(32).toString("base64url")}`;
const SELF = Schema.decodeSync(MachineId)(newKey());
const BOT_BOX = Schema.decodeSync(MachineId)(newKey());
const MONODRIVE = Schema.decodeSync(MachineId)(newKey());
const DAY = 24 * 60 * 60_000;
const owner: Caller = { who: "person", level: "full-access" };
const machines = Schema.decodeSync(ExtensionId)("machines");
const manifest = { name: "machines", version: "1.0.0", capabilities: ["links" as const] };

const codeFor = (machine: MachineId): LinkCode => {
  const digest = NodeCrypto.createHash("sha256")
    .update(Buffer.from(machine.slice("ed25519:".length), "base64url"))
    .digest();
  return `ul1-${codeFingerprint(digest)}-${base32(NodeCrypto.randomBytes(10))}`;
};

const linkTo = (machine: MachineId, fields: Partial<Link> = {}): Link => ({
  name: "bot-box",
  machine,
  label: "bot-box",
  level: "auto-accept-edits",
  addresses: [{ url: "ws://127.0.0.1:7300/ws", route: "direct", order: 0 }],
  linkedAt: 0,
  linkedBy: { who: "person" },
  lastReachedAt: 0,
  ...fields,
});

const fileOf = (...links: Array<Link>) =>
  new Map([["links.json", JSON.stringify({ version: 1, links } satisfies LinksFile)]]);

type Invoke = RemoteDialer.Dialed["invoke"];

/** A dialer that records what it was asked and answers as `answer` says. */
class FakeDialer {
  dials: Array<{
    readonly urls: ReadonlyArray<string>;
    readonly pin: RemoteDialer.Pin;
    readonly open: Open | RemoteDialer.ByCode;
  }> = [];
  invoked: Array<{ readonly id: string; readonly input: unknown; readonly caller: Caller }> = [];
  left: Array<MachineId> = [];
  /** Connections not closed yet. */
  open = 0;
  /** Whether the other machine ended them. */
  over = false;
  name: string | undefined = "bot-box";
  leaveWith: "left" | "unpaired" | "unreachable" = "left";
  answer: (
    urls: ReadonlyArray<string>,
  ) => Effect.Effect<RemoteDialer.Dialed, RemoteDialer.DialFailed> = (urls) =>
    Effect.succeed(this.reached(urls[0] ?? "", () => Effect.succeed("ok")));

  reached(
    url: string,
    invoke: Invoke,
    accepted: Partial<RemoteDialer.Accepted> = {},
    machine: MachineId = BOT_BOX,
  ): RemoteDialer.Dialed {
    return {
      machine,
      url,
      name: Effect.succeed(this.name),
      ended: () => this.over,
      accepted: {
        _tag: "Accepted",
        machine,
        device: Schema.decodeSync(DeviceId)(SELF),
        level: "auto-accept-edits",
        kind: "link",
        ...accepted,
      },
      invoke: (id, input, caller) =>
        Effect.andThen(
          Effect.sync(() => this.invoked.push({ id, input, caller })),
          invoke(id, input, caller),
        ),
      subscribe: () => Stream.never,
    };
  }

  get layer() {
    return Layer.succeed(RemoteDialer.RemoteDialer, {
      dial: ({ urls, pin, open }) =>
        Effect.andThen(
          Effect.acquireRelease(
            Effect.sync(() => {
              this.dials.push({ urls, pin, open });
              this.open += 1;
            }),
            () =>
              Effect.sync(() => {
                this.open -= 1;
              }),
          ),
          Effect.suspend(() => this.answer(urls)),
        ),
      leave: (_, id) =>
        Effect.sync(() => {
          this.left.push(id);
          return this.leaveWith;
        }),
    });
  }
}

const run = <A, E>(
  effect: Effect.Effect<A, E, Links.Links | Scope.Scope>,
  dialer = new FakeDialer(),
  files = new Map<string, string>(),
  store?: Partial<Settings.SecretStore["Service"]>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Links.layer.pipe(
          Layer.provide(Layer.succeed(MachineIdentity.MachineIdentity, { id: SELF })),
          Layer.provide(Layer.succeed(Links.LinksConfig, { file: "links.json" })),
          Layer.provide(dialer.layer),
          Layer.provide(
            Layer.succeed(Settings.SecretStore, {
              read: (path) => Effect.sync(() => files.get(path)),
              write: (path, value) => Effect.sync(() => void files.set(path, value)),
              remove: (path) => Effect.sync(() => void files.delete(path)),
              ...store,
            }),
          ),
        ),
      ),
      Effect.scoped,
      Effect.provide(TestClock.layer()),
    ),
  );

const links = Effect.map(Links.Links, (service) =>
  service.forExtension({ id: machines, manifest }),
);

const outcome = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.map((value) => ({ ok: value })),
    Effect.catch((error) => Effect.succeed({ error: error.message })),
  );

const call = (command = "threads.list", input: unknown = {}, caller: Caller = owner) =>
  Effect.flatMap(links, (service) => outcome(service.call("bot-box", { command, input, caller })));

/** Why neither a call nor a stream for `as` is sent. */
const refusedBoth = (as: Caller) =>
  Effect.gen(function* () {
    const service = yield* links;
    const input = { input: {}, caller: as };
    const called = yield* Effect.flip(
      service.call("bot-box", { command: "threads.list", ...input }),
    );
    const watched = yield* Effect.flip(
      Stream.runHead(service.watch("bot-box", { stream: "threads.shell", ...input })),
    );
    return [called, watched].map((error) => "via" in error && error.via);
  });

describe("calls to a linked machine", () => {
  it("sends the caller's thread, as an agent when an agent, an automation or a bot, and maps each answer to whether it ran", async () => {
    const dialer = new FakeDialer();
    const failures = {
      notFound: new CommandNotFound({ id: "threads.nope" }),
      invalid: new CommandInputInvalid({ id: "threads.read", issue: "missing threadId" }),
      notAllowed: new CommandNotAllowed({
        id: "threads.delete",
        level: "auto-accept-edits",
        needs: "auto",
      }),
      notExposed: new CommandNotExposed({ id: "threads.get" }),
      fenced: new CommandFenced({ id: "settings.set", link: "fsearch" }),
      gone: new LinkGone({ link: "fsearch" }),
      failed: new CommandFailed({ id: "threads.create", reason: "the folder is gone" }),
      lost: new RemoteDialer.DialLost({ url: "ws://127.0.0.1:7300/ws" }),
      tooLarge: new RemoteDialer.DialAnswerTooLarge({ url: "ws://127.0.0.1:7300/ws" }),
    };
    const hung = Deferred.makeUnsafe<void>();
    dialer.answer = (urls) =>
      Effect.succeed(
        dialer.reached(urls[0]!, (id) => {
          const failure = failures[id.split(".")[1] as keyof typeof failures];
          if (id === "threads.hang")
            return Effect.andThen(Deferred.succeed(hung, undefined), Effect.never);
          return failure === undefined ? Effect.succeed({ threads: [] }) : Effect.fail(failure);
        }),
      );
    const result = await run(
      Effect.gen(function* () {
        const answered = yield* call(
          "threads.list",
          {},
          { who: "agent", level: "full-access", thread: "t1" },
        );
        const asPerson = yield* call("threads.list", {}, { level: "full-access" });
        yield* call("threads.list", {}, { who: "automation", level: "full-access" });
        yield* call("threads.list", {}, { who: "bot", level: "full-access" });
        yield* call("threads.list", {}, { who: "kernel", level: "full-access" });
        const each: Record<string, unknown> = {};
        for (const name of Object.keys(failures)) each[name] = yield* call(`x.${name}`);
        const hanging = yield* Effect.forkChild(call("threads.hang"));
        yield* Deferred.await(hung);
        yield* TestClock.adjust("330 seconds");
        return { answered, asPerson, each, deadline: yield* Fiber.join(hanging) };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      answered: { ok: { threads: [] } },
      asPerson: { ok: { threads: [] } },
      each: {
        notFound: { error: "bot-box refused x.notFound: No command named threads.nope." },
        invalid: {
          error: "bot-box refused x.invalid: Input for threads.read is invalid: missing threadId",
        },
        notAllowed: {
          error:
            "bot-box refused x.notAllowed: threads.delete needs the auto level; this caller has auto-accept-edits.",
        },
        notExposed: {
          error: "bot-box refused x.notExposed: threads.get is not available to agents.",
        },
        fenced: {
          error:
            "bot-box refused x.fenced: settings.set isn't open to work that came from fsearch through a link below full access. Its owner can run it on the machine this ran on.",
        },
        gone: {
          error:
            "bot-box refused x.gone: The link from fsearch that started this work was removed.",
        },
        failed: { error: "x.failed failed on bot-box: the folder is gone" },
        lost: {
          error:
            "bot-box may have run x.lost: the connection ended before it answered. Don't send it again; check with threads.read or threads.list there first.",
        },
        tooLarge: {
          error:
            "x.tooLarge ran on bot-box, but its answer was over 4 MiB and was dropped. Ask for less.",
        },
      },
      deadline: {
        error:
          "bot-box didn't answer threads.hang within 330 seconds, and it may have run. Don't repeat it; check first.",
      },
    });
    expect(dialer.invoked.slice(0, 5).map((each) => each.caller)).toEqual([
      { who: "agent", level: "full-access", thread: "t1" },
      { level: "full-access" },
      { who: "agent", level: "full-access" },
      { who: "agent", level: "full-access" },
      { level: "full-access" },
    ]);
    expect(dialer.dials.map(({ pin, open }) => [pin, open])).toEqual(
      dialer.dials.map(() => [{ _tag: "Key", id: BOT_BOX }, { _tag: "Connect" }]),
    );
    expect(dialer.invoked.map((each) => each.id)).toEqual([
      "threads.list",
      "threads.list",
      "threads.list",
      "threads.list",
      "threads.list",
      ...Object.keys(failures).map((name) => `x.${name}`),
      "threads.hang",
    ]);
  });

  it("dials only for full-access work of this machine, whoever asks, for a call and a stream", async () => {
    const dialer = new FakeDialer();
    const who = ["person", "agent", "bot", "automation", "kernel", "extension"] as const;
    const below = ["read-only", "approval-required", "auto-accept-edits", "auto"] as const;
    const [levels, isolated] = await run(
      Effect.all([
        Effect.forEach(
          who.flatMap((each) => below.map((level) => ({ who: each, level }))),
          refusedBoth,
        ),
        refusedBoth(owner).pipe(Effect.provideService(Machine.StaysHere, true)),
      ]),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );
    expect(new Set(levels.flat())).toEqual(new Set(["level"]));
    expect(levels).toHaveLength(who.length * below.length);
    expect(isolated).toEqual(["isolated", "isolated"]);
    expect(dialer.dials).toEqual([]);
  });

  it("refuses work from a link or a paired device before it dials anything", async () => {
    const dialer = new FakeDialer();
    const result = await run(
      Effect.gen(function* () {
        const fromLink = yield* call(
          "threads.list",
          {},
          {
            who: "agent",
            level: "full-access",
            device: Schema.decodeSync(DeviceId)(MONODRIVE),
            origin: { link: Schema.decodeSync(DeviceId)(MONODRIVE), label: "fsearch" },
          },
        );
        const fromDevice = yield* call(
          "threads.list",
          {},
          {
            who: "person",
            level: "full-access",
            device: Schema.decodeSync(DeviceId)(MONODRIVE),
          },
        );
        return { fromLink, fromDevice };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      fromLink: {
        error:
          "Work that came through a link can't call another machine: links don't chain. Ask the user on the machine it came from to link it to that machine directly.",
      },
      fromDevice: {
        error:
          "A paired device can't call other machines through this one. Pair with that machine directly: `un connect <its address>`.",
      },
    });
    expect(dialer.dials).toEqual([]);
  });

  it("checks only live, saved links for a local owner without invoking remote commands", async () => {
    const dialer = new FakeDialer();
    dialer.answer = ([url]) =>
      Effect.succeed(
        dialer.reached(url!, () => Effect.die("unexpected command"), { level: "read-only" }),
      );
    const files = fileOf(
      linkTo(BOT_BOX),
      linkTo(MONODRIVE, { name: "monodrive", ended: { at: 0, reason: "unpaired" } }),
    );
    const checked = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const refresh = service.refresh!;
        yield* Effect.flip(refresh({ ...owner, device: Schema.decodeSync(DeviceId)(SELF) }));
        yield* Effect.flip(refresh({ ...owner, who: "agent" }));
        yield* Effect.flip(refresh({ ...owner, level: "read-only" }));
        return yield* refresh(owner);
      }),
      dialer,
      files,
    );
    expect(dialer.invoked).toEqual([]);
    expect(dialer.dials).toEqual([
      {
        pin: { _tag: "Key", id: BOT_BOX },
        urls: ["ws://127.0.0.1:7300/ws"],
        open: { _tag: "Connect" },
      },
    ]);
    expect(checked.map((row) => row.status)).toEqual(["reachable", "expired"]);
    const saved = await run(
      Effect.flatMap(links, (service) => service.list),
      dialer,
      files,
    );
    expect(saved[0]?.level).toBe("read-only");
    expect(saved[0]?.status).toBeUndefined();
  });

  it("allows a saved fallback to answer after the first address stalls during refresh", async () => {
    const dialer = new FakeDialer();
    const direct = "ws://127.0.0.1:7300/ws";
    const fallback = "ws://127.0.0.1:7301/ws";
    const sleeping = Deferred.makeUnsafe<void>();
    dialer.answer = (urls) =>
      Deferred.succeed(sleeping, undefined).pipe(
        Effect.andThen(Effect.sleep("4 seconds")),
        Effect.as(dialer.reached(urls[1]!, () => Effect.die("unexpected command"))),
      );
    const saved = linkTo(BOT_BOX, {
      addresses: [
        { url: direct, route: "direct", order: 0 },
        { url: fallback, route: "direct", order: 1 },
      ],
    });
    const checked = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const refreshing = yield* Effect.forkChild(service.refresh!(owner));
        yield* Deferred.await(sleeping);
        yield* TestClock.adjust("4 seconds");
        return yield* Fiber.join(refreshing);
      }),
      dialer,
      fileOf(saved),
    );
    expect(dialer.dials[0]?.urls).toEqual([direct, fallback]);
    expect(checked[0]?.status).toBe("reachable");
  });

  it("dials no link that ended, went unused for thirty days or is given too much input, and records one the other side unpaired", async () => {
    const dialer = new FakeDialer();
    const files = fileOf(
      linkTo(BOT_BOX),
      linkTo(MONODRIVE, { name: "monodrive", lastReachedAt: 0 }),
    );
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const big = yield* call("threads.send", { text: "x".repeat(256 * 1024) });
        dialer.answer = (urls) =>
          Effect.fail(
            new RemoteDialer.DialFailed({
              reason: "refused",
              refusal: "unpaired",
              urls,
              detail: "This device isn't paired with this machine.",
            }),
          );
        const unpaired = yield* call();
        const dialsThen = dialer.dials.length;
        const again = yield* call();
        yield* TestClock.adjust(31 * DAY);
        const old = yield* outcome(
          service.call("monodrive", { command: "threads.list", input: {}, caller: owner }),
        );
        const listed = yield* service.list;
        return {
          big,
          unpaired,
          again,
          old,
          dialsThen,
          listed: listed.map((each) => [each.name, each.status, each.problem, each.ended?.reason]),
        };
      }),
      dialer,
      files,
    );

    expect(result).toEqual({
      big: { error: "Nothing was sent to bot-box: the input is over 256 KiB." },
      unpaired: {
        error:
          "Nothing was sent to bot-box: it no longer has this link. Link again with a code from `un pair --link` there.",
      },
      again: {
        error:
          "Nothing was sent to bot-box: it no longer has this link. Link again with a code from `un pair --link` there.",
      },
      old: {
        error:
          "Nothing was sent to monodrive: its link expired after thirty days unused. Link again with a code from `un pair --link` there.",
      },
      dialsThen: 1,
      listed: [
        [
          "bot-box",
          "expired",
          "bot-box no longer has this link. Link again with a code from `un pair --link` there.",
          "unpaired",
        ],
        [
          "monodrive",
          "expired",
          "The link to monodrive expired after thirty days unused. Link again with a code from `un pair --link` there.",
          undefined,
        ],
      ],
    });
    expect(dialer.dials).toHaveLength(1);
    expect(dialer.invoked).toEqual([]);
  });

  it("leaves a clean call's connection to the next one for a moment, and never shares it", async () => {
    const dialer = new FakeDialer();
    const waiting = Deferred.makeUnsafe<void>();
    dialer.answer = (urls) =>
      Effect.succeed(
        dialer.reached(urls[0]!, (id) =>
          id === "threads.wait"
            ? Effect.as(Deferred.await(waiting), "waited")
            : id === "threads.create"
              ? Effect.fail(new CommandFailed({ id, reason: "the folder is gone" }))
              : Effect.succeed("ok"),
        ),
      );
    const seen = () => ({ dialed: dialer.dials.length, open: dialer.open });
    const result = await run(
      Effect.gen(function* () {
        yield* call();
        yield* call("threads.create");
        yield* call();
        const inTurn = seen();
        const waits = yield* Effect.forkChild(call("threads.wait"));
        yield* Effect.yieldNow;
        yield* call();
        const beside = seen();
        yield* Deferred.succeed(waiting, undefined);
        yield* Fiber.join(waits);
        const after = seen();
        yield* TestClock.adjust(2 * Links.KEPT_MOST);
        const idle = seen();
        yield* call();
        return { inTurn, beside, after, idle, again: seen() };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      inTurn: { dialed: 1, open: 1 },
      beside: { dialed: 2, open: 2 },
      after: { dialed: 2, open: 1 },
      idle: { dialed: 2, open: 0 },
      again: { dialed: 3, open: 1 },
    });
    expect(dialer.open).toBe(0);
  });

  it("dials anew after a connection ended, was lost, was cut by its answer or was interrupted, and once the machine is unlinked", async () => {
    const dialer = new FakeDialer();
    const url = "ws://127.0.0.1:7300/ws";
    let next: ReturnType<Invoke> = Effect.succeed("ok");
    dialer.answer = (urls) =>
      Effect.succeed(dialer.reached(urls[0]!, () => Effect.suspend(() => next)));
    const result = await run(
      Effect.gen(function* () {
        const opened: Record<string, number> = {};
        const dialsAfter = (name: string, before: Effect.Effect<unknown, never, Links.Links>) =>
          Effect.gen(function* () {
            yield* before;
            next = Effect.succeed("ok");
            const dialed = dialer.dials.length;
            expect(yield* call()).toEqual({ ok: "ok" });
            opened[name] = dialer.dials.length - dialed;
          });
        const failing = (error: Effect.Error<ReturnType<Invoke>>) =>
          Effect.suspend(() => {
            next = Effect.fail(error);
            return call();
          });
        yield* call();
        yield* dialsAfter("nothing", Effect.void);
        yield* dialsAfter(
          "ended",
          Effect.sync(() => {
            dialer.over = true;
          }),
        );
        dialer.over = false;
        yield* call();
        yield* dialsAfter("lost", failing(new RemoteDialer.DialLost({ url })));
        yield* dialsAfter("cut", failing(new RemoteDialer.DialAnswerTooLarge({ url })));
        yield* dialsAfter(
          "interrupted",
          Effect.gen(function* () {
            next = Effect.never;
            const hung = yield* Effect.forkChild(call());
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(hung);
          }),
        );
        yield* (yield* links).unlink("bot-box", owner).pipe(Effect.orDie);
        return { opened, afterUnlink: dialer.open };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      opened: { nothing: 0, ended: 1, lost: 1, cut: 1, interrupted: 1 },
      afterUnlink: 0,
    });
  });

  it("holds eight calls open to one machine and refuses a ninth before dialing", async () => {
    const dialer = new FakeDialer();
    dialer.answer = (urls) => Effect.succeed(dialer.reached(urls[0]!, () => Effect.never));
    const result = await run(
      Effect.gen(function* () {
        const held = yield* Effect.forEach(Array.from({ length: 8 }), () =>
          Effect.forkChild(call("threads.wait")),
        );
        yield* Effect.yieldNow;
        const ninth = yield* call("threads.wait");
        yield* Fiber.interrupt(held[0]!);
        dialer.answer = (urls) => Effect.succeed(dialer.reached(urls[0]!, () => Effect.succeed(1)));
        return { ninth, dialed: dialer.dials.length, tenth: yield* call("threads.list") };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX, { lastReachedAt: 0 })),
    );

    expect(result).toEqual({
      ninth: {
        error:
          "Nothing was sent to bot-box: 8 calls to it are already open. Wait for one to finish.",
      },
      dialed: 8,
      tenth: { ok: 1 },
    });
  });

  it("says nothing was sent when no address answers, another machine answers, or the link is an old kernel's device", async () => {
    const dialer = new FakeDialer();
    const result = await run(
      Effect.gen(function* () {
        dialer.answer = (urls) =>
          Effect.fail(new RemoteDialer.DialFailed({ reason: "cant-reach", urls, detail: "" }));
        const unreachable = yield* call();
        dialer.answer = (urls) =>
          Effect.fail(new RemoteDialer.DialFailed({ reason: "wrong-machine", urls, detail: "" }));
        const wrong = yield* call();
        dialer.answer = (urls) =>
          Effect.succeed(dialer.reached(urls[0]!, () => Effect.succeed(1), { kind: "client" }));
        return { unreachable, wrong, old: yield* call() };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      unreachable: {
        error:
          "Nothing was sent to bot-box: it didn't answer at ws://127.0.0.1:7300/ws. If it moved, link it again with a new code: `un link <new address>`.",
      },
      wrong: {
        error:
          "Nothing was sent to bot-box: another machine answers at its saved addresses. It may have been reinstalled; run `un unlink bot-box` and link again.",
      },
      old: {
        error:
          "bot-box paired this machine as a device, not a link, so it runs an older Unblock. Update it, forget this machine there, then link again.",
      },
    });
    expect(dialer.invoked).toEqual([]);
  });
});

describe("the links file", () => {
  it.each([
    { problem: "doesn't decode", files: new Map([["links.json", "{ not json"]]), read: undefined },
    {
      problem: "others can reach it",
      files: new Map<string, string>(),
      read: () =>
        Effect.fail(
          new SettingsUnavailable({
            reason: "it can be reached by other users (its mode is 644).",
          }),
        ),
    },
  ])("refuses every call and change when it $problem, and is never rewritten", async (store) => {
    const dialer = new FakeDialer();
    let writes = 0;
    const before = new Map(store.files);
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        return [
          yield* outcome(service.list),
          yield* call(),
          yield* outcome(
            service.link({
              candidates: [{ url: "ws://127.0.0.1:7300/ws", route: "direct" }],
              code: codeFor(BOT_BOX),
              as: "fsearch",
              by: owner,
            }),
          ),
          yield* outcome(service.unlink("bot-box", owner)),
        ].map((each) => ("error" in each ? each.error.split(":")[0] : "ok"));
      }),
      dialer,
      store.files,
      {
        ...(store.read === undefined ? {} : { read: store.read }),
        write: () => Effect.sync(() => void (writes += 1)),
      },
    );

    expect(result).toEqual([
      "The links in links.json can't be used",
      "The links in links.json can't be used",
      "The links in links.json can't be used",
      "The links in links.json can't be used",
    ]);
    expect({ writes, dials: dialer.dials.length, files: store.files }).toEqual({
      writes: 0,
      dials: 0,
      files: before,
    });
  });
});

describe("linking", () => {
  const candidates = [
    { url: "http://127.0.0.1:7300/", route: "direct" },
    { url: "ws://127.0.0.1:7300/ws?x=1", route: "direct" },
    { url: "ws://100.64.0.2:7300/ws", route: "tailscale" },
    { url: "wss://bot-box.tailnet.ts.net:7300/ws", route: "tailscale" },
  ];

  it("dials only the addresses it was given in their exact form, saves the one that answered first, and nothing the other machine says about itself but its name", async () => {
    const dialer = new FakeDialer();
    dialer.answer = (urls) => Effect.succeed(dialer.reached(urls[1]!, () => Effect.succeed("ok")));
    const code = codeFor(BOT_BOX);
    const files = new Map<string, string>();
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        yield* TestClock.setTime(5 * DAY);
        return yield* service.link({ candidates, code, as: "fsearch", by: owner });
      }),
      dialer,
      files,
    );

    expect(dialer.dials).toEqual([
      {
        urls: ["ws://100.64.0.2:7300/ws", "wss://bot-box.tailnet.ts.net:7300/ws"],
        pin: { _tag: "Code", fingerprint: code.split("-")[1] },
        open: { _tag: "Redeem", code, name: "fsearch" },
      },
    ]);
    expect(dialer.invoked).toEqual([]);
    const saved = {
      name: "bot-box",
      machine: BOT_BOX,
      label: "bot-box",
      level: "auto-accept-edits",
      addresses: [
        { url: "wss://bot-box.tailnet.ts.net:7300/ws", route: "tailscale", order: 0 },
        { url: "ws://100.64.0.2:7300/ws", route: "tailscale", order: 1 },
      ],
      linkedAt: 5 * DAY,
      linkedBy: { who: "person" },
      lastReachedAt: 5 * DAY,
    };
    expect(result).toEqual({ link: saved, again: false, replacedDevice: false });
    expect(JSON.parse(files.get("links.json")!)).toEqual({ version: 1, links: [saved] });
  });

  it("needs a person at this machine to link or unlink", async () => {
    const dialer = new FakeDialer();
    const link = Schema.decodeSync(DeviceId)(MONODRIVE);
    const callers: Array<Caller> = [
      { who: "agent", level: "full-access" },
      { who: "person", level: "full-access", device: link },
      { who: "person", level: "full-access", origin: { link, label: "fsearch" } },
      { who: "person", level: "auto" },
    ];
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        return yield* Effect.forEach(callers, (by) =>
          Effect.all([
            outcome(service.link({ candidates, code: codeFor(BOT_BOX), as: "fsearch", by })),
            outcome(service.unlink("bot-box", by)),
          ]),
        );
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(new Set(result.flat().map((each) => ("error" in each ? each.error : "ok")))).toEqual(
      new Set([
        "Linking needs a person at the machine this ran on, not an agent, a paired device or a linked machine. Ask its owner to run `un link <address>` there.",
        "Unlinking needs a person at the machine this ran on, not an agent, a paired device or a linked machine. Ask its owner to run `un unlink <name>` there.",
      ]),
    );
    expect({ dials: dialer.dials, left: dialer.left }).toEqual({ dials: [], left: [] });
  });

  it("keeps a relinked machine's name, refuses a chosen name another machine holds, numbers a namesake, and refuses this machine itself", async () => {
    const dialer = new FakeDialer();
    let answering = BOT_BOX;
    dialer.answer = (urls) =>
      Effect.succeed(
        dialer.reached(
          urls[0]!,
          () => Effect.succeed("ok"),
          { level: "auto", replaced: "client" },
          answering,
        ),
      );
    dialer.name = "monodrive";
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const ws = [{ url: "ws://127.0.0.1:7301/ws", route: "direct" }];
        const relinked = yield* service.link({
          candidates: ws,
          code: codeFor(BOT_BOX),
          as: "fsearch",
          by: owner,
        });
        const taken = yield* outcome(
          service.link({
            candidates: ws,
            code: codeFor(MONODRIVE),
            name: "bot-box",
            as: "fsearch",
            by: owner,
          }),
        );
        const dialsThen = dialer.dials.length;
        answering = MONODRIVE;
        yield* service.link({ candidates: ws, code: codeFor(MONODRIVE), as: "fsearch", by: owner });
        answering = Schema.decodeSync(MachineId)(newKey());
        const namesake = yield* service.link({
          candidates: ws,
          code: codeFor(answering),
          as: "fsearch",
          by: owner,
        });
        const self = yield* outcome(
          service.link({ candidates: ws, code: codeFor(SELF), as: "fsearch", by: owner }),
        );
        return {
          relinked: [relinked.link.name, relinked.again, relinked.was, relinked.replacedDevice],
          taken,
          dialsThen,
          namesake: namesake.link.name,
          left: dialer.left.length,
          self,
          names: (yield* service.list).map((each) => [each.name, each.label]),
        };
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );

    expect(result).toEqual({
      relinked: ["bot-box", true, "auto-accept-edits", true],
      taken: {
        error: "A link named bot-box already goes to another machine. Name this one with --as.",
      },
      dialsThen: 1,
      namesake: "monodrive-2",
      left: 0,
      self: {
        error:
          "Nothing was sent to 127.0.0.1: that is this machine. A machine can't link to itself.",
      },
      names: [
        ["bot-box", "monodrive"],
        ["monodrive", "monodrive"],
        ["monodrive-2", "monodrive"],
      ],
    });
    expect(dialer.dials).toHaveLength(3);
  });
});

const at = (port: number) => [{ url: `ws://127.0.0.1:${port}/ws`, route: "direct" }];

describe("linking under way", () => {
  it("saves one of two links that race for one name and asks the loser's machine to forget it", async () => {
    const dialer = new FakeDialer();
    const bothDialed = Deferred.makeUnsafe<void>();
    const open = Deferred.makeUnsafe<void>();
    const machineAt: Record<string, MachineId> = {
      "ws://127.0.0.1:7301/ws": BOT_BOX,
      "ws://127.0.0.1:7302/ws": MONODRIVE,
    };
    dialer.answer = (urls) =>
      Effect.gen(function* () {
        if (dialer.dials.length === 2) yield* Deferred.succeed(bothDialed, undefined);
        yield* Deferred.await(open);
        return dialer.reached(urls[0]!, () => Effect.succeed({}), {}, machineAt[urls[0]!]);
      });
    const files = new Map<string, string>();
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const linking = (port: number, machine: MachineId) =>
          Effect.forkChild(
            outcome(
              service.link({
                candidates: at(port),
                code: codeFor(machine),
                name: "bot-box",
                as: "fsearch",
                by: owner,
              }),
            ),
          );
        const first = yield* linking(7301, BOT_BOX);
        const second = yield* linking(7302, MONODRIVE);
        yield* Deferred.await(bothDialed);
        yield* Deferred.succeed(open, undefined);
        const outcomes = [yield* Fiber.join(first), yield* Fiber.join(second)];
        return {
          outcomes: outcomes.map((each) => ("error" in each ? each.error : each.ok.link.name)),
          saved: (yield* service.list).map((each) => each.machine),
        };
      }),
      dialer,
      files,
      {
        write: (path, value) =>
          Effect.andThen(
            Effect.yieldNow,
            Effect.sync(() => void files.set(path, value)),
          ),
      },
    );

    expect(result).toEqual({
      outcomes: [
        "bot-box",
        "A link named bot-box already goes to another machine. Name this one with --as.",
      ],
      saved: [BOT_BOX],
    });
    expect(dialer.left).toEqual([MONODRIVE]);
  });

  it("says the other machine may hold the link when the answer to its code is lost", async () => {
    const dialer = new FakeDialer();
    dialer.answer = (urls) =>
      Effect.fail(
        new RemoteDialer.DialFailed({ reason: "lost", urls, detail: "The connection closed." }),
      );
    const result = await run(
      Effect.flatMap(links, (service) =>
        outcome(
          service.link({
            candidates: at(7301),
            code: codeFor(BOT_BOX),
            name: "bot-box",
            as: "fsearch",
            by: owner,
          }),
        ),
      ),
      dialer,
    );

    expect(result).toEqual({
      error:
        "bot-box may have linked this machine: the connection ended before it answered. On bot-box, `un run machines.devices` shows whether it holds this link; forget it there, or link again with a new code from `un pair --link`.",
    });
  });

  it("asks the other machine to forget a link it accepted when the record can't be saved", async () => {
    const dialer = new FakeDialer();
    const result = await run(
      Effect.flatMap(links, (service) =>
        outcome(
          service.link({ candidates: at(7301), code: codeFor(BOT_BOX), as: "fsearch", by: owner }),
        ),
      ),
      dialer,
      new Map(),
      {
        write: () => Effect.fail(new SettingsUnavailable({ reason: "the disk is full." })),
      },
    );

    expect(result).toEqual({ error: expect.stringContaining("the disk is full.") });
    expect(dialer.left).toEqual([BOT_BOX]);
  });
});

describe("unlinking", () => {
  it("removes the link, ends its calls in flight as unknown, and asks the other machine to forget it", async () => {
    const dialer = new FakeDialer();
    const started = Deferred.makeUnsafe<void>();
    dialer.answer = (urls) =>
      Effect.succeed(
        dialer.reached(urls[0]!, () =>
          Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
        ),
      );
    const files = fileOf(linkTo(BOT_BOX), linkTo(MONODRIVE, { name: "monodrive" }));
    const result = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const out = yield* Effect.forkChild(call("threads.send"));
        yield* Deferred.await(started);
        const unlinked = yield* service.unlink("bot-box", owner);
        const ended = yield* Fiber.join(out);
        dialer.leaveWith = "unreachable";
        const unreachable = yield* service.unlink("monodrive", owner);
        return {
          unlinked,
          ended,
          unreachable,
          after: yield* call(),
          left: dialer.left,
          remaining: (yield* service.list).length,
        };
      }),
      dialer,
      files,
    );

    expect(result).toEqual({
      unlinked: { there: "left" },
      ended: {
        error: "bot-box was unlinked while threads.send was out, and it may have run there.",
      },
      unreachable: { there: "unreachable" },
      after: {
        error:
          "No machine named bot-box is linked here. Linking needs a person: ask the user to run `un link <bot-box's address>` here, with a code from `un pair --link` on bot-box.",
      },
      left: [BOT_BOX, MONODRIVE],
      remaining: 0,
    });
    expect(JSON.parse(files.get("links.json")!)).toEqual({ version: 1, links: [] });
  });
});

const item = (sequence: number) => Stream.succeed({ sequence, item: "shown" });

describe("streams of a linked machine", () => {
  const id = "threads.shell";
  const watched = (...answers: Array<ReturnType<RemoteDialer.Dialed["subscribe"]>>) => {
    const dialer = new FakeDialer();
    dialer.answer = (urls) =>
      Effect.succeed({
        ...dialer.reached(urls[0] ?? "", () => Effect.succeed("ok")),
        subscribe: () => answers.shift() ?? Stream.never,
      });
    return run(
      Effect.gen(function* () {
        const service = yield* links;
        const following = yield* service
          .watch("bot-box", { stream: id, input: {}, caller: owner })
          .pipe(
            Stream.map((each) => ("away" in each ? "away" : each.sequence)),
            Stream.take(3),
            Stream.runCollect,
            outcome,
            Effect.forkScoped,
          );
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(following);
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );
  };

  it("follows a machine again as soon as a check reaches it", { timeout: 5_000 }, async () => {
    const dialer = new FakeDialer();
    dialer.answer = (urls) =>
      Effect.fail(new RemoteDialer.DialFailed({ reason: "cant-reach", urls, detail: "" }));
    const back = await run(
      Effect.gen(function* () {
        const service = yield* links;
        const shown = yield* Queue.unbounded<number | "away">();
        yield* service.watch("bot-box", { stream: id, input: {}, caller: owner }).pipe(
          Stream.runForEach((each) => Queue.offer(shown, "away" in each ? "away" : each.sequence)),
          Effect.forkScoped,
        );
        expect(yield* Queue.take(shown)).toBe("away");
        dialer.answer = (urls) =>
          Effect.succeed({
            ...dialer.reached(urls[0] ?? "", () => Effect.succeed("ok")),
            subscribe: () => Stream.concat(item(1), Stream.never),
          });
        yield* service.refresh!(owner);
        return yield* Queue.take(shown);
      }),
      dialer,
      fileOf(linkTo(BOT_BOX)),
    );
    expect(back).toBe(1);
  });

  it("waits for a stream that machine dropped while it stops, and not for one it never had", async () => {
    const missing = Stream.fail(new StreamNotFound({ id }));
    const stopping = Stream.concat(item(1), Stream.fail(new StreamEnded({ id })));
    expect(await watched(stopping, missing, item(2))).toEqual({ ok: [1, "away", 2] });
    expect(await watched(missing)).toEqual({
      error: "threads.shell on bot-box stopped: No stream named threads.shell.",
    });
  });
});
