import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import { parameters, units } from "./h264.ts";
import type { Input, Pictures, Session, Size } from "./host.ts";
import { LEFT_SHIFT, strokesOf, USAGES } from "./keyboard.ts";

const OPEN_MOST = 15_000;
/** Each chunk says its length, the kind included, in this many bytes first. */
const LENGTH = 4;
/** No picture comes near it, so a length above is another protocol's. */
const CHUNK_MOST = 64 * 1024 * 1024;
const CHUNK = { header: 1, whole: 2, next: 3, end: 7 };
const SENT = { touch: 3, button: 4, key: 6, scroll: 11 };
const SCREEN = 130;
const PHASES = { down: "begin", move: "move", up: "end" } as const;
const EDGES = { none: 0, bottom: 3 };
/** A drag from this low on the screen is the swipe that goes home. */
const BOTTOM = 0.985;

/** Where a device takes its input. */
export interface InputEndpoint {
  readonly input: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly protocols?: ReadonlyArray<string>;
}

/** Where a simulator's screen is served as EvanBacon/serve-sim does. */
export interface Endpoint extends InputEndpoint {
  readonly stream: string | Pictures;
  /** Whether the device has a back button, as Android does. */
  readonly back?: boolean;
  /** Types what a US keyboard has no key for. */
  readonly write?: (text: string) => Promise<void>;
}

const message = (kind: number, payload: object) =>
  Buffer.concat([Buffer.from([kind]), Buffer.from(JSON.stringify(payload))]);

/** Node's takes headers too, which the types of a browser's leave out. */
const Socket = WebSocket as unknown as new (
  url: string,
  options: {
    readonly headers: Readonly<Record<string, string>>;
    readonly protocols: Array<string>;
  },
) => WebSocket;

export const connect = (
  { input, headers = {}, protocols = [] }: InputEndpoint,
  signal: AbortSignal,
) =>
  new Promise<WebSocket>((resolve, reject) => {
    const socket = new Socket(input, { headers, protocols: [...protocols] });
    socket.binaryType = "arraybuffer";
    const fail = () => {
      socket.close();
      reject(new Error("The device's screen can't be reached."));
    };
    const timer = setTimeout(fail, OPEN_MOST);
    signal.addEventListener("abort", fail, { once: true });
    socket.addEventListener("error", fail);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      resolve(socket);
    });
  });

/** Reads the pictures until `signal`. A still screen sends none, so this never times out. */
const pictures = (
  stream: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
  on: (kind: number, body: Buffer) => void,
) =>
  new Promise<void>((resolve, reject) => {
    const get = stream.startsWith("https:") ? NodeHttps.get : NodeHttp.get;
    const request = get(stream, { headers, signal, agent: false }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`The device's screen answered ${response.statusCode}.`));
      }
      if (response.headers["content-type"]?.includes("mjpeg")) {
        response.destroy();
        return reject(new Error("The machine that runs this device can't send it as H.264 video."));
      }
      let waiting: Array<Buffer> = [];
      let held = 0;
      let wanted = LENGTH;
      response.on("data", (bytes: Buffer) => {
        waiting.push(bytes);
        held += bytes.length;
        if (held < wanted) return;
        let all = Buffer.concat(waiting);
        while (all.length >= LENGTH) {
          const length = all.readUInt32BE(0);
          if (length === 0 || length > CHUNK_MOST) {
            request.destroy(new Error("The device's screen sent something else than pictures."));
            return;
          }
          if (all.length < LENGTH + length) break;
          on(all[LENGTH]!, all.subarray(LENGTH + 1, LENGTH + length));
          all = all.subarray(LENGTH + length);
        }
        waiting = [all];
        held = all.length;
        wanted = held < LENGTH ? LENGTH : LENGTH + all.readUInt32BE(0);
      });
      response.on("end", resolve);
      response.on("error", reject);
    });
    request.on("error", reject);
  });

export const open = async (endpoint: Endpoint, signal: AbortSignal): Promise<Session> => {
  const { stream, headers = {} } = endpoint;
  const socket = await connect(endpoint, signal);
  signal.addEventListener("abort", () => socket.close());
  let size: Size | undefined;
  let sized: ((size: Size) => void) | undefined;
  socket.addEventListener("message", ({ data }) => {
    if (!(data instanceof ArrayBuffer)) return;
    const bytes = Buffer.from(data);
    if (bytes[0] !== SCREEN) return;
    const { width, height } = JSON.parse(bytes.subarray(1).toString()) as Size;
    sized?.((size = { width, height }));
  });

  const send = (kind: number, payload: object) => socket.send(message(kind, payload));
  const key = (usage: number, shift = false) => {
    if (shift) send(SENT.key, { type: "down", usage: LEFT_SHIFT });
    send(SENT.key, { type: "down", usage });
    send(SENT.key, { type: "up", usage });
    if (shift) send(SENT.key, { type: "up", usage: LEFT_SHIFT });
  };
  let edge = EDGES.none;
  const enter = async (event: Input) => {
    switch (event.type) {
      case "touch": {
        const { phase, x, y } = event;
        if (phase === "down") edge = y > BOTTOM ? EDGES.bottom : EDGES.none;
        return send(SENT.touch, { type: PHASES[phase], x, y, edge });
      }
      case "scroll":
        return send(SENT.scroll, { dx: -event.dx, dy: -event.dy, x: event.x, y: event.y });
      case "text": {
        const strokes = strokesOf(event.text);
        if (strokes !== undefined) strokes.forEach(({ usage, shift }) => key(usage, shift));
        else await endpoint.write?.(event.text);
        return;
      }
      case "key":
        if (event.key === "home") send(SENT.button, { button: "home" });
        else if (event.key === "recents") send(SENT.button, { button: "app_switcher" });
        else if (event.key === "back") {
          if (endpoint.back === true) send(SENT.button, { button: "back" });
        } else if (event.key !== "lock" && event.key !== "rotate") key(USAGES[event.key]);
    }
  };

  /** One thing at a time, so what is typed and touched keeps its order. */
  let turn: Promise<void> = Promise.resolve();
  let again: AbortController | undefined;
  return {
    input: (event) => {
      turn = turn.then(() => enter(event)).catch(() => {});
    },
    // Whoever connects gets a whole picture first.
    refresh: () => (typeof stream === "string" ? again?.abort() : stream.refresh()),
    run: async ({ size: report, picture }) => {
      sized = report;
      if (size !== undefined) report(size);
      const over = new AbortController();
      socket.addEventListener("close", () => over.abort());
      const left = AbortSignal.any([signal, over.signal]);
      try {
        if (typeof stream !== "string") return await stream.run(left, picture);
        while (!left.aborted) {
          const picturing = (again = new AbortController());
          let header: Buffer = Buffer.alloc(0);
          const asking = AbortSignal.any([left, picturing.signal]);
          await pictures(stream, headers, asking, (kind, body) => {
            if (kind === CHUNK.header) header = parameters(body);
            else if (kind === CHUNK.whole) picture(true, Buffer.concat([header, units(body)]));
            else if (kind === CHUNK.next) picture(false, units(body));
            else if (kind === CHUNK.end) over.abort();
          }).catch((error: unknown) => {
            if (!picturing.signal.aborted && !left.aborted) throw error;
          });
          if (!picturing.signal.aborted) break;
        }
      } finally {
        socket.close();
      }
    },
  };
};
