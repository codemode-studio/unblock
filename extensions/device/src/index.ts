import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import {
  Calls,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  KernelHome,
  Setting,
  Stream,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import * as Activity from "./activity.ts";
import * as Android from "./android.ts";
import * as Claims from "./claims.ts";
import * as Decoder from "./decoder.ts";
import * as Helpers from "./helpers.ts";
import type { Found, Host, Key } from "./host.ts";
import * as Ios from "./ios.ts";
import * as Screens from "./screens.ts";
import * as Source from "./source.ts";
import { Area, Change, Frame, Settings, type Tools as HostTools } from "./tools.ts";

const CAPTURES_KEPT = 20;
/** The most a whole picture from another machine may take. */
const PICTURE_MOST = 64 * 1024 * 1024;
/** The most of a picture one answer takes, so that it fits what a link carries. */
const PART_MOST = 2_900_000;
const LIST_MOST = "5 seconds";
const LOOK_EVERY = "1 second";
/** Someone may change a setting on the device itself. */
const SETTINGS_LAST = 10_000;

const DeviceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Machine = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
  description: "The linked machine the device is on, as device.list names it. Omit for this one.",
});
const Watcher = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Here = Schema.Struct({ deviceId: DeviceId });
const Anywhere = Schema.Struct({ deviceId: DeviceId, machine: Schema.optional(Machine) });
const Done = Schema.Struct({});

const deviceFields = {
  deviceId: Schema.String,
  name: Schema.String,
  platform: Schema.Literals(["android", "ios"]),
  kind: Schema.Literals(["emulator", "simulator", "phone"]),
  state: Schema.Literals(["off", "starting", "on"]),
  /** The extension that brings it, when it isn't Xcode or Android Studio. */
  source: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      /** Its devices are elsewhere, and this machine only reaches them. */
      pool: Schema.Boolean,
    }),
  ),
};
/** What to install on a machine before it can run a platform's devices. */
const Missing = Schema.Struct({
  platform: Schema.Literals(["android", "ios"]),
  needs: Schema.String,
});

const List = Command.make("device.list", {
  title: "List devices",
  description:
    "iOS Simulators, Android Emulators and connected Android phones on this machine, its pools and the machines linked to it, and why a machine's can't be used.",
  access: "read",
  expose: ["palette", "cli", "agent", "link"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    devices: Schema.Array(
      Schema.Struct({ ...deviceFields, machine: Schema.optional(Schema.String) }),
    ),
    missing: Schema.Array(Missing),
    /** Without a machine, it is about this one. */
    unavailable: Schema.Array(
      Schema.Struct({ machine: Schema.optional(Schema.String), reason: Schema.String }),
    ),
  }),
});
type Listed = typeof List.output.Type;

const Start = Command.make("device.start", {
  title: "Start a device",
  description:
    "Starts an emulator or simulator on this machine, or borrows a device from a pool, and answers once it is ready to use.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({
    ...Here.fields,
    /** Whose project a pool that asks for one uses. */
    threadId: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  }),
  output: Done,
});

const Stop = Command.make("device.stop", {
  title: "Turn off a device",
  description:
    "Turns an emulator or simulator on this machine off, and its apps and data stay. Gives a pool's device back, and they don't.",
  access: "write",
  expose: ["cli", "link"],
  input: Here,
  output: Done,
});

const Position = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Input = Command.make("device.input", {
  title: "Touch or type on a device",
  description:
    "Sends a person's touches, scrolls and keys to a device whose screen is being watched, in order. Positions go from 0 to 1 across it.",
  access: "write",
  expose: ["cli", "link"],
  input: Schema.Struct({
    ...Here.fields,
    /** The device.screen watch it belongs to: a finger left down is lifted when that ends. */
    watcher: Schema.optional(Watcher),
    events: Schema.Array(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("touch"),
          phase: Schema.Literals(["down", "move", "up"]),
          x: Position,
          y: Position,
        }),
        Schema.Struct({
          type: Schema.Literal("scroll"),
          x: Position,
          y: Position,
          dx: Schema.Finite,
          dy: Schema.Finite,
        }),
        Schema.Struct({
          type: Schema.Literal("key"),
          key: Schema.Literals([
            "enter",
            "backspace",
            "delete",
            "tab",
            "escape",
            "left",
            "right",
            "up",
            "down",
            "home",
            "back",
            "recents",
            "lock",
            "rotate",
          ]),
        }),
        Schema.Struct({
          type: Schema.Literal("text"),
          text: Schema.String.check(Schema.isMaxLength(4_096)),
        }),
      ]),
    ).check(Schema.isMaxLength(512)),
  }),
  output: Done,
});

const Open = Command.make("device.open", {
  title: "Open a device",
  description:
    "Opens a device for your thread and shows it to the person, starting it if it is off. Do this before device.snapshot, device.act or device.screenshot. Yours until device.close, or ten minutes without use.",
  access: "write",
  expose: ["agent"],
  input: Anywhere,
  output: Done,
});

