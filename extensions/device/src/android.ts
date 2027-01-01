import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";

import * as AgentTool from "./agent-tool.ts";
import * as AndroidTools from "./android-tools.ts";
import type { Action, Found, Host, Session } from "./host.ts";
import * as Program from "./program.ts";
import * as Scrcpy from "./scrcpy.ts";

const START_MOST = 180_000;
const STOP_MOST = 20_000;
const LOOK_EVERY = 500;
const APP = /^[A-Za-z][\w]*(\.[\w]+)+$/;
const LINK = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;

/** How far the device's own display is turned, in quarters. */
const LIES = /displayId=0,[^}]*?orientation=(\d)/;

const sdkIn = (env: NodeJS.ProcessEnv) =>
  [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    NodePath.join(
      env.HOME ?? NodeOS.homedir(),
      process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk",
    ),
  ].find((folder) => folder && NodeFS.existsSync(NodePath.join(folder, "platform-tools", "adb")));

const spoken = (id: string) => id.replaceAll("_", " ");

export interface Options {
  /** Where the agents' tool keeps what it writes. */
  readonly folder: string;
  readonly scrcpyServer: () => Promise<string>;
  readonly agentDevice: () => Promise<string>;
  readonly env?: NodeJS.ProcessEnv;
}

/** The Android devices of this machine, or undefined without its SDK. */
export const make = ({
  folder,
  scrcpyServer,
  agentDevice,
  env = process.env,
}: Options): Host | undefined => {
  const sdk = sdkIn(env);
  if (sdk === undefined) return undefined;
  const adb = Program.make(NodePath.join(sdk, "platform-tools", "adb"));
  const emulator = NodePath.join(sdk, "emulator", "emulator");
  const tool = AgentTool.make(folder, agentDevice);
  const { tools, close } = AndroidTools.make(adb, tool.observe);
  const starting = new Map<string, Promise<void>>();
  const stopping = new Map<string, Promise<void>>();
  const closing = new AbortController();

  const property = async (serial: string, name: string) =>
    (
      await adb.run(["-s", serial, "shell", "getprop", name], { timeout: 5_000 }).catch(() => "")
    ).trim();

  const attached = async (): Promise<ReadonlyArray<Found>> => {
    const lines = (await adb.run(["devices"])).split("\n").slice(1);
    const serials = lines.flatMap((line) => {
      const [serial, state] = line.trim().split(/\s+/);
      return serial && (state === "device" || state === "offline") ? [{ serial, state }] : [];
    });
    const found = await Promise.all(
      serials.map(async ({ serial, state }): Promise<Found | undefined> => {
        const isEmulator = serial.startsWith("emulator-");
        const [avd, model, booted] = await Promise.all([
          isEmulator ? property(serial, "ro.boot.qemu.avd_name") : "",
          isEmulator ? "" : property(serial, "ro.product.model"),
          property(serial, "sys.boot_completed"),
        ]);
        // An emulator just starting or ending doesn't say which it is yet.
        if (isEmulator && avd === "") return undefined;
        return {
          id: avd || serial,
          name: spoken(avd || model || serial),
          platform: "android",
          kind: isEmulator ? "emulator" : "phone",
          serial,
          state: state === "device" && booted === "1" ? "on" : "starting",
        };
      }),
    );
    return found.filter((device) => device !== undefined);
  };

  const virtual = () =>
    new Promise<ReadonlyArray<string>>((resolve) => {
      if (!NodeFS.existsSync(emulator)) return resolve([]);
      NodeChildProcess.execFile(emulator, ["-list-avds"], { timeout: 10_000 }, (_, listed) =>
        resolve(
          listed
            .split("\n")
            .map((line) => line.trim())
            .filter((name) => /^[\w.-]+$/.test(name)),
        ),
      );
    });

  const list = async (): Promise<ReadonlyArray<Found>> => {
    const [running, all] = await Promise.all([attached(), virtual()]);
    return [
      ...running,
      ...all
        .filter((id) => !running.some((device) => device.id === id))
        .map((id): Found => ({
          id,
          name: spoken(id),
          platform: "android",
          kind: "emulator",
          serial: undefined,
          state: starting.has(id) ? "starting" : "off",
        })),
    ];
  };
  const find = async (id: string) => (await list()).find((device) => device.id === id);

  const boot = async (id: string) => {
    let gone: string | undefined;
    await stopping.get(id)?.catch(() => {});
    closing.signal.throwIfAborted();
    if ((await find(id))?.serial === undefined) {
      const child = NodeChildProcess.spawn(
        emulator,
        [
          "-avd",
          id,
          "-no-window",
          "-no-audio",
          "-no-boot-anim",
          "-no-metrics",
          ...(env.UNBLOCK_EMULATOR_ARGS?.split(" ").filter(Boolean) ?? []),
        ],
        // It outlives this kernel: an update of Unblock must not turn a person's device off.
        { stdio: "ignore", detached: true, env },
      );
      child.once("exit", () => (gone = `${spoken(id)} stopped while it was starting.`));
      child.once("error", (error) => (gone = `${spoken(id)} didn't start: ${error.message}`));
      child.unref();
    }
    const until = Date.now() + START_MOST;
    while (Date.now() < until) {
      if (gone !== undefined) throw new Error(gone);
      if ((await find(id))?.state === "on") return;
      await NodeTimers.setTimeout(LOOK_EVERY, undefined, { signal: closing.signal });
    }
    throw new Error(`${spoken(id)} didn't finish starting in time.`);
  };

  /** Starts a device, or waits with whoever already is. */
  const start = (id: string) => {
    const known = starting.get(id);
    if (known !== undefined) return known;
    const started = boot(id).finally(() => starting.delete(id));
    starting.set(id, started);
    return started;
  };

  const shutDown = async (id: string, serial: string) => {
    await adb.run(["-s", serial, "shell", "reboot", "-p"]);
    const until = Date.now() + STOP_MOST;
    while (Date.now() < until) {
      if (!(await adb.run(["devices"])).includes(`${serial}\t`)) return;
      await NodeTimers.setTimeout(LOOK_EVERY, undefined, { signal: closing.signal });
    }
    throw new Error(`${spoken(id)} didn't turn off in time.`);
  };

  /** Turns an emulator off. A start asked for meanwhile waits until it is gone. */
  const stop = (id: string, serial: string) => {
    const known = stopping.get(id);
    if (known !== undefined) return known;
    const stopped = shutDown(id, serial).finally(() => stopping.delete(id));
    stopping.set(id, stopped);
    return stopped;
  };

  /** Opens an app by its package, or a link. */
  const openApp = async (serial: string, app: string) => {
    const shell = (...args: Array<string>) => adb.run(["-s", serial, "shell", ...args]);
    if (LINK.test(app)) {
      const quoted = `'${app.replaceAll("'", `'\\''`)}'`;
      const said = await shell(
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        quoted,
      );
      if (/^Error/m.test(said)) throw new Error(`No app on the device opens ${app}.`);
      return;
    }
    if (!APP.test(app)) {
      throw new Error(
        `${app} is neither an app's package, such as com.android.settings, nor a link.`,
      );
    }
    const said = await shell(
      "monkey",
      "-p",
      app,
      "-c",
      "android.intent.category.LAUNCHER",
      "1",
    ).catch(() => "No activities found");
    if (said.includes("No activities found")) throw new Error(`${app} isn't installed there.`);
  };

  const press = async (serial: string, code: number) =>
    void (await adb.run(["-s", serial, "shell", "input", "keyevent", `${code}`]));

  const act = (serial: string, action: Action) => {
    switch (action.do) {
      case "open":
        return openApp(serial, action.app);
      case "back":
        return press(serial, 4);
      case "home":
        return press(serial, 3);
      default:
        return tool.act(serial, action);
    }
  };

  const screenshot = (serial: string) => adb.read(["-s", serial, "exec-out", "screencap", "-p"]);

  /** How each device lay when Rotate turned its Auto-rotate off, to give both back. */
  const held = new Map<string, number>();
  const rotate = async (serial: string) => {
    const shell = (script: string) => adb.run(["-s", serial, "shell", script]);
    const said = await shell(
      "settings get system accelerometer_rotation; dumpsys display | grep DisplayViewport; true",
    );
    const isAuto = said.startsWith("1");
    const lies = Number(LIES.exec(said)?.[1] ?? 0);
    const before = isAuto ? undefined : held.get(serial);
    const next = before ?? (lies % 2 === 0 ? 1 : 0);
    if (isAuto) held.set(serial, lies);
    // One that lies flat stays as it is under Auto-rotate, so it is turned first. Android then
    // locks a locked screen that came upright once more, which would undo Auto-rotate at once.
    await shell(
      before === undefined
        ? `settings put system user_rotation ${next} && settings put system accelerometer_rotation 0`
        : `settings put system user_rotation ${next} && sleep 1 && settings put system accelerometer_rotation 1`,
    );
    if (!isAuto) held.delete(serial);
  };

  const screen = async (serial: string, signal: AbortSignal): Promise<Session> => {
    const session = await Scrcpy.start(adb, serial, await scrcpyServer(), signal);
    let turning = Promise.resolve();
    return {
      ...session,
      input: (event, size) => {
        if (event.type === "key" && event.key === "rotate") {
          turning = turning.then(() => rotate(serial)).catch(() => {});
        } else session.input(event, size);
      },
    };
  };

  /** Calls `changed` whenever a device comes, goes or changes state, until `signal`. */
  const follow = async (changed: () => void, signal: AbortSignal) => {
    while (!signal.aborted) {
      const child = adb.spawn(["track-devices"]);
      const end = () => child.kill();
      signal.addEventListener("abort", end);
      child.stdout?.on("data", changed);
      child.stderr?.resume();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("error", () => resolve());
      });
      signal.removeEventListener("abort", end);
      await NodeTimers.setTimeout(2_000, undefined, { signal }).catch(() => {});
    }
  };

  return {
    buttons: ["lock", "rotate"],
    tools,
    list,
    start,
    stop,
    screen,
    snapshot: tool.snapshot,
    act,
    screenshot,
    release: tool.release,
    follow,
    close: async () => {
      closing.abort();
      await Promise.all([tool.close(), close()]);
    },
  };
};
