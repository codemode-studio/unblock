import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Answer, Rect, Remote, Request } from "./agent-tool-process.ts";
import type { Action, Snapshot } from "./host.ts";

export type { Rect, Remote } from "./agent-tool-process.ts";

/** What the tool does on the screen here. Opening an app is ours: the tool closes the ones it opens. */
export type Reads = Exclude<Action, { readonly do: "open" | "back" | "home" }>;

const PROCESS = NodePath.join(import.meta.dirname, "agent-tool-process.ts");
const ANSWER_MOST = 60_000;
const END_MOST = 10_000;

const PASSED = /^(PATH|LANG|LC_\w+|TMPDIR|USER|LOGNAME|ANDROID_\w+|ADB_\w+)$/;

/**
 * What the tool's process is given: where to find Android, and none of the kernel's other
 * variables. It writes under the home folder whatever it is told, so that is one of its own too.
 */
const environmentIn = (folder: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ANDROID_USER_HOME: NodePath.join(env.HOME ?? NodeOS.homedir(), ".android"),
  ...Object.fromEntries(Object.entries(env).filter(([name]) => PASSED.test(name))),
  HOME: NodePath.join(folder, "home"),
  AGENT_DEVICE_HOME: NodePath.join(folder, "home"),
  AGENT_DEVICE_STATE_DIR: NodePath.join(folder, "state"),
  AGENT_DEVICE_CLAIMS_DIR: NodePath.join(folder, "claims"),
  AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "5000",
  AGENT_DEVICE_SESSION_IDLE_TIMEOUT_MS: "600000",
  AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
});

export interface AgentTool {
  readonly snapshot: (serial: string) => Promise<Snapshot>;
  readonly observe: (serial: string) => Promise<ReadonlyArray<Rect>>;
  readonly act: (serial: string, action: Reads) => Promise<void>;
  /** Forgets a device that stopped or was given up. */
  readonly release: (serial: string) => Promise<void>;
  /** Uses a device elsewhere, which the tool itself never ends. */
  readonly elsewhere: (
    serial: string,
    remote: Remote,
  ) => {
    readonly snapshot: () => Promise<Snapshot>;
    readonly act: (action: Action) => Promise<void>;
    readonly screenshot: () => Promise<Buffer>;
    readonly forget: () => Promise<void>;
  };
  readonly close: () => Promise<void>;
}

/**
 * Reads and touches a device's screen for agents, through agent-device in a process of its own.
 * The process starts on first use. When it ends, or this one does, so do its sessions, and the
 * daemon it started a few seconds later.
 */
export const make = (folder: string, entry: () => Promise<string>): AgentTool => {
  let running: Promise<NodeChildProcess.ChildProcess> | undefined;
  const waiting = new Map<number, (answer: Answer | Error) => void>();
  let serials = 0;

  const over = () => {
    running = undefined;
    for (const settle of waiting.values()) settle(new Error("The agent tools stopped."));
  };

  const start = async () => {
    const library = await entry();
    NodeFS.mkdirSync(NodePath.join(folder, "home"), { recursive: true, mode: 0o700 });
    const child = NodeChildProcess.fork(PROCESS, [library], {
      env: environmentIn(folder, process.env),
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.once("exit", over);
    child.once("error", over);
    child.on("message", (answer: Answer) => {
      waiting.get(answer.id)?.(answer);
    });
    return child;
  };

  const ask = async (request: Omit<Request, "id">) => {
    running ??= start();
    const child = await running.catch((error: unknown) => {
      running = undefined;
      throw error;
    });
    const id = ++serials;
    return new Promise<unknown>((resolve, reject) => {
      const settle = (answer: Answer | Error) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (answer instanceof Error) reject(answer);
        else if (answer.error === undefined) resolve(answer.result);
        else reject(new Error(answer.error));
      };
      const timer = setTimeout(
        () => settle(new Error("The device didn't answer within a minute.")),
        ANSWER_MOST,
      );
      waiting.set(id, settle);
      child.send({ id, ...request } satisfies Request, (error) => error && settle(error));
    });
  };

  const release = async (serial: string) => {
    if (running !== undefined) await ask({ serial, do: { do: "release" } });
  };
  return {
    snapshot: (serial) => ask({ serial, do: { do: "snapshot" } }) as Promise<Snapshot>,
    observe: (serial) => ask({ serial, do: { do: "observe" } }) as Promise<ReadonlyArray<Rect>>,
    act: async (serial, action) => void (await ask({ serial, do: action })),
    release,
    elsewhere: (serial, remote) => ({
      snapshot: () => ask({ serial, remote, do: { do: "snapshot" } }) as Promise<Snapshot>,
      act: async (action) => void (await ask({ serial, remote, do: action })),
      screenshot: async () => {
        NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
        const path = NodePath.join(folder, `${NodeCrypto.randomUUID()}.png`);
        try {
          await ask({ serial, remote, do: { do: "screenshot", path } });
          return NodeFS.readFileSync(path);
        } finally {
          NodeFS.rmSync(path, { force: true });
        }
      },
      forget: () => release(serial),
    }),
    close: async () => {
      const child = await running?.catch(() => undefined);
      if (child?.connected !== true) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), END_MOST);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.disconnect();
      });
    },
  };
};
