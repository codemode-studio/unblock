import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";

import { type Action, type Found, type Host, ServeSim } from "@unblock/extension-device/source";

import * as Hub from "./hub.ts";

const START_MOST = 5 * 60_000;
const BEGIN_MOST = 20_000;
const STOP_MOST = 60_000;
const ANSWER_MOST = 60_000;
const OUTPUT_MOST = 32 * 1024 * 1024;
const LOOK_EVERY = 2_000;
/** Sharp in a wide panel on a high-density display, at the rate the phone draws. */
const PICTURE = "w=1080&q=high&fps=60";
/** What a USB keyboard calls its dash. */
const DASH = "45";
const LINK = /^[a-z][a-z0-9+.-]*:\S+$/i;
const APP = /^[A-Za-z0-9][\w-]*(\.[\w-]+)+$/;

interface Phone {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly platform: string;
  readonly installed: boolean;
  readonly state: string;
  /** Whether its home screen was reached. */
  readonly home: boolean;
  readonly paused: boolean;
}

interface Screen {
  readonly front: ReadonlyArray<string>;
  readonly elements: ReadonlyArray<{
    readonly ref: string;
    readonly role: string;
    readonly layer: string;
    /** Behind something else, where a touch doesn't reach it. */
    readonly covered?: boolean;
    readonly label?: string;
    readonly value?: string;
  }>;
}

const programIn = (env: NodeJS.ProcessEnv) =>
  (env.UNBLOCK_X86SIM
    ? [env.UNBLOCK_X86SIM]
    : [
        ...(env.PATH ?? "").split(NodePath.delimiter).filter(Boolean),
        NodePath.join(env.HOME ?? NodeOS.homedir(), ".local/bin"),
      ].map((folder) => NodePath.join(folder, "x86sim"))
  ).find((file) => NodeFS.existsSync(file));

const isOff = ({ state, paused }: Phone) => state === "off" || state === "stopping" || paused;

