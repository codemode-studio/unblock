import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Action, Found, Host, Session, Snapshot } from "./host.ts";
import * as Program from "./program.ts";
import * as Simulator from "./simulator.ts";
import { type Change, Frame, type Look, Settings, type Tools } from "./tools.ts";

const START_MOST = 180_000;
const STOP_MOST = 60_000;
const ANSWER_MOST = 30_000;
/** As long as a thread's claim lasts without use. */
const IDLE_MOST = 10 * 60_000;
const LOOK_EVERY = 5_000;
const LOOK_AGAIN = 5_000;
const LINK = /^[a-z][a-z0-9+.-]*:\S+$/i;
const APP = /^[A-Za-z0-9][\w-]*(\.[\w-]+)+$/;
/** Set inside a simulator while Xcode's Device Hub has its touches and keys, so ours are lost. */
const TAKEN = "com.apple.coredevice.dtuhidd.active";
const HUB =
  "Xcode's Device Hub has this simulator's touches and keys. Quit Device Hub, then turn the simulator off and start it again.";

interface Listed {
  readonly devices: Record<
    string,
    ReadonlyArray<{
      readonly udid: string;
      readonly name: string;
      readonly state: string;
      readonly isAvailable: boolean;
      readonly deviceTypeIdentifier: string;
    }>
  >;
}

/** What serve-sim's helper inside the simulator calls the settings `simctl ui` doesn't have. */
const INSIDE = {
  liquidGlass: "liquid-glass",
  colorFilter: "color-filter",
  reduceMotion: "reduce-motion",
  reduceTransparency: "reduce-transparency",
  showBorders: "show-borders",
  voiceOver: "voiceover",
} as const satisfies Partial<Record<keyof Settings, string>>;
const isInside = (name: string): name is keyof typeof INSIDE => name in INSIDE;
const ON = /^(on|enabled)$/;
const OFF = /^(off|disabled)$/;
/** What `said` has for each setting, without those this iOS doesn't know. */
const settingsFrom = (said: Partial<Record<keyof Settings, string | undefined>>) =>
  Object.entries(said).reduce<Settings>((known, [name, words = ""]) => {
    const word = words.trim().toLowerCase();
    const value = ON.test(word) ? true : OFF.test(word) ? false : word;
    return Option.match(Schema.decodeUnknownOption(Settings)({ [name]: value }), {
      onNone: () => known,
      onSome: (one) => ({ ...known, ...one }),
    });
  }, {});

const nothing = () => undefined;

const FRAME_ART = NodePath.join(import.meta.dirname, "frame-art.js");

/** `com.apple.CoreSimulator.SimRuntime.iOS-27-0` as "iOS 27.0", or undefined for a watch or a TV. */
const systemOf = (runtime: string) => {
  const [, version] = /\.iOS-([\d-]+)$/.exec(runtime) ?? [];
  return version && `iOS ${version.replaceAll("-", ".")}`;
};

const chosen = () => {
  try {
    return NodeFS.readlinkSync("/var/db/xcode_select_link");
  } catch {
    return "/Applications/Xcode.app/Contents/Developer";
  }
};

/**
 * Xcode's own folder. Its programs are run from there and never through `xcrun`, which puts up an
 * offer to install them on the screen of a Mac without Xcode.
 */
const xcodeIn = (env: NodeJS.ProcessEnv) => {
  const folder = env.DEVELOPER_DIR || chosen();
  return NodeFS.existsSync(NodePath.join(folder, "usr/bin/simctl")) ? folder : undefined;
};

const isOn = ({ state }: { readonly state: string }) => Number(state !== "Shutdown");

/** Runs `run` for a simulator, or waits with whoever already does. */
const once = (
  running: Map<string, Promise<void>>,
  id: string,
  run: () => Promise<void>,
): Promise<void> => {
  const known = running.get(id);
  if (known !== undefined) return known;
  const started = run().finally(() => running.delete(id));
  running.set(id, started);
  return started;
};

export interface Options {
  /** A Node that may load serve-sim's module, the module, and its helper for settings. */
  readonly serveSim: () => Promise<{
    readonly node: string;
    readonly module: string;
    readonly settings: string;
  }>;
  readonly env?: NodeJS.ProcessEnv;
}

