import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const START_MOST = 20_000;
const IDLE_MOST = 10 * 60_000;
const SETPRIV = "/usr/bin/setpriv";
const LISTENS = /listening on \S*:(\d+)/;

/** The hub takes a change only with this, which a web page on another site can't send. */
export const HEADERS = { "X-X86sim": "1" };

interface Running {
  readonly address: string;
  /** Ends it, unless it is one the person runs. */
  readonly stop: () => void;
}

const answers = async ({ address }: Running) =>
  (await fetch(`http://${address}/readyz`).catch(() => undefined))?.ok === true;

/**
 * x86sim's server, of which each person has one at a time: asked for a second, it says where the
 * first one listens and ends. So this uses the person's own when they run one, and leaves it alone.
 * The phones it starts don't end with it.
 */
export const make = (program: () => string, env: NodeJS.ProcessEnv) => {
  let running: Promise<Running> | undefined;
  let users = 0;
  let idle: NodeJS.Timeout | undefined;

  const start = () =>
    new Promise<Running>((resolve, reject) => {
      // One started here ends with this kernel, however that ends.
      const [command, args] = NodeFS.existsSync(SETPRIV)
        ? [SETPRIV, ["--pdeathsig", "TERM", program(), "serve"]]
        : [program(), ["serve"]];
      const child = NodeChildProcess.spawn(command, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let words = "";
      const fail = (why = words.trim().split("\n").at(-1) ?? "") => {
        clearTimeout(timer);
        child.kill();
        reject(new Error(`x86sim's server didn't start. ${why}`.trim()));
      };
      const timer = setTimeout(fail, START_MOST);
      const hear = (chunk: Buffer) => {
        words = (words + chunk.toString()).slice(-4_000);
        const [, port] = LISTENS.exec(words) ?? [];
        if (port === undefined) return;
        clearTimeout(timer);
        resolve({ address: `127.0.0.1:${port}`, stop: () => child.kill() });
      };
      child.stdout.on("data", hear);
      child.stderr.on("data", hear);
      child.once("error", ({ message }) => fail(message));
      child.once("close", () => fail());
    });

  const close = async () => {
    clearTimeout(idle);
    const last = running;
    running = undefined;
    (await last?.catch(() => undefined))?.stop();
  };

  const reach = async (): Promise<Running> => {
    const known = running;
    const reached = await known?.catch(() => undefined);
    if (reached !== undefined && (await answers(reached))) return reached;
    if (running === known) running = start();
    return (running ??= start());
  };

  /** Its address, kept running until `leave`. */
  const enter = async () => {
    users++;
    clearTimeout(idle);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      if (--users === 0) idle = setTimeout(() => void close(), IDLE_MOST).unref();
    };
    try {
      return { address: (await reach()).address, leave };
    } catch (error) {
      leave();
      throw error;
    }
  };

  return { enter, close };
};