const firstLine = (said: string) => said.trim().split("\n")[0]!;
/** Why it won't start a phone, without that phone's folder and the commands it suggests. */
const refusal = (said: string) =>
  firstLine(said)
    .replace(/^not starting .*?: /, "x86sim can't start it now: ")
    .replace(/ \(.*$/, "");

/** Runs `turn` for a phone, or waits with whoever already does. */
const once = (turning: Map<string, Promise<void>>, id: string, turn: () => Promise<void>) => {
  const known = turning.get(id);
  if (known !== undefined) return known;
  const started = turn().finally(() => turning.delete(id));
  turning.set(id, started);
  return started;
};

/** The iPhones and iPads of x86sim on this computer. */
export const make = (env: NodeJS.ProcessEnv = process.env, lookEvery = LOOK_EVERY): Host => {
  const program = () => {
    const found = programIn(env);
    if (found === undefined) throw new Error("x86sim isn't installed here any more.");
    return found;
  };
  const hub = Hub.make(program, env);
  const closing = new AbortController();
  const starting = new Map<string, Promise<void>>();
  const stopping = new Map<string, Promise<void>>();

  const ask = async (path: string, change?: object): Promise<unknown> => {
    const { address, leave } = await hub.enter();
    try {
      const answer = await fetch(`http://${address}${path}`, {
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(ANSWER_MOST)]),
        ...(change === undefined
          ? {}
          : {
              method: "POST",
              headers: { ...Hub.HEADERS, "content-type": "application/json" },
              body: JSON.stringify(change),
            }),
      });
      if (!answer.ok) throw new Error(`x86sim's server answered ${answer.status}.`);
      return await answer.json();
    } finally {
      leave();
    }
  };
  const change = async (path: string, id: string) => {
    const { ok, error } = (await ask(path, { platform: "ios", id })) as {
      ok: boolean;
      error?: string;
    };
    if (!ok) throw new Error(refusal(error ?? "x86sim refused."));
  };

  const run = (args: ReadonlyArray<string>) =>
    new Promise<string>((resolve, reject) => {
      NodeChildProcess.execFile(
        program(),
        [...args],
        { env, timeout: ANSWER_MOST, maxBuffer: OUTPUT_MOST, signal: closing.signal },
        (error, stdout, stderr) =>
          error === null
            ? resolve(stdout)
            : reject(
                new Error(firstLine(stderr).replace(/^x86sim: /, "") || "x86sim didn't answer."),
              ),
      );
    });
  const on = (id: string, ...args: ReadonlyArray<string>) => run(["--phone", id, ...args]);

  const quietly = (id: string, ...args: ReadonlyArray<string>) =>
    on(id, ...args, "--after", "none");
  /** Text that starts with a dash would be read as an option, so those are pressed. */
  const type = async (id: string, text: string) => {
    const rest = text.replace(/^-+/, "");
    for (let dashes = text.length - rest.length; dashes > 0; dashes--) await on(id, "key", DASH);
    if (rest !== "") await quietly(id, "type", rest);
  };

  const phones = async () => {
    const { phones: all } = (await ask("/api/phones")) as { phones: ReadonlyArray<Phone> };
    return all.filter(({ platform, installed }) => platform === "ios" && installed);
  };
  const phone = async (id: string) => (await phones()).find((each) => each.id === id);

  const list = async (): Promise<ReadonlyArray<Found>> => {
    if (programIn(env) === undefined) return [];
    const all = await phones();
    return all.map((each) => {
      const twin = all.some(({ id, model }) => model === each.model && id !== each.id);
      const off = isOff(each) && !starting.has(each.id);
      return {
        id: each.id,
        name: twin ? `${each.model} (${each.name})` : each.model,
        platform: "ios",
        kind: "simulator",
        serial: off ? undefined : each.id,
        state: off ? "off" : each.home && !starting.has(each.id) ? "on" : "starting",
      };
    });
  };

  const start = (id: string) =>
    once(starting, id, async () => {
      await stopping.get(id)?.catch(() => {});
      const before = await phone(id);
      if (before?.paused) await run(["resume", id]);
      else if (before === undefined || isOff(before)) await change("/api/devices/boot", id);
      const asked = Date.now();
      let seen = false;
      while (Date.now() < asked + START_MOST) {
        const now = await phone(id);
        if (now?.home === true && !isOff(now)) return;
        if (now !== undefined && !isOff(now)) seen = true;
        // For a moment after it is asked to start, it still counts as off.
        else if (seen || Date.now() > asked + BEGIN_MOST) {
          throw new Error("It stopped while it was starting.");
        }
        await NodeTimers.setTimeout(lookEvery, undefined, { signal: closing.signal });
      }
      throw new Error("It didn't reach its home screen in time.");
    });

  const stop = (id: string) =>
    once(stopping, id, async () => {
      await change("/api/devices/shutdown", id);
      for (const until = Date.now() + STOP_MOST; Date.now() < until;) {
        if ((await phone(id))?.state === "off") return;
        await NodeTimers.setTimeout(lookEvery, undefined, { signal: closing.signal });
      }
      throw new Error("It didn't turn off in time.");
    });

  const screen: Host["screen"] = async (id, signal) => {
    const { address, leave } = await hub.enter();
    const base = `${address}/vendor/serve-sim/helper`;
    const device = encodeURIComponent(id);
    try {
      const session = await ServeSim.open(
        {
          stream: `http://${base}/${device}/stream.avcc?${PICTURE}`,
          input: `ws://${base}/ws?device=${device}`,
          write: (text) => type(id, text),
        },
        AbortSignal.any([signal, closing.signal]),
      );
      return { ...session, run: (tell) => session.run(tell).finally(leave) };
    } catch (error) {
      leave();
      throw error;
    }
  };

  const act = (id: string, action: Action) => {
    switch (action.do) {
      case "open":
        if (LINK.test(action.app)) {
          return on(id, "openurl", action.app).catch(() => {
            throw new Error(`No app there opens ${action.app}.`);
          });
        }
        if (!APP.test(action.app)) {
          throw new Error(
            `${action.app} is neither an app's bundle id, such as com.apple.Preferences, nor a link.`,
          );
        }
        return on(id, "launch", action.app).catch(() => {
          throw new Error(`${action.app} isn't installed there.`);
        });
      case "tap":
        return quietly(id, "tap", `@${action.ref}`);
      case "fill":
        return quietly(id, "fill", `@${action.ref}=${action.text}`);
      case "type":
        return type(id, action.text);
      case "scroll":
        return quietly(id, "scroll", action.direction);
      case "home":
        return on(id, "home");
      case "back":
        throw new Error("iOS has no back button. Tap the one on the screen.");
    }
  };

  return {
    needs: () => (programIn(env) === undefined ? "x86sim" : undefined),
    list,
    start,
    stop,
    screen,
    snapshot: async (id) => {
      const { front, elements } = JSON.parse(await on(id, "snapshot", "--json")) as Screen;
      const [app] = front;
      return {
        ...(app === undefined ? {} : { app }),
        elements: elements
          .filter(({ layer, covered }) => layer !== "status" && covered !== true)
          .map(({ ref, role, label, value }) => ({
            ref,
            role,
            ...(label ? { label } : {}),
            ...(value ? { value } : {}),
          })),
      };
    },
    act: async (id, action) => void (await act(id, action)),
    screenshot: async (id) => {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-x86sim-"));
      try {
        const file = NodePath.join(folder, "screen.png");
        await on(id, "screenshot", file);
        return NodeFS.readFileSync(file);
      } finally {
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }
    },
    release: async () => {},
    follow: async (changed, signal) => {
      let before = "";
      while (!signal.aborted) {
        const now = JSON.stringify(await list().catch(() => []));
        if (now !== before) changed();
        before = now;
        await NodeTimers.setTimeout(lookEvery, undefined, { signal }).catch(() => {});
      }
    },
    close: async () => {
      closing.abort();
      await hub.close();
    },
  };
};