const Close = Command.make("device.close", {
  title: "Close a device",
  description:
    "Gives up a device your thread opened. It keeps running, but a pool's goes back unless it is watched.",
  access: "write",
  expose: ["agent"],
  input: Anywhere,
  output: Done,
});

const Snapshot = Command.make("device.snapshot", {
  title: "Read a device's screen",
  description:
    "What is on the screen of a device your thread opened, each with a ref for device.act.",
  access: "read",
  expose: ["cli", "agent"],
  input: Anywhere,
  output: Schema.Struct({
    app: Schema.optional(Schema.String),
    elements: Schema.Array(
      Schema.Struct({
        ref: Schema.String,
        role: Schema.String,
        label: Schema.optional(Schema.String),
        value: Schema.optional(Schema.String),
      }),
    ),
  }),
});

const Ref = Schema.String.check(Schema.isPattern(/^@?[\w-]{1,32}$/)).annotate({
  description: "From the latest device.snapshot.",
});
const Text = Schema.String.check(Schema.isMaxLength(4_096));
const Act = Command.make("device.act", {
  title: "Use a device",
  description:
    "Acts on a device your thread opened: opens an app by its package or bundle id, or a link, taps, fills, types, scrolls, or goes back or home. Refs change after each, so take a new device.snapshot.",
  access: "write",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    ...Anywhere.fields,
    action: Schema.Union([
      Schema.Struct({
        do: Schema.Literal("open"),
        app: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_048)),
      }),
      Schema.Struct({ do: Schema.Literal("tap"), ref: Ref }),
      Schema.Struct({ do: Schema.Literal("fill"), ref: Ref, text: Text }),
      Schema.Struct({ do: Schema.Literal("type"), text: Text }),
      Schema.Struct({ do: Schema.Literal("scroll"), direction: Schema.Literals(["up", "down"]) }),
      Schema.Struct({ do: Schema.Literals(["back", "home"]) }),
    ]),
  }),
  output: Done,
});

const Adjust = Command.make("device.adjust", {
  title: "Change a device's settings",
  description:
    "On a simulator, emulator or Android phone your thread opened: sets its appearance, text size and accessibility settings, pretends to be somewhere, grants an app a permission, or, on iOS, sends an app a notification.",
  access: "write",
  expose: ["cli", "agent", "link"],
  input: Schema.Struct({ ...Anywhere.fields, change: Change }),
  output: Done,
});

const GetFrame = Command.make("device.frame", {
  title: "A device's frame",
  description: "A picture of what is around a device's screen, with where the screen goes.",
  access: "read",
  expose: ["cli", "link"],
  input: Here,
  output: Frame,
});

const Screenshot = Command.make("device.screenshot", {
  title: "Screenshot a device",
  description:
    "Saves a PNG of the screen of a device your thread opened and returns its path here.",
  access: "read",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    ...Anywhere.fields,
    part: Schema.optional(
      Schema.Struct({
        of: Schema.optional(Schema.String.check(Schema.isPattern(/^[\w-]+\.png$/))),
        from: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ).annotate({
      description: "Answers with bytes of the picture in base64 instead, for another machine.",
    }),
  }),
  output: Schema.Struct({
    path: Schema.String,
    bytes: Schema.Int,
    data: Schema.optional(Schema.String),
  }),
});

const Screen = Stream.make("device.screen", {
  title: "A device's screen",
  description:
    "The live screen of a device on this machine, for a person: H.264 in base64, one picture per item, starting with a whole one (key). A slow watcher skips to the next whole one.",
  access: "read",
  input: Schema.Struct({ ...Here.fields, watcher: Schema.optional(Watcher) }),
  item: Schema.Struct({ key: Schema.Boolean, data: Schema.String }),
});

const Tools = Stream.make("device.tools", {
  title: "A device's settings",
  description:
    "The app in front on a device of this machine, its settings and what was done to it lately, for a person, then all of them again after each change.",
  access: "read",
  input: Schema.Struct({
    ...Here.fields,
    /** Also says where each element on the screen is. */
    elements: Schema.optional(Schema.Boolean),
  }),
  item: Schema.Struct({
    app: Schema.optionalKey(Schema.String),
    settings: Settings,
    elements: Schema.optionalKey(Schema.Array(Area)),
    activity: Schema.Array(Schema.Struct({ at: Schema.String, what: Schema.String })),
  }),
});

/** The device each thread's agent here opened last, `order` rising with each. */
const OpenedDevices = Schema.Array(
  Schema.Struct({
    threadId: Schema.String,
    deviceId: Schema.String,
    machine: Schema.optional(Schema.String),
    order: Schema.Int,
  }),
);

