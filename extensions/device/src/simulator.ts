import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import type { Session } from "./host.ts";
import type { Event, Request } from "./simulator-process.ts";

const PROCESS = NodePath.join(import.meta.dirname, "simulator-process.ts");
const ANSWER_MOST = 30_000;
const END_MOST = 3_000;

type Wanted = Extract<Request, { readonly do: "ask" }>["for"];

/** One simulator's screen, held by a process of its own: Apple's frameworks can end theirs. */
export interface Simulator {
  readonly ask: (wanted: Wanted) => Promise<unknown>;
  readonly session: Session;
  /** Lifts a finger left down and ends the process. */
  readonly close: () => Promise<void>;
  readonly gone: Promise<void>;
}

export interface Options {
  readonly udid: string;
  /** A Node that may load serve-sim's module, and the module. */
  readonly node: string;
  readonly module: string;
  readonly xcode: string;
  readonly env: NodeJS.ProcessEnv;
  /** Whether the simulator lies on its side now. */
  readonly isTurned: () => boolean;
}

export const launch = ({ udid, node, module, xcode, env, isTurned }: Options): Simulator => {
  const child = NodeChildProcess.fork(PROCESS, [udid, module], {
    execPath: node,
    execArgv: [],
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      TMPDIR: env.TMPDIR,
      LANG: "en_US.UTF-8",
      DEVELOPER_DIR: xcode,
      // Else it types through whichever simulator window the person has in front.
      SERVE_SIM_DISABLE_DEVICE_HUB_KEYBOARD: "1",
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
  });
  let words = "";
  child.stderr?.on("data", (chunk: Buffer) => (words = (words + chunk.toString()).slice(-2_000)));
  const gone = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", (error) => {
      words = error.message;
      resolve();
    });
  });
  const why = () =>
    `The simulator's helper stopped. ${words.trim().split("\n").at(-1) ?? ""}`.trim();
  const send = (request: Request) => {
    if (child.connected) child.send(request, () => {});
  };

  let asked = 0;
  let isOver = false;
  const waiting = new Map<number, (error: string | undefined, result?: unknown) => void>();
  child.on("message", (event: Event) => {
    if ("id" in event) waiting.get(event.id)?.(event.error, event.result);
  });
  void gone.then(() => {
    isOver = true;
    for (const answer of waiting.values()) answer(why());
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      if (child.connected) child.disconnect();
      const timer = setTimeout(() => child.kill("SIGKILL"), END_MOST);
      await gone;
      clearTimeout(timer);
    })());

  return {
    gone,
    close,
    ask: (wanted) =>
      new Promise((resolve, reject) => {
        if (isOver) return reject(new Error(why()));
        const id = ++asked;
        const timer = setTimeout(
          () => waiting.get(id)?.("The simulator didn't answer in time."),
          ANSWER_MOST,
        );
        waiting.set(id, (error, result) => {
          clearTimeout(timer);
          waiting.delete(id);
          if (error === undefined) resolve(result);
          else reject(new Error(error));
        });
        send({ do: "ask", id, for: wanted });
      }),
    session: {
      input: (event, size) => send({ do: "input", event, size, turned: isTurned() }),
      refresh: () => send({ do: "watch" }),
      run: async (on) => {
        const ended = new Promise<never>((_, reject) =>
          child.on("message", (event: Event) => {
            if ("picture" in event) on.picture(event.key, Buffer.from(event.picture));
            else if ("size" in event) on.size(event.size);
            else if ("ended" in event) reject(new Error(event.ended));
          }),
        );
        send({ do: "watch" });
        try {
          await Promise.race([gone, ended]);
          if (closing === undefined) throw new Error(why());
        } finally {
          await close();
        }
      },
    },
  };
};