/** The iOS Simulators of this Mac, or undefined without Xcode. Nothing here opens a window. */
export const make = ({ serveSim, env = process.env }: Options): Host | undefined => {
  const xcode = xcodeIn(env);
  if (xcode === undefined) return undefined;
  const simctl = Program.make(NodePath.join(xcode, "usr/bin/simctl"));
  const osascript = Program.make("/usr/bin/osascript");
  const starting = new Map<string, Promise<void>>();
  const stopping = new Map<string, Promise<void>>();
  /** The simulators that lie on their side. Only what turned one knows. */
  const turned = new Set<string>();
  /** The process agents and tools reach each simulator through, until none used it for a while. */
  const agents = new Map<
    string,
    { readonly simulator: Promise<Simulator.Simulator>; idle: NodeJS.Timeout | undefined }
  >();

  const list = async (): Promise<ReadonlyArray<Found>> => {
    const { devices } = JSON.parse(
      await simctl.run(["list", "devices", "--json"], { timeout: 20_000 }),
    ) as Listed;
    const all = Object.entries(devices).flatMap(([runtime, found]) => {
      const system = systemOf(runtime);
      if (system === undefined) return [];
      return found.filter((each) => each.isAvailable).map((each) => ({ ...each, system }));
    });
    const running = all.toSorted((a, b) => isOn(b) - isOn(a));
    for (const { udid, state } of all) if (state === "Shutdown") turned.delete(udid);
    return running.map(({ udid, name, state, system }) => ({
      id: udid,
      name: all.some((other) => other.name === name && other.udid !== udid)
        ? `${name} (${system})`
        : name,
      platform: "ios",
      kind: "simulator",
      serial: state === "Shutdown" ? undefined : udid,
      state: starting.has(udid)
        ? "starting"
        : state === "Booted"
          ? "on"
          : state === "Shutdown"
            ? "off"
            : "starting",
      system,
      ...(turned.has(udid) ? { turned: true } : {}),
    }));
  };

  const start = (id: string) =>
    once(starting, id, async () => {
      await stopping.get(id)?.catch(() => {});
      // Boots it if it is off, and answers once it can be used.
      await simctl.run(["bootstatus", id, "-b"], { timeout: START_MOST });
    });
  const stop = (id: string) =>
    once(stopping, id, async () => {
      await simctl.run(["shutdown", id], { timeout: STOP_MOST });
    });

  /** Whether Device Hub has a simulator's input, looked at again once it may have changed. */
  const taken = new Map<string, { readonly at: number; readonly is: Promise<boolean> }>();
  const isTaken = (udid: string) => {
    const known = taken.get(udid);
    if (known !== undefined && Date.now() - known.at < LOOK_AGAIN) return known.is;
    const is = simctl.run(["spawn", udid, "notifyutil", "-g", TAKEN], { timeout: 5_000 }).then(
      (said) => said.trim() === `${TAKEN} 1`,
      () => false,
    );
    taken.set(udid, { at: Date.now(), is });
    return is;
  };

  const launch = async (udid: string) => {
    const { node, module } = await serveSim();
    return Simulator.launch({ udid, xcode, env, node, module, isTurned: () => turned.has(udid) });
  };

  const release = async (udid: string) => {
    const agent = agents.get(udid);
    agents.delete(udid);
    clearTimeout(agent?.idle);
    await (await agent?.simulator.catch(() => undefined))?.close();
  };
  const ask = async (udid: string, wanted: Parameters<Simulator.Simulator["ask"]>[0]) => {
    let agent = agents.get(udid);
    if (agent === undefined) {
      agent = { simulator: launch(udid), idle: undefined };
      agents.set(udid, agent);
      const forget = () => {
        clearTimeout(agent?.idle);
        if (agents.get(udid) === agent) agents.delete(udid);
      };
      void agent.simulator.then(({ gone }) => gone).then(forget, forget);
    }
    clearTimeout(agent.idle);
    try {
      return await (await agent.simulator).ask(wanted);
    } finally {
      clearTimeout(agent.idle);
      if (agents.get(udid) === agent) {
        agent.idle = setTimeout(() => void release(udid), IDLE_MOST).unref();
      }
    }
  };

  const openApp = async (udid: string, app: string) => {
    if (!LINK.test(app) && !APP.test(app)) {
      throw new Error(
        `${app} is neither an app's bundle id, such as com.apple.Preferences, nor a link.`,
      );
    }
    const args = LINK.test(app) ? ["openurl", udid, app] : ["launch", udid, app];
    await simctl.run(args, { timeout: ANSWER_MOST }).catch(() => {
      throw new Error(
        LINK.test(app) ? `No app on the simulator opens ${app}.` : `${app} isn't installed there.`,
      );
    });
  };

  const screen = async (udid: string, signal: AbortSignal): Promise<Session> => {
    const { session, close } = await launch(udid);
    signal.addEventListener("abort", () => void close());
    if (signal.aborted) await close();
    signal.throwIfAborted();
    let lost = false;
    return {
      ...session,
      input: (event, size) => {
        void isTaken(udid).then((is) => (lost = is));
        if (lost) throw new Error(HUB);
        if (event.type === "key" && event.key === "rotate" && !turned.delete(udid)) {
          turned.add(udid);
        }
        session.input(event, size);
      },
    };
  };

  /** simctl writes a picture only to a file. */
  const screenshot = async (udid: string) => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-simulator-"));
    try {
      const file = NodePath.join(folder, "screen.png");
      await simctl.run(["io", udid, "screenshot", "--type=png", file]);
      return NodeFS.readFileSync(file);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  };

  const ui = (udid: string, ...args: ReadonlyArray<string>) => simctl.run(["ui", udid, ...args]);
  const inside = async (udid: string, ...args: ReadonlyArray<string>) =>
    simctl.run(["spawn", udid, (await serveSim()).settings, ...args]);

  const settings = async (udid: string): Promise<Settings> => {
    const [appearance, textSize, increaseContrast, own] = await Promise.all([
      ui(udid, "appearance").catch(nothing),
      ui(udid, "content_size").catch(nothing),
      ui(udid, "increase_contrast").catch(nothing),
      inside(udid, "status").then(
        (said) => JSON.parse(said) as Record<string, string>,
        () => ({}) as Record<string, string>,
      ),
    ]);
    return settingsFrom({
      appearance,
      textSize,
      increaseContrast,
      liquidGlass: own[INSIDE.liquidGlass],
      colorFilter: own[INSIDE.colorFilter],
      reduceMotion: own[INSIDE.reduceMotion],
      reduceTransparency: own[INSIDE.reduceTransparency],
      showBorders: own[INSIDE.showBorders],
      voiceOver: own[INSIDE.voiceOver],
    });
  };

  const set = async (udid: string, wanted: Settings) => {
    const { appearance, textSize, increaseContrast, ...rest } = wanted;
    if (appearance !== undefined) await ui(udid, "appearance", appearance);
    if (textSize !== undefined) await ui(udid, "content_size", textSize);
    if (increaseContrast !== undefined) {
      await ui(udid, "increase_contrast", increaseContrast ? "enabled" : "disabled");
    }
    for (const [name, value] of Object.entries(rest)) {
      if (!isInside(name)) continue;
      const word = typeof value === "boolean" ? (value ? "on" : "off") : value;
      await inside(udid, "set", INSIDE[name], word);
    }
  };

  const change = async (udid: string, wanted: Change) => {
    switch (wanted.do) {
      case "set":
        return set(udid, wanted.settings);
      case "locate": {
        const { at } = wanted;
        const place = at === null ? ["clear"] : ["set", `${at.latitude},${at.longitude}`];
        return void (await simctl.run(["location", udid, ...place]));
      }
      case "permit": {
        const { access, permission, app } = wanted;
        if (permission === "notifications") {
          throw new Error("Only the app itself can ask to send notifications on iOS.");
        }
        return void (await simctl.run(["privacy", udid, access, permission, app]));
      }
      case "notify": {
        const { app, text } = wanted;
        const said = JSON.stringify({ aps: { alert: text, sound: "default" } });
        await simctl.run(["push", udid, app, "-"], { input: said }).catch((error: unknown) => {
          throw String(error).includes("not authorized")
            ? new Error(`${app} isn't allowed to send notifications. Allow them in the app first.`)
            : error;
        });
      }
    }
  };

  const tools: Tools = {
    look: async (udid, elements) => (await ask(udid, { do: "look", elements })) as Look,
    settings,
    change,
  };

  const frames = new Map<string, Promise<Frame>>();
  const drawFrame = async (type: string) => {
    const { devicetypes } = JSON.parse(await simctl.run(["list", "devicetypes", "--json"])) as {
      readonly devicetypes: ReadonlyArray<{ readonly identifier: string; bundlePath: string }>;
    };
    const { bundlePath } = devicetypes.find(({ identifier }) => identifier === type) ?? {};
    if (bundlePath === undefined) throw new Error("Xcode has no frame for this simulator.");
    const drawn = await osascript.run(["-l", "JavaScript", FRAME_ART, bundlePath]);
    return Schema.decodeUnknownSync(Frame)(JSON.parse(drawn));
  };
  const frame = async (udid: string) => {
    const { devices } = JSON.parse(await simctl.run(["list", "devices", "--json"])) as Listed;
    const one = Object.values(devices)
      .flat()
      .find((each) => each.udid === udid);
    if (one === undefined) throw new Error("That simulator is gone.");
    const { deviceTypeIdentifier: type } = one;
    const known = frames.get(type);
    if (known !== undefined) return known;
    const drawing = drawFrame(type);
    frames.set(type, drawing);
    drawing.catch(() => frames.delete(type));
    return drawing;
  };

  return {
    buttons: ["lock", "rotate"],
    tools,
    frame,
    list,
    start,
    stop,
    screen,
    release,
    snapshot: async (udid) => (await ask(udid, { do: "snapshot" })) as Snapshot,
    act: async (udid, action: Action) => {
      if (action.do === "open") return openApp(udid, action.app);
      if (await isTaken(udid)) throw new Error(HUB);
      await ask(udid, action);
    },
    screenshot,
    follow: async (changed, signal) => {
      let before = "";
      while (!signal.aborted) {
        const now = JSON.stringify(await list().catch(() => []));
        if (now !== before) changed();
        before = now;
        await NodeTimers.setTimeout(LOOK_EVERY, undefined, { signal }).catch(() => {});
      }
    },
    close: async () => {
      await Promise.all([...agents.keys()].map(release));
    },
  };
};