const Changes = Stream.make("device.changes", {
  title: "This machine's devices",
  description: "This machine's devices, then all of them again after each change.",
  access: "read",
  input: Schema.Struct({}),
  item: Schema.Struct({
    /** What this machine is called. */
    here: Schema.String,
    devices: Schema.Array(
      Schema.Struct({
        ...deviceFields,
        /** An agent is using it, and no person has touched it since. */
        agentActing: Schema.Boolean,
        /** What it can do besides what every device can. */
        can: Schema.optional(Schema.Array(Schema.Literals(["lock", "rotate", "tools", "frame"]))),
        /** The system it runs, such as "iOS 27.0". */
        system: Schema.optional(Schema.String),
        /** It lies on its left side, and its pictures still come as if it stood. */
        turned: Schema.optional(Schema.Boolean),
      }),
    ),
    missing: Schema.Array(Missing),
    /** Why a platform's devices can't be listed though its tools are there. */
    problems: Schema.Array(Schema.String),
    /** Whether a window here can show a screen: only one on Linux needs a decoder of its own. */
    decoder: Schema.optional(Schema.Literals(["off", "needed", "getting", "ready"])),
    opened: OpenedDevices,
    /** Whether the person here wants the device drawn around its screen. */
    showFrame: Schema.optional(Schema.Boolean),
    /** Where that is saved, so a change to it takes effect there. */
    showFrameLayer: Schema.optional(Schema.Literal("space")),
  }),
});

const Sources = Stream.make("device.sources", {
  title: "What brings this machine's devices",
  description:
    "The kinds of simulators and emulators this machine can run and what the others need, then all of them again after each change.",
  access: "read",
  input: Schema.Struct({}),
  item: Schema.Struct({ ready: Schema.Array(Schema.String), missing: Schema.Array(Missing) }),
});

const Opened = Stream.make("device.opened", {
  title: "Devices agents opened",
  description:
    "The device each thread's agent here opened last, then all of them after each change.",
  access: "read",
  input: Schema.Struct({}),
  item: Schema.Struct({ opened: OpenedDevices }),
});

const Agents = Setting.make("device.agents", {
  title: "Agents can use devices",
  description: "Whether an agent can list, open, read and use devices.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "devices",
    sectionKey: "page.devices.title",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.agents.label",
    control: "switch",
  },
});

/** Cisco's terms ask for this switch, with its credit line beside it. */
const OpenH264 = Setting.make("device.openh264", {
  title: "Show device screens and H.264 videos",
  description:
    "Decodes the screens of simulators, emulators and phones, and videos this computer can't play itself, with Cisco's OpenH264, downloaded from Cisco on first use.",
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "devices",
    sectionKey: "page.devices.title",
    sectionOrder: 10,
    order: 20,
    scopes: ["user"],
    labelKey: "setting.openh264.label",
    hintKey: "setting.openh264.hint",
    control: "switch",
  },
});

const ShowFrame = Setting.make("device.showFrame", {
  title: "Show the device's frame",
  description: "Draws the device around its screen. The Device frame button saves it here.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: { page: "devices", scopes: ["user", "space"], hidden: true },
});

const GetDecoder = Command.make("device.getDecoder", {
  title: "Get the video decoder",
  description:
    "Downloads Cisco's H.264 decoder, which a Linux window needs to show a device's screen or play an H.264 video without the system's help, unless it is there.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Done,
});

const Links = Schema.Struct({
  links: Schema.Array(Schema.Struct({ name: Schema.String, level: Schema.String })),
});
const Named = Schema.Struct({ name: Schema.String });
const Answer = Schema.Struct({ output: Schema.Unknown });

const fail = (reason: string) => new Command.Failure({ reason });
const said = (error: unknown) => fail(error instanceof Error ? error.message : String(error));
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: said });

const DEFAULT_NEEDS = {
  ios: process.platform === "darwin" ? "Xcode" : "a Mac",
  android: "Android Studio",
};

const NEEDS_FULL_THREAD =
  "Using a device on another machine needs full access. Switch this thread to full access, or use a device on this machine.";
const needsFullLink = (machine: string) =>
  `${machine} is linked with limited access. Link it again with full access to use its devices.`;

const OWN = "device";
type Contributed = ExtensionPoint.Contribution<Source.Descriptor, Host>;

const isPool = ({ descriptor }: Contributed) => descriptor.platform === undefined;

const plain = ({ id, name, platform, kind, state, from }: Found & { from: Contributed }) => ({
  deviceId: id,
  name,
  platform,
  kind,
  state,
  ...(from.extensionId === OWN
    ? {}
    : {
        source: {
          id: from.extensionId,
          title: from.descriptor.title,
          pool: isPool(from),
        },
      }),
});

const canOf = ({ buttons = [], tools, frame }: Host) => [
  ...buttons,
  ...(tools === undefined ? [] : (["tools"] as const)),
  ...(frame === undefined ? [] : (["frame"] as const)),
];

