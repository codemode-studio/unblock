import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { once } from "node:events";
import * as NodeNet from "node:net";
import * as NodeTimers from "node:timers/promises";

import type { Input, Key, Session, Size } from "./host.ts";
import type { Program } from "./program.ts";

export const SCRCPY = {
  version: "4.0",
  sha256: "84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a",
} as const;

const START_MOST = 20_000;
const STOP_MOST = 3_000;
const NAME_BYTES = 64;
const TEXT_MOST = 300;
const PACKET_MOST = 16 * 1024 * 1024;
const SIZE_MOST = 1_600;
const FPS_MOST = 60;
const BIT_RATE = 8_000_000;

/** Stops a program and waits until it is gone. */
const ended = async (child: NodeChildProcess.ChildProcess | undefined) => {
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MOST);
  await gone.finally(() => clearTimeout(timer));
};

/** Reads exact byte counts from a socket. */
const reader = (socket: NodeNet.Socket) => {
  const chunks = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let held: Buffer = Buffer.alloc(0);
  return async (count: number): Promise<Buffer | undefined> => {
    if (held.length < count) {
      const parts = [held];
      let length = held.length;
      while (length < count) {
        const next = await chunks.next();
        if (next.done === true) return undefined;
        parts.push(next.value);
        length += next.value.length;
      }
      held = Buffer.concat(parts, length);
    }
    const taken = held.subarray(0, count);
    held = held.subarray(count);
    return taken;
  };
};

/**
 * Starts scrcpy's server on a device and opens its video and control sockets. Aborting `signal`
 * at any point takes back what was started.
 */
