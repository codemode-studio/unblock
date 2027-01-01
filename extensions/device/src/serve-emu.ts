import type { Input, Pictures, Session, Size } from "./host.ts";
import { KEYS, parts } from "./scrcpy.ts";
import { connect, type InputEndpoint } from "./serve-sim.ts";

/** serve-emu takes positions as fractions of the screen, whatever its size. */
const WHOLE: Size = { width: 1, height: 1 };
/** How long after the last turn of the wheel the finger that stands for it is lifted. */
const WHEEL_REST = 120;

/** Where an Android device's screen is served as EvanBacon/serve-emu does. */
export interface Endpoint extends InputEndpoint {
  readonly pictures: Pictures;
}

const within = (value: number) => Math.min(1, Math.max(0, value));

export const open = async (
  { pictures, ...endpoint }: Endpoint,
  signal: AbortSignal,
): Promise<Session> => {
  const socket = await connect(endpoint, signal);
  signal.addEventListener("abort", () => socket.close());
  const send = (message: object) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const touch = (action: "down" | "move" | "up", x: number, y: number) =>
    send({ type: "touch", action, x, y });

  /** It has no wheel, so a finger drags the screen by as much. */
  let finger: { x: number; y: number } | undefined;
  let rest: NodeJS.Timeout | undefined;
  const lift = () => {
    clearTimeout(rest);
    if (finger !== undefined) touch("up", finger.x, finger.y);
    finger = undefined;
  };
  const wheel = ({ x, y, dx, dy }: Extract<Input, { readonly type: "scroll" }>) => {
    if (finger === undefined) {
      finger = { x, y };
      touch("down", x, y);
    }
    finger = { x: within(finger.x + dx), y: within(finger.y + dy) };
    touch("move", finger.x, finger.y);
    clearTimeout(rest);
    const isAtEdge = [finger.x, finger.y].some((at) => at === 0 || at === 1);
    if (isAtEdge) lift();
    else rest = setTimeout(lift, WHEEL_REST);
  };

  return {
    refresh: pictures.refresh,
    input: (event) => {
      if (event.type === "scroll") return wheel(event);
      lift();
      if (event.type === "touch") touch(event.phase, event.x, event.y);
      else if (event.type === "text") {
        for (const text of parts(event.text)) send({ type: "text", text });
      } else if (event.key === "home" || event.key === "back" || event.key === "recents") {
        send({ type: event.key });
      } else if (event.key !== "rotate") send({ type: "key", keycode: KEYS[event.key] });
    },
    run: async ({ size, picture }) => {
      const over = new AbortController();
      socket.addEventListener("close", () => over.abort());
      size(WHOLE);
      try {
        await pictures.run(AbortSignal.any([signal, over.signal]), picture);
      } finally {
        lift();
        socket.close();
      }
    },
  };
};