const PRESSED: Partial<Record<Key, string>> = {
  home: "Home",
  back: "Back",
  recents: "App switcher",
  lock: "Lock",
  rotate: "Rotate",
};
const GIVEN = { grant: "Granted", revoke: "Revoked", reset: "Reset" } as const;
const wordsOf = (name: string) =>
  name.charAt(0).toUpperCase() + name.slice(1).replaceAll(/[A-Z]/g, (at) => ` ${at.toLowerCase()}`);
const noteOfSettings = (settings: Settings) =>
  Object.entries(settings)
    .map(([name, value]) => {
      const word = typeof value === "boolean" ? (value ? "on" : "off") : value;
      return `${wordsOf(name)}: ${word.replaceAll("-", " ")}`;
    })
    .join(", ");
const noteOf = (change: Change, { note = noteOfSettings }: HostTools): string => {
  switch (change.do) {
    case "set":
      return note(change.settings);
    case "locate":
      return change.at === null
        ? "Location cleared"
        : `Location: ${change.at.latitude}, ${change.at.longitude}`;
    case "permit":
      return `${GIVEN[change.access]} ${change.permission.replaceAll("-", " ")} for ${change.app}`;
    case "notify":
      return `Notification to ${change.app}`;
  }
};

/** What each platform needs before this machine has devices of it. */
const missingOf = (sources: ReadonlyArray<Contributed>): Listed["missing"] =>
  (["ios", "android"] as const).flatMap((platform) => {
    const own = sources.filter(({ descriptor }) => descriptor.platform === platform);
    const needs = own.map(({ implementation }) => implementation.needs?.());
    if (needs.includes(undefined)) return [];
    const [first = DEFAULT_NEEDS[platform]] = needs;
    return [{ platform, needs: first }];
  });

const as = (caller: Caller): Calls.As => ({
  who: "automation",
  level: "full-access",
  for: caller,
});

/** An item now and again whenever `follow` calls back, at most one waiting. */
const whenever = (follow: (listener: () => void) => () => void) =>
  EffectStream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          Queue.offerUnsafe(queue, undefined);
          return follow(() => Queue.offerUnsafe(queue, undefined));
        }),
        (stop) => Effect.sync(stop),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );

/** Agents, bots and automations go through a thread's claim instead. */
const byPerson = (caller: Caller) =>
  Claims.isPerson(caller)
    ? Effect.void
    : caller.device !== undefined && caller.who !== "agent" && caller.thread === undefined
      ? fail("Using devices needs full access. Pair this one again with full access.")
      : fail("Only a person does this. An agent uses device.open, then device.act.");

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "devices",
      titleKey: "page.devices.title",
      icon: "phone",
      navGroupKey: "navGroup.workspace",
      order: 115,
      scopes: ["user", "space"],
      keywords: ["simulator", "emulator", "iphone", "android", "phone"],
    });
    yield* Setting.declareSection({
      id: "device.machines",
      page: "devices",
      titleKey: "section.machines",
      sectionOrder: 20,
      order: 10,
      scopes: ["user", "space"],
      view: "device.settings.machines",
    });
    yield* Setting.declare(Agents);
    const calls = yield* Calls.Calls;
    const { path: data } = yield* DataDirectory;
    const helpers = Helpers.make(NodePath.join(data, "helpers"));
    const android = Android.make({ folder: NodePath.join(data, "agent-tool"), ...helpers });
    const ios = Ios.make(helpers);
    const builtIn = [
      ...(android === undefined
        ? []
        : [{ title: "Android Emulators", platform: "android", host: android } as const]),
      ...(ios === undefined
        ? []
        : [{ title: "iOS Simulators", platform: "ios", host: ios } as const]),
    ];
    for (const { host, ...descriptor } of builtIn) {
      yield* ExtensionPoint.contribute(Source.point, { descriptor, implementation: host });
    }
    const sources = ExtensionPoint.contributions(Source.point).pipe(
      Effect.provideContext(yield* Effect.context<Extension.Services>()),
    );
    const claims = Claims.make(Date.now);
    const activity = Activity.make(Date.now);
    const screens = Screens.make();
    const { path: home } = yield* KernelHome;
    const decoder = process.platform === "linux" ? Decoder.make(home) : undefined;
    let getting = false;
    /** The hosts whose changes someone is told of. */
    const followed = new Map<Host, AbortController>();
    const follow = (hosts: ReadonlyArray<Host>) => {
      for (const [host, stop] of followed) {
        if (hosts.includes(host)) continue;
        stop.abort();
        followed.delete(host);
      }
      for (const host of hosts) {
        if (followed.has(host)) continue;
        const stop = new AbortController();
        followed.set(host, stop);
        void host.follow(changed, stop.signal);
      }
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        follow([]);
        return Promise.all([screens.close(), ...builtIn.map(({ host }) => host.close())]);
      }),
    );

    type Opened = (typeof OpenedDevices.Type)[number];
    const opened = new Map<string, Opened>();
    const openings = new Set<() => void>();
    let order = 0;

    // Following the devices costs a process, so it runs only while someone looks.
    const listeners = new Set<() => void>();
    const changed = () => {
      for (const listener of listeners) listener();
    };
    let using: ReadonlyArray<{ readonly host: Host; readonly serial: string }> = [];
    let hosts: ReadonlyArray<Host> = builtIn.map(({ host }) => host);
    const listen = (listener: () => void) => {
      listeners.add(listener);
      follow(hosts);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) follow([]);
      };
    };
    yield* ExtensionPoint.watch(Source.point).pipe(
      EffectStream.runForEach((all) =>
        Effect.sync(() => {
          hosts = all.map(({ implementation }) => implementation);
          if (listeners.size > 0) follow(hosts);
          changed();
        }),
      ),
      Effect.forkScoped,
    );

    yield* Setting.declare(ShowFrame);
    if (decoder !== undefined) yield* Setting.declare(OpenH264);
    const drawnBy = new Set<string>([OpenH264.id, ShowFrame.id]);
    yield* EffectStream.unwrap(Setting.changes()).pipe(
      EffectStream.filter(({ item }) => item._tag === "Changed" && drawnBy.has(item.setting.id)),
      EffectStream.runForEach(() => Effect.sync(changed)),
      Effect.forkScoped,
    );
    const frameState = Effect.all([Setting.get(ShowFrame), Setting.inspect(ShowFrame.id)]).pipe(
      Effect.map(([showFrame, { layer }]) => ({
        showFrame,
        ...(layer === "space" ? { showFrameLayer: layer } : {}),
      })),
      Effect.orElseSucceed(() => ({ showFrame: true })),
    );
    const shows = Setting.get(OpenH264).pipe(Effect.orElseSucceed(() => true));
    const decoderState =
      decoder === undefined
        ? Effect.succeed({})
        : Effect.map(shows, (on) => ({
            decoder: !on
              ? ("off" as const)
              : getting
                ? ("getting" as const)
                : decoder.isThere()
                  ? ("ready" as const)
                  : ("needed" as const),
          }));

    /** The devices of every source, and why one that should have some has none. */
    const look = Effect.flatMap(sources, (all) =>
      Effect.forEach(
        all,
        (from) =>
          attempt(from.implementation.list).pipe(
            Effect.match({
              onSuccess: (devices) => ({
                devices: devices.map((each) => ({ ...each, from, host: from.implementation })),
              }),
              onFailure: ({ reason }) => ({
                devices: [],
                silent: from.implementation,
                problem: `${from.descriptor.title}: ${reason.trim().split("\n")[0]}`,
              }),
            }),
          ),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((answers) => ({
          devices: answers.flatMap(({ devices }) => devices),
          problems: answers.flatMap((each) => ("problem" in each ? [each.problem] : [])),
          silent: answers.flatMap((each) => ("silent" in each ? [each.silent] : [])),
          missing: missingOf(all),
        })),
      ),
    ).pipe(
      Effect.tap(({ silent, devices }) =>
        Effect.sync(() => {
          const now = [
            ...devices.flatMap(({ host, serial }) =>
              serial === undefined ? [] : [{ host, serial }],
            ),
            // One whose tools didn't answer this time may still have its devices.
            ...using.filter(({ host }) => silent.includes(host)),
          ];
          for (const { host, serial } of using) {
            if (now.some((each) => each.serial === serial)) continue;
            void host.release(serial).catch(() => {});
          }
          using = now;
        }),
      ),
    );
    const found = Effect.map(look, ({ devices }) => devices);

    const device = (deviceId: string) =>
      Effect.gen(function* () {
        const one = (yield* found).find(({ id }) => id === deviceId);
        return (
          one ?? (yield* fail(`This machine has no device ${deviceId}. device.list has them all.`))
        );
      });
    const running = (deviceId: string) =>
      Effect.gen(function* () {
        const one = yield* device(deviceId);
        const { serial } = one;
        return serial === undefined || one.state !== "on"
          ? yield* fail(
              one.state === "off"
                ? `${one.name} is off. device.open starts it.`
                : `${one.name} is still starting. Try again in a few seconds.`,
            )
          : { ...one, serial };
      });

    if (decoder !== undefined) {
      yield* Command.handle(GetDecoder, (_, caller) =>
        Effect.gen(function* () {
          yield* byPerson(caller);
          if (!(yield* shows)) {
            return yield* fail("The video decoder is turned off in Settings, under Devices.");
          }
          getting = true;
          changed();
          yield* attempt(decoder.get).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                getting = false;
                changed();
              }),
            ),
          );
          return {};
        }),
      );
    }

    /** Only a thread's agent ever holds a device, so only one is asked about. */
    const mayUse = (caller: Caller) =>
      Claims.agentThread(caller) === undefined
        ? Effect.void
        : Setting.get(Agents).pipe(
            Effect.mapError(said),
            Effect.flatMap((on) =>
              on
                ? Effect.void
                : fail(
                    "Agents can’t use devices. The person can allow it in Settings, under Devices.",
                  ),
            ),
          );

    const linked = (caller: Caller) =>
      calls.run("machines.links", {}, as(caller)).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Links)),
        Effect.map(({ links }) => links),
        Effect.orElseSucceed(() => []),
      );
    /** Asks the machine that has the device, which decides, as the agent that asked here. */
    const there = <A>(
      command: { readonly id: string; readonly output: Schema.Codec<A, unknown> },
      machine: string,
      input: object,
      caller: Caller,
    ): Effect.Effect<A, Command.Failure> =>
      Effect.gen(function* () {
        if (command.id !== List.id && Claims.agentThread(caller) === undefined) {
          return yield* fail(
            `Run it on ${machine} itself: un run --machine ${machine} ${command.id}`,
          );
        }
        if (caller.level !== "full-access") return yield* fail(NEEDS_FULL_THREAD);
        const link = (yield* linked(caller)).find(({ name }) => name === machine);
        if (link !== undefined && link.level !== "full-access") {
          return yield* fail(needsFullLink(machine));
        }
        const answer = yield* calls
          .run("machines.call", { machine, command: command.id, input }, as(caller))
          .pipe(
            // The other machine's own words, without the names of the commands that carried them.
            Effect.mapError(({ message }) =>
              fail(message.replace(/^(?:[\w.]+ failed(?: on [\w-]+)?: )+/, "")),
            ),
            Effect.flatMap(Schema.decodeUnknownEffect(Answer)),
            Effect.flatMap(({ output }) => Schema.decodeUnknownEffect(command.output)(output)),
            Effect.mapError(said),
          );
        return answer;
      });

    yield* Command.handle(List, (_, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        const { devices: mine, problems, missing } = yield* look;
        const own: Listed = {
          devices: mine.map(plain),
          missing,
          unavailable: problems.map((reason) => ({ reason })),
        };
        if (caller.origin !== undefined) return own;
        const others = yield* Effect.forEach(
          yield* linked(caller),
          ({ name: machine }) =>
            there(List, machine, {}, caller).pipe(
              Effect.timeoutOrElse({
                duration: LIST_MOST,
                orElse: () => Effect.fail(fail(`${machine} doesn't answer.`)),
              }),
              Effect.match({
                onSuccess: ({ devices, unavailable }) => ({
                  devices: devices.map((each) => ({ ...each, machine })),
                  unavailable: unavailable.map(({ reason }) => ({ machine, reason })),
                }),
                onFailure: ({ reason }) => ({ devices: [], unavailable: [{ machine, reason }] }),
              }),
            ),
          { concurrency: "unbounded" },
        );
        return {
          devices: [...own.devices, ...others.flatMap(({ devices }) => devices)],
          missing,
          unavailable: [...own.unavailable, ...others.flatMap(({ unavailable }) => unavailable)],
        };
      }),
    );

    const start = (deviceId: string, thread?: string) =>
      Effect.gen(function* () {
        const one = yield* device(deviceId);
        const starting = one.host.start(deviceId, thread);
        changed();
        yield* attempt(() => starting).pipe(Effect.ensuring(Effect.sync(changed)));
        return {};
      });
    yield* Command.handle(Start, ({ deviceId, threadId }, caller) =>
      Effect.andThen(byPerson(caller), start(deviceId, threadId)),
    );
    yield* Command.handle(Stop, ({ deviceId }, caller) =>
      Effect.gen(function* () {
        yield* byPerson(caller);
        const one = yield* device(deviceId);
        const { serial } = one;
        if (one.kind === "phone" && !isPool(one.from))
          return yield* fail(`${one.name} is a phone. Turn it off there.`);
        if (serial === undefined) return {};
        claims.forget(deviceId);
        activity.forget(deviceId);
        yield* attempt(() => one.host.release(serial)).pipe(Effect.ignore);
        yield* attempt(() => one.host.stop(deviceId, serial));
        changed();
        return {};
      }),
    );
    yield* Command.handle(Input, ({ deviceId, watcher, events }, caller) =>
      Effect.gen(function* () {
        yield* byPerson(caller);
        const wasAgents = claims.agentActing(deviceId);
        claims.touched(deviceId);
        if (wasAgents) changed();
        yield* attempt(() => screens.input(deviceId, events, watcher));
        for (const event of events) {
          const pressed = event.type === "key" ? PRESSED[event.key] : undefined;
          if (pressed !== undefined) activity.note(deviceId, pressed);
        }
        if (events.some((event) => event.type === "key" && event.key === "rotate")) changed();
        return {};
      }),
    );

    yield* Command.handle(Open, ({ deviceId, machine }, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        const thread = Claims.agentThread(caller);
        if (machine !== undefined) yield* there(Open, machine, { deviceId }, caller);
        else {
          const one = yield* device(deviceId);
          const refused = claims.claim(deviceId, one.name, caller);
          if (refused !== undefined) return yield* fail(refused);
          yield* start(deviceId, caller.origin === undefined ? thread : undefined).pipe(
            Effect.onError(() => Effect.sync(() => claims.release(deviceId, caller))),
          );
        }
        if (thread !== undefined && caller.origin === undefined) {
          opened.set(thread, {
            threadId: thread,
            deviceId,
            ...(machine === undefined ? {} : { machine }),
            order: ++order,
          });
          for (const listener of openings) listener();
        }
        changed();
        return {};
      }),
    );
    yield* Command.handle(Close, ({ deviceId, machine }, caller) =>
      Effect.gen(function* () {
        if (machine !== undefined) yield* there(Close, machine, { deviceId }, caller);
        else if (claims.release(deviceId, caller)) {
          const one = (yield* found).find(({ id }) => id === deviceId);
          const { serial } = one ?? {};
          if (one !== undefined && serial !== undefined) {
            yield* attempt(() => one.host.release(serial)).pipe(Effect.ignore);
          }
        }
        const shown = opened.get(Claims.agentThread(caller) ?? "");
        if (shown?.deviceId === deviceId && shown.machine === machine)
          opened.delete(shown.threadId);
        for (const listener of openings) listener();
        changed();
        return {};
      }),
    );
    yield* Command.handle(Snapshot, ({ deviceId, machine }, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        if (machine !== undefined) return yield* there(Snapshot, machine, { deviceId }, caller);
        const { serial, name, host } = yield* running(deviceId);
        if (!claims.sees(deviceId, caller)) {
          return yield* fail(`Open ${name} with device.open first.`);
        }
        return yield* attempt(() => host.snapshot(serial));
      }),
    );
    /** Refuses whoever doesn't hold the device now, and shows who acts on it. */
    const acting = (deviceId: string, name: string, caller: Caller) =>
      Effect.gen(function* () {
        const refused = claims.act(deviceId, name, caller);
        if (refused !== undefined) return yield* fail(refused);
        changed();
        setTimeout(changed, Claims.AGENT_ACTS + 100).unref();
      });
    yield* Command.handle(Act, ({ deviceId, machine, action }, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        if (machine !== undefined) return yield* there(Act, machine, { deviceId, action }, caller);
        const { serial, name, host } = yield* running(deviceId);
        yield* acting(deviceId, name, caller);
        yield* attempt(() =>
          host.act(
            serial,
            "ref" in action ? { ...action, ref: action.ref.replace(/^@/, "") } : action,
          ),
        );
        if (action.do === "open") activity.note(deviceId, `Opened ${action.app}`);
        return {};
      }),
    );
    yield* Command.handle(Adjust, ({ deviceId, machine, change }, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        if (machine !== undefined)
          return yield* there(Adjust, machine, { deviceId, change }, caller);
        const { serial, name, host } = yield* running(deviceId);
        const { tools } = host;
        if (tools === undefined) return yield* fail(`${name} has no settings to change from here.`);
        yield* acting(deviceId, name, caller);
        yield* attempt(() => tools.change(serial, change));
        activity.note(deviceId, noteOf(change, tools));
        return {};
      }),
    );
    yield* Command.handle(GetFrame, ({ deviceId }, caller) =>
      Effect.gen(function* () {
        yield* byPerson(caller);
        const { name, host } = yield* device(deviceId);
        return yield* host.frame === undefined
          ? fail(`There is no picture of ${name}'s frame.`)
          : attempt(() => host.frame!(deviceId));
      }),
    );
    const captures = NodePath.join(data, "captures");
    /** Which device each kept picture is of, so that one is only read by who may see that device. */
    const pictured = new Map<string, string>();
    const saved = (png: Buffer, of?: string) =>
      Effect.sync(() => {
        NodeFS.mkdirSync(captures, { recursive: true, mode: 0o700 });
        const path = NodePath.join(captures, `${Date.now()}-${NodeCrypto.randomUUID()}.png`);
        NodeFS.writeFileSync(path, png, { mode: 0o600 });
        for (const old of NodeFS.readdirSync(captures).toSorted().slice(0, -CAPTURES_KEPT)) {
          NodeFS.rmSync(NodePath.join(captures, old), { force: true });
          pictured.delete(old);
        }
        if (of !== undefined) pictured.set(NodePath.basename(path), of);
        return { path, bytes: png.length };
      });
    /** Takes a picture on another machine and brings it here in parts. */
    const fetched = (machine: string, deviceId: string, caller: Caller) =>
      Effect.gen(function* () {
        const parts: Array<Buffer> = [];
        let from = 0;
        let of: string | undefined;
        while (true) {
          const {
            path,
            bytes,
            data: sent = "",
          } = yield* there(
            Screenshot,
            machine,
            { deviceId, part: { from, ...(of === undefined ? {} : { of }) } },
            caller,
          );
          of = NodePath.basename(path);
          const part = Buffer.from(sent, "base64");
          parts.push(part);
          from += part.length;
          if (bytes > PICTURE_MOST || (part.length === 0 && from < bytes)) {
            return yield* fail(`${machine} didn't send the whole picture.`);
          }
          if (from >= bytes) return Buffer.concat(parts);
        }
      });
    yield* Command.handle(Screenshot, ({ deviceId, machine, part }, caller) =>
      Effect.gen(function* () {
        yield* mayUse(caller);
        if (machine !== undefined) {
          return yield* saved(yield* fetched(machine, deviceId, caller));
        }
        const { serial, name, host } = yield* running(deviceId);
        if (!claims.sees(deviceId, caller)) {
          return yield* fail(`Open ${name} with device.open first.`);
        }
        if (part?.of !== undefined && pictured.get(part.of) !== deviceId) {
          return yield* fail(`That picture of ${name} isn't there any more. Take a new one.`);
        }
        const { path } =
          part?.of === undefined
            ? yield* saved(yield* attempt(() => host.screenshot(serial)), deviceId)
            : { path: NodePath.join(captures, part.of) };
        const png = yield* attempt(() => NodeFS.promises.readFile(path));
        return {
          path,
          bytes: png.length,
          ...(part === undefined
            ? {}
            : { data: png.subarray(part.from, part.from + PART_MOST).toString("base64") }),
        };
      }),
    );

    yield* Stream.handle(Screen, ({ deviceId, watcher }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          yield* byPerson(caller);
          const { serial, host } = yield* running(deviceId);
          const source = { serial, open: (signal: AbortSignal) => host.screen(serial, signal) };
          return EffectStream.fromAsyncIterable(screens.watch(deviceId, source, watcher), said);
        }),
      ).pipe(
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    yield* Stream.handle(Tools, ({ deviceId, elements = false }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          yield* byPerson(caller);
          const { serial, name, host } = yield* running(deviceId);
          const { tools } = host;
          if (tools === undefined) return yield* fail(`${name} has no settings to read.`);
          let known:
            | { readonly settings: Settings; readonly at: number; readonly after: unknown }
            | undefined;
          const settings = async () => {
            const after = activity.of(deviceId);
            if (
              known === undefined ||
              known.after !== after ||
              known.at < Date.now() - SETTINGS_LAST
            )
              known = { settings: await tools.settings(serial), at: Date.now(), after };
            return known.settings;
          };
          const noted = whenever((listener) => activity.follow(deviceId, listener));
          return EffectStream.merge(EffectStream.tick(LOOK_EVERY), noted).pipe(
            EffectStream.mapEffect(() =>
              attempt(() => Promise.all([tools.look(serial, elements), settings()])),
            ),
            EffectStream.map(([seen, now]) => ({
              ...seen,
              settings: now,
              activity: activity.of(deviceId) ?? [],
            })),
            EffectStream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
          );
        }),
      ).pipe(
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    const openedFor = (caller: Caller) =>
      [...opened.values()].filter(
        ({ threadId }) => Claims.isPerson(caller) || threadId === Claims.agentThread(caller),
      );
    yield* Stream.handle(Opened, (_, { caller }) =>
      whenever((listener) => {
        openings.add(listener);
        return () => openings.delete(listener);
      }).pipe(
        EffectStream.map(() => ({ opened: openedFor(caller) })),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    yield* Stream.handle(Sources, () =>
      ExtensionPoint.watch(Source.point).pipe(
        EffectStream.map((all) => ({
          ready: all.flatMap(({ descriptor, implementation }) =>
            descriptor.platform === undefined || implementation.needs?.() !== undefined
              ? []
              : [descriptor.title],
          ),
          missing: missingOf(all),
        })),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );
    yield* Stream.handle(Changes, (_, { caller }) => {
      const here = calls.run("machines.status", {}, as(caller)).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Named)),
        Effect.map(({ name }) => name),
        Effect.orElseSucceed(() => "This machine"),
      );
      return EffectStream.unwrap(
        Effect.map(here, (name) =>
          whenever(listen).pipe(
            EffectStream.mapEffect(() => look),
            EffectStream.mapEffect((all) =>
              Effect.map(Effect.all([decoderState, frameState]), ([state, framing]) => ({
                all,
                state: { ...state, ...framing },
              })),
            ),
            EffectStream.map(
              ({ all: { devices, problems, missing }, state }): typeof Changes.item.Type => ({
                ...state,
                problems,
                here: name,
                devices: devices.map((each) => ({
                  ...plain(each),
                  agentActing: claims.sees(each.id, caller) && claims.agentActing(each.id),
                  can: canOf(each.host),
                  ...(each.system === undefined ? {} : { system: each.system }),
                  ...(each.turned === true ? { turned: true } : {}),
                })),
                missing,
                opened: openedFor(caller),
              }),
            ),
            EffectStream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
            EffectStream.zipWithIndex,
            EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
          ),
        ),
      );
    });
  }),
});