export const start = async (
  adb: Program,
  serial: string,
  jar: string,
  signal: AbortSignal,
): Promise<Session> => {
  const scid = NodeCrypto.randomInt(0x7fffffff).toString(16).padStart(8, "0");
  const remote = `/data/local/tmp/unblock-screen-${scid}.jar`;
  const sockets: Array<NodeNet.Socket> = [];
  let server: NodeChildProcess.ChildProcess | undefined;
  let forward: string | undefined;
  let closed: Promise<void> | undefined;
  const unforward = async () => {
    const port = forward;
    forward = undefined;
    if (port === undefined) return;
    await adb.run(["-s", serial, "forward", "--remove", `tcp:${port}`]).catch(() => {});
  };
  const close = () =>
    (closed ??= (async () => {
      signal.removeEventListener("abort", close);
      for (const socket of sockets) socket.destroy();
      await Promise.all([ended(server).catch(() => {}), unforward()]);
      // The server deletes its own file, unless it was stopped before it got to.
      await adb.run(["-s", serial, "shell", "rm", "-f", remote]).catch(() => {});
    })());
  signal.addEventListener("abort", close);

  try {
    await adb.run(["-s", serial, "push", jar, remote], { signal });
    forward = (
      await adb.run(["-s", serial, "forward", "tcp:0", `localabstract:scrcpy_${scid}`])
    ).trim();
    const port = Number(forward);
    if (signal.aborted) await unforward();
    signal.throwIfAborted();
    server = adb.spawn([
      "-s",
      serial,
      "shell",
      `CLASSPATH=${remote}`,
      "app_process",
      "/",
      "com.genymobile.scrcpy.Server",
      SCRCPY.version,
      `scid=${scid}`,
      "log_level=warn",
      "tunnel_forward=true",
      "audio=false",
      "clipboard_autosync=false",
      `max_size=${SIZE_MOST}`,
      `max_fps=${FPS_MOST}`,
      `video_bit_rate=${BIT_RATE}`,
    ]);
    let said = "";
    const hear = (chunk: Buffer) => (said = (said + chunk.toString()).slice(-2_000));
    server.stdout?.on("data", hear);
    server.stderr?.on("data", hear);
    let gone = false;
    server.once("exit", () => (gone = true));
    server.once("error", (error) => {
      gone = true;
      hear(Buffer.from(error.message));
    });

    const open = async () => {
      const socket = NodeNet.connect({ host: "127.0.0.1", port });
      sockets.push(socket);
      socket.on("error", () => {});
      socket.setNoDelay(true);
      await once(socket, "connect", { signal });
      if (closed !== undefined) socket.destroy();
      signal.throwIfAborted();
      return socket;
    };
    let take: ReturnType<typeof reader> | undefined;
    const until = Date.now() + START_MOST;
    for (let wait = 20; take === undefined; wait = Math.min(2 * wait, 250)) {
      signal.throwIfAborted();
      if (gone) throw new Error(`The screen didn't start. ${said.trim()}`.trim());
      if (Date.now() > until) throw new Error("The screen didn't start in time.");
      // The forward accepts before the server listens, and then ends without a byte.
      const socket = await open();
      const read = reader(socket);
      if ((await read(1).catch(() => undefined)) !== undefined) take = read;
      else {
        socket.destroy();
        await NodeTimers.setTimeout(wait, undefined, { signal });
      }
    }
    const read = take;
    const control = await open();
    control.resume();
    const head = await read(NAME_BYTES + 4);
    if (head?.toString("latin1", NAME_BYTES) !== "h264") {
      throw new Error("The device sends its screen in a format Unblock can't show.");
    }

    const send = (message: Buffer) => {
      if (control.writable) control.write(message);
    };
    return {
      refresh: () => send(keyFrame),
      input: (event, size) => {
        for (const message of messages(event, size)) send(message);
      },
      run: async (on) => {
        let config: Buffer = Buffer.alloc(0);
        try {
          while (true) {
            const header = await read(12);
            if (header === undefined) return;
            const flags = header.readUInt8(0);
            if ((flags & 0x80) !== 0) {
              on.size({ width: header.readUInt32BE(4), height: header.readUInt32BE(8) });
              continue;
            }
            const length = header.readUInt32BE(8);
            if (length > PACKET_MOST) throw new Error("The device sent a damaged picture.");
            const data = await read(length);
            if (data === undefined) return;
            if ((flags & 0x40) !== 0) config = Buffer.from(data);
            else if ((flags & 0x20) !== 0) on.picture(true, Buffer.concat([config, data]));
            else on.picture(false, Buffer.from(data));
          }
        } catch (error) {
          if (closed === undefined) throw error;
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};

const ACTIONS = { down: 0, up: 1, move: 2 } as const;

const touch = (phase: keyof typeof ACTIONS, x: number, y: number, size: Size, pointer = 0) => {
  const message = Buffer.alloc(32);
  message.writeUInt8(2, 0);
  message.writeUInt8(ACTIONS[phase], 1);
  message.writeBigUInt64BE(BigInt(pointer), 2);
  message.writeInt32BE(Math.round(x * (size.width - 1)), 10);
  message.writeInt32BE(Math.round(y * (size.height - 1)), 14);
  message.writeUInt16BE(size.width, 18);
  message.writeUInt16BE(size.height, 20);
  message.writeUInt16BE(phase === "up" ? 0 : 0xffff, 22);
  return message;
};

const key = (phase: "down" | "up", code: number, meta = 0) => {
  const message = Buffer.alloc(14);
  message.writeUInt8(0, 0);
  message.writeUInt8(ACTIONS[phase], 1);
  message.writeInt32BE(code, 2);
  message.writeInt32BE(0, 6);
  message.writeInt32BE(meta, 10);
  return message;
};

/** Text in parts of at most 300 bytes, which is all the server reads, split between characters. */
export const parts = (value: string) => {
  const all: Array<string> = [];
  let part = "";
  for (const character of value) {
    if (Buffer.byteLength(part + character) > TEXT_MOST) {
      all.push(part);
      part = "";
    }
    part += character;
  }
  return part === "" ? all : [...all, part];
};

export const text = (value: string) =>
  parts(value).map((part) => {
    const bytes = Buffer.from(part, "utf8");
    const message = Buffer.alloc(5 + bytes.length);
    message.writeUInt8(1, 0);
    message.writeUInt32BE(bytes.length, 1);
    bytes.copy(message, 5);
    return message;
  });

/** Asks for a whole picture. */
const keyFrame = Buffer.from([17]);

/** One wheel notch, in the 16-bit fixed point scrcpy reads. */
const notches = (value: number) =>
  Math.max(-0x8000, Math.min(0x7fff, Math.round((value * 40 * 0x8000) / 16)));

const scroll = (x: number, y: number, dx: number, dy: number, size: Size) => {
  const message = Buffer.alloc(21);
  message.writeUInt8(3, 0);
  message.writeInt32BE(Math.round(x * (size.width - 1)), 1);
  message.writeInt32BE(Math.round(y * (size.height - 1)), 5);
  message.writeUInt16BE(size.width, 9);
  message.writeUInt16BE(size.height, 11);
  message.writeInt16BE(notches(dx), 13);
  message.writeInt16BE(notches(dy), 15);
  return message;
};

/** Turns what is on the screen a quarter. */
const rotate = Buffer.from([11]);

/** What Android calls each key. */
export const KEYS: Record<Exclude<Key, "rotate">, number> = {
  enter: 66,
  backspace: 67,
  delete: 112,
  tab: 61,
  escape: 111,
  left: 21,
  right: 22,
  up: 19,
  down: 20,
  home: 3,
  back: 4,
  recents: 187,
  lock: 26,
};

const messages = (event: Input, size: Size): ReadonlyArray<Buffer> => {
  switch (event.type) {
    case "touch":
      return [touch(event.phase, event.x, event.y, size)];
    case "scroll":
      return [scroll(event.x, event.y, event.dx, event.dy, size)];
    case "text":
      return text(event.text);
    case "key":
      if (event.key === "rotate") return [rotate];
      return [key("down", KEYS[event.key]), key("up", KEYS[event.key])];
  }
};
