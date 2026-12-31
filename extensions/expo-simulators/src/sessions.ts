/**
 * How a session is started, watched and stopped comes from T3 Code's EasDeviceHost.
 * Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeTimers from "node:timers/promises";

import { type agentTool, Pool, ServeEmu, ServeSim } from "@unblock/extension-device/source";

import type { Api, Session } from "./api.ts";
import type { Ledger } from "./ledger.ts";
import * as Webrtc from "./webrtc.ts";

const LOOK_EVERY = 5_000;
const CHECK_EVERY = 15_000;
const START_MOST = 15 * 60_000;
const ANSWER_MOST = 30_000;
/** How many times in a row Expo may fail to answer while a session starts. */
const MISSES = 4;

export interface Limits {
  readonly most: number;
  readonly minutes: number;
  readonly idle: number;
}

export interface Options {
  readonly api: Api;
  readonly ledger: Ledger;
  readonly limits: () => Limits;
  /** The project a session asked for in `thread` runs under. */
  readonly project: (thread: string | undefined) => Promise<string>;
  readonly tool: ReturnType<typeof agentTool>;
  readonly lookEvery?: number;
  readonly checkEvery?: number;
}

/** Another look could go no better. */
class Ended extends Error {}

/** Expo picks which phone it is. */
const MODELS: ReadonlyArray<Pool.Model> = [
  { id: "expo-simulators:ios", name: "iPhone", platform: "ios", kind: "simulator" },
  { id: "expo-simulators:android", name: "Android", platform: "android", kind: "emulator" },
];

const isOver = ({ status }: Session) => status === "STOPPED" || status === "ERRORED";

/** Simulators on Expo's servers. Each is a session, which bills the account until it stops. */
export const make = ({
  api,
  ledger,
  limits,
  project: projectOf,
  tool,
  lookEvery = LOOK_EVERY,
  checkEvery = CHECK_EVERY,
}: Options) => {
  const running = async (id: string, signal: AbortSignal) => {
    const until = Date.now() + START_MOST;
    for (let misses = 0; Date.now() < until;) {
      try {
        const session = await api.session(id);
        misses = 0;
        if (isOver(session)) throw new Ended("Expo ended the session before it was ready.");
        if (session.status === "IN_PROGRESS" && session.at !== undefined) return session.at;
      } catch (error) {
        if (error instanceof Ended || ++misses === MISSES) throw error;
      }
      await NodeTimers.setTimeout(lookEvery, undefined, { signal });
    }
    throw new Error("Expo didn't start the device within 15 minutes.");
  };

  const open = async (
    { platform }: Pool.Model,
    signal: AbortSignal,
    thread?: string,
  ): Promise<Pool.Held> => {
    const project = await projectOf(thread);
    signal.throwIfAborted();
    const { minutes, idle } = limits();
    const name = `Unblock ${NodeCrypto.randomBytes(6).toString("hex")}`;
    ledger.keep(name, project);
    let id: string | undefined;
    const end = async () => {
      if (id === undefined) return ledger.leave(name);
      try {
        await api.stop(id);
        ledger.forget(name);
      } catch (error) {
        ledger.leave(name);
        throw error;
      }
    };
    try {
      id = await api.create({ project, platform, name, minutes, idle });
      const { preview, agents } = await running(id, signal);
      const base = platform === "ios" ? preview.url : `${preview.url}/vendor/serve-emu`;
      const headers = { authorization: `Bearer ${preview.token}` };
      const device = await deviceAt(base, headers);
      return held({ id, name, platform, base, headers, device, preview, agents, end });
    } catch (error) {
      await end().catch(() => {});
      throw error;
    }
  };

  /** What the preview and agent-device both call the one device of a session. */
  const deviceAt = async (base: string, headers: Readonly<Record<string, string>>) => {
    for (let misses = 1; ; misses++) {
      try {
        const response = await fetch(`${base}/api`, {
          headers,
          signal: AbortSignal.timeout(ANSWER_MOST),
        });
        const about = (await response.json()) as {
          readonly device?: string;
          readonly serial?: string;
        };
        const device = about.device ?? about.serial;
        if (response.ok && device) return device;
        throw new Error("Expo's preview of this device didn't answer.");
      } catch (error) {
        if (misses === MISSES) throw error;
        await NodeTimers.setTimeout(lookEvery);
      }
    }
  };

  const held = (at: {
    readonly id: string;
    readonly name: string;
    readonly platform: "android" | "ios";
    readonly base: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly device: string;
    readonly preview: { readonly token: string };
    readonly agents: { readonly url: string; readonly token: string };
    readonly end: () => Promise<void>;
  }): Pool.Held => {
    const { id, platform, base, headers } = at;
    const query = `?device=${encodeURIComponent(at.device)}`;
    const ofDevice = `${base}/helper/${encodeURIComponent(at.device)}`;
    const socket = base.replace(/^http/, "ws");
    const pictures = Webrtc.make({
      about: `${base}/api${query}`,
      offer: platform === "ios" ? `${ofDevice}/webrtc/offer` : `${base}/webrtc/offer${query}`,
      close: platform === "ios" ? `${ofDevice}/webrtc/close` : `${base}/webrtc/close${query}`,
      headers,
    });
    const agents = tool.elsewhere(id, {
      ...at.agents,
      target: { platform, [platform === "ios" ? "udid" : "serial"]: at.device },
    });

    const taken = Promise.withResolvers<void>();
    const check = setInterval(() => {
      void api.session(id).then(
        (session) => {
          if (!isOver(session)) return;
          clearInterval(check);
          ledger.forget(at.name);
          void agents.forget().catch(() => {});
          taken.resolve();
        },
        () => {},
      );
    }, checkEvery).unref();

    return {
      serial: id,
      taken: taken.promise,
      end: async () => {
        clearInterval(check);
        await agents.forget().catch(() => {});
        await at.end();
      },
      screen: (signal) =>
        platform === "ios"
          ? ServeSim.open(
              {
                stream: pictures,
                input: `${socket}/helper/ws${query}`,
                headers,
                protocols: [`serve-sim.token.${at.preview.token}`],
              },
              signal,
            )
          : ServeEmu.open(
              {
                pictures,
                input: `${socket}/ws${query}&video=0`,
                headers,
                protocols: [`serve-emu.token.${at.preview.token}`],
              },
              signal,
            ),
      snapshot: agents.snapshot,
      act: agents.act,
      screenshot: async () => {
        const response = await fetch(`${base}/api/screenshot${query}`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(ANSWER_MOST),
        });
        if (!response.ok) throw new Error(`Expo's preview answered ${response.status}.`);
        return Buffer.from(await response.arrayBuffer());
      },
    };
  };

  return Pool.make({
    title: "Expo Simulators",
    models: async () => MODELS,
    most: () => limits().most,
    open,
  });
};
