import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { selectedSpace } from "../apps/cli/src/home-pure.ts";

const REPO = path.join(import.meta.dirname, "..");
const MAIN = path.join(REPO, "apps/cli/src/main.ts");
const DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const STABLE = path.resolve(process.env.UNBLOCK_STABLE_DIR || path.join(DATA, "unblock", "stable"));
const STABLE_MAIN = path.join(STABLE, "apps/cli/src/main.ts");
const REAL_HOME = path.resolve(process.env.UNBLOCK_HOME || path.join(os.homedir(), ".un"));
const THREAD_VARIABLES = [
  "UNBLOCK_THREAD_CREDENTIAL",
  "UNBLOCK_THREAD_SOCKET",
  "UNBLOCK_THREAD_HOME",
  "UNBLOCK_MACHINE",
];

const USAGE = `Usage: vp run dev [--kernel] [--space <id>] [--no-window] [-- <desktop arguments>]
  (no option)   open this checkout's desktop on the kernel that runs on the home, starting the stable checkout's kernel when none runs
  --kernel      run this checkout's kernel on the home instead; it refuses while another kernel runs there
  --space <id>  the space to open; $UNBLOCK_SPACE, or default, when left out
  --no-window   prepare the kernel and print where it is, without building or opening the desktop
The desktop is a debug build that reads every view from this checkout and reloads it when its file changes. Rust changes need a new run.
The home is $UNBLOCK_HOME, or ~/.un: your real Unblock.
The stable checkout is at $UNBLOCK_STABLE_DIR, or unblock/stable under $XDG_DATA_HOME (~/.local/share).`;

class DevError extends Error {}

const un = (main: string, home: string, ...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: home },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

interface Kernel {
  readonly running: boolean;
  readonly socket: string;
  readonly pid?: number;
}

const kernelOn = (home: string, space: string): Kernel => {
  const ran = un(MAIN, home, "status", "--json", "--space", space);
  if (ran.status !== 0 && ran.status !== 3) throw new DevError(ran.stderr.trim());
  return JSON.parse(ran.stdout) as Kernel;
};

const start = (main: string, home: string, space: string) => {
  const ran = spawnSync(process.execPath, [main, "serve", "--detach", "--space", space], {
    cwd: os.homedir(),
    env: {
      ...process.env,
      UNBLOCK_HOME: home,
      ...(main === STABLE_MAIN ? { UNBLOCK_STABLE_CHECKOUT: STABLE } : {}),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (ran.status !== 0) throw new DevError(ran.stderr.trim());
  return JSON.parse(ran.stdout) as { pid: number; socket: string };
};

const withOwnKernel = (space: string) => {
  const kernel = kernelOn(REAL_HOME, space);
  if (kernel.running) {
    throw new DevError(
      `A kernel (pid ${kernel.pid}) already runs on ${REAL_HOME}. Stop it with \`un stop --space ${space}\`, then run this again.`,
    );
  }
  console.error(
    `This checkout's kernel migrates the storage of ${REAL_HOME} one way. Back up the space first with \`un backup --space ${space} <directory>\`.`,
  );
  return { home: REAL_HOME, ...start(MAIN, REAL_HOME, space), started: true };
};

const asClient = (space: string) => {
  const kernel = kernelOn(REAL_HOME, space);
  if (kernel.running) {
    return { home: REAL_HOME, socket: kernel.socket, pid: kernel.pid ?? null, started: false };
  }
  if (!fs.existsSync(STABLE_MAIN)) {
    throw new DevError(
      `No kernel runs on ${REAL_HOME} and there is no stable checkout at ${STABLE}. Run \`vp run stable pin && vp run stable start\`.`,
    );
  }
  return { home: REAL_HOME, ...start(STABLE_MAIN, REAL_HOME, space), started: true };
};

const openDesktop = (args: ReadonlyArray<string>) => {
  const child = spawn("cargo", ["run", "--locked", "--bin", "unblock", "--", ...args], {
    cwd: path.join(REPO, "apps/app"),
    env: { ...process.env, UNBLOCK_DEV_VIEWS: REPO },
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
};

const main = () => {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      kernel: { type: "boolean", default: false },
      "no-window": { type: "boolean", default: false },
      space: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);
  if (positionals.includes("--fixture")) return openDesktop(positionals);
  if (THREAD_VARIABLES.some((key) => process.env[key])) {
    throw new DevError("Run `vp run dev` outside a thread or remote shell.");
  }
  const space = selectedSpace(values.space);
  const kernel = values.kernel ? withOwnKernel(space) : asClient(space);
  const session = path.join(kernel.home, "spaces", space, "desktop-dev.json");
  console.log(JSON.stringify({ space, ...kernel, session }, null, 2));
  if (values["no-window"]) return;
  openDesktop(["--kernel-socket", kernel.socket, "--session", session, ...positionals]);
};

try {
  main();
} catch (error) {
  if (!(error instanceof DevError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
