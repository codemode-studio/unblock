import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";

import type { Action, Found, Host, Session, Snapshot } from "./host.ts";
import * as Program from "./program.ts";
import * as Simulator from "./simulator.ts";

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
    }>
  >;
}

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
  /** A Node that may load serve-sim's module, and the module. */
  readonly serveSim: () => Promise<{ readonly node: string; readonly module: string }>;
  readonly env?: NodeJS.ProcessEnv;
}

/** The iOS Simulators of this Mac, or undefined without Xcode. Nothing here opens a window. */
export const make = ({ serveSim, env = process.env }: Options): Host | undefined => {
  const xcode = xcodeIn(env);
  if (xcode === undefined) return undefined;
  const simctl = Program.make(NodePath.join(xcode, "usr/bin/simctl"));
  const starting = new Map<string, Promise<void>>();
  const stopping = new Map<string, Promise<void>>();
  /** The process agents reach each simulator through, until none used it for a while. */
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

  const launch = async (udid: string) =>
    Simulator.launch({ udid, xcode, env, ...(await serveSim()) });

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

  return {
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
