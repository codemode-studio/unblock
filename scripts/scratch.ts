import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import {
  COMPILE_CACHE_ENV,
  GIT_ENV,
  SCRATCH,
  TEST_HOME_ENV,
  gitEnvWith,
  writeGitConfig,
} from "./git-isolation.ts";

const REPO = path.join(import.meta.dirname, "..");
const ROOT = path.join(SCRATCH, "tmp");
const MAIN = path.join(REPO, "apps/cli/src/main.ts");
const FIXTURES = path.join(REPO, "apps/cli/test/fixtures");
const MARKER = "scratch.json";

const USAGE = `Usage: vp run scratch <command>
  up [name] [--scripted] [--repo] [--fake-agents] [--real-codex] [--remote <url>=<bare repository>]...
                                                    make .scratch/tmp/<name> with a home, start its kernel, print what to export
  down [name]                                       stop that kernel with un stop and remove the folder
  list                                              the scratch homes and whether a kernel runs on each
  git <name> -- <git arguments>                     run git in that scratch repository, isolated as tests are
The name is "default" when left out. Each --remote makes Git in that kernel and in scratch git fetch <url> from the bare repository.
A kernel clones into .scratch/tmp/<name>/clones. The fake tailscale, the fake gh, the fake codex and the fake ACP agents are always first on PATH, and GitHub's API is pointed at a closed local port; --fake-agents puts the fake claude there too, and --real-codex leaves the fake codex off.`;

class ScratchError extends Error {}

interface Scratch {
  readonly name: string;
  readonly folder: string;
  readonly home: string;
  readonly repo: string | null;
  readonly remotes: ReadonlyArray<Remote>;
  readonly env: Record<string, string>;
}

interface Remote {
  readonly url: string;
  readonly bare: string;
}

const remoteOf = (option: string): Remote => {
  const at = option.indexOf("=");
  if (at <= 0 || at === option.length - 1) {
    throw new ScratchError(
      `--remote is <url>=<path to a bare repository>, not ${JSON.stringify(option)}.`,
    );
  }
  return { url: option.slice(0, at), bare: path.resolve(option.slice(at + 1)) };
};

const gitEnvOf = (remotes: ReadonlyArray<Remote>) =>
  gitEnvWith(remotes.map(({ url, bare }) => [`url.${bare}.insteadOf`, url] as const));

const folderOf = (name: string) => {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new ScratchError(
      `A scratch name is lowercase letters, digits and dashes, not ${JSON.stringify(name)}.`,
    );
  }
  const folder = path.resolve(ROOT, name);
  if (path.dirname(folder) !== ROOT) {
    throw new ScratchError(`${folder} is not directly under ${ROOT}.`);
  }
  return folder;
};

const read = (name: string): Scratch => {
  const folder = folderOf(name);
  const marker = path.join(folder, MARKER);
  if (!fs.existsSync(marker)) {
    throw new ScratchError(`There is no scratch home called ${name} (no ${marker}).`);
  }
  return JSON.parse(fs.readFileSync(marker, "utf8")) as Scratch;
};

const THREAD_VARIABLES = ["UNBLOCK_THREAD_CREDENTIAL", "UNBLOCK_THREAD_SOCKET"];

const withoutThread = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !THREAD_VARIABLES.includes(key)));

const un = (env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, [MAIN, ...args], {
    cwd: REPO,
    env: { ...withoutThread(process.env), ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const git = (cwd: string, ...args: string[]) => {
  const ran = spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...TEST_HOME_ENV, ...GIT_ENV },
    encoding: "utf8",
  });
  if (ran.status !== 0)
    throw new ScratchError(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
};

/** Copies the scripted agent into the space, its manifest last so the kernel never reads half of it. */
const installScripted = (home: string) => {
  const from = path.join(FIXTURES, "scripted");
  const to = path.join(home, "spaces", "default", "extensions", "scripted");
  fs.cpSync(path.join(from, "src"), path.join(to, "src"), { recursive: true });
  fs.copyFileSync(path.join(from, "extension.json"), path.join(to, "extension.json"));
};

const makeRepo = (repo: string) => {
  writeGitConfig();
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "README.md"), "# Scratch\n\nA repository for trying Unblock.\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "Start");
};

interface Status {
  readonly running: boolean;
  readonly pid?: number;
  readonly extensions?: {
    readonly active: ReadonlyArray<string>;
    readonly failed: ReadonlyArray<{ readonly id: string; readonly error: string }>;
  };
}

const statusOf = (env: Record<string, string>): Status => {
  const ran = un(env, "status", "--json");
  if (ran.status !== 0 && ran.status !== 3) throw new ScratchError(ran.stderr.trim());
  return JSON.parse(ran.stdout) as Status;
};

const up = (
  name: string,
  options: {
    scripted: boolean;
    repo: boolean;
    fakeAgents: boolean;
    realCodex: boolean;
    remotes: ReadonlyArray<Remote>;
  },
) => {
  const folder = folderOf(name);
  if (fs.existsSync(folder)) {
    throw new ScratchError(
      `${folder} exists. Use it, or remove it first with \`vp run scratch down ${name}\`.`,
    );
  }
  const home = path.join(folder, "home");
  fs.mkdirSync(home, { recursive: true });
  if (options.scripted) installScripted(home);
  const tools = path.join(REPO, ".scratch/cache/tools");
  fs.mkdirSync(tools, { recursive: true });
  fs.mkdirSync(path.join(home, "cache"));
  fs.symlinkSync(tools, path.join(home, "cache/tools"));
  const clones = path.join(folder, "clones");
  fs.mkdirSync(clones);
  fs.writeFileSync(
    path.join(home, "settings.json"),
    `${JSON.stringify({ "threads.cloneFolder": clones, "github.apiUrl": "http://127.0.0.1:9" }, null, 2)}\n`,
  );
  const repo = options.repo ? path.join(folder, "repo") : null;
  if (repo !== null) makeRepo(repo);

  const fakes = [
    ...(options.fakeAgents ? [path.join(FIXTURES, "fake-claude")] : []),
    ...(options.realCodex ? [] : [path.join(FIXTURES, "fake-codex")]),
    path.join(FIXTURES, "fake-tailscale"),
    path.join(FIXTURES, "fake-acp"),
    path.join(FIXTURES, "fake-gh"),
  ];
  const agentEnv: Record<string, string> = {
    ...(options.fakeAgents
      ? {
          FAKE_CLAUDE_STATE: path.join(folder, "fake-claude"),
          CLAUDE_CONFIG_DIR: path.join(folder, "claude"),
        }
      : {}),
    ...(options.realCodex
      ? {}
      : {
          FAKE_CODEX_STATE: path.join(folder, "fake-codex"),
          CODEX_HOME: path.join(folder, "codex"),
        }),
    FAKE_ACP_STATE: path.join(folder, "fake-acp"),
  };
  const env = {
    UNBLOCK_HOME: home,
    UNBLOCK_TEST_KERNEL: "1",
    UNBLOCK_MODEL_LIST_URL: "",
    UNBLOCK_AGENT_UPDATE_CHECKS: "off",
    PATH: [...fakes, process.env.PATH ?? ""].join(path.delimiter),
    ...COMPILE_CACHE_ENV,
    ...agentEnv,
  };
  const scratch: Scratch = { name, folder, home, repo, remotes: options.remotes, env };
  fs.writeFileSync(path.join(folder, MARKER), `${JSON.stringify(scratch, null, 2)}\n`);

  const started = un({ ...env, ...gitEnvOf(options.remotes) }, "serve", "--detach");
  if (started.status !== 0) {
    throw new ScratchError(`${started.stderr.trim()} The folder is kept: ${folder}.`);
  }
  const kernel = JSON.parse(started.stdout) as { pid: number; socket: string; log: string };
  const wanted = ["threads", ...(options.scripted ? ["scripted"] : [])];
  const { extensions } = statusOf(env);
  const failed = (extensions?.failed ?? []).filter((each) => wanted.includes(each.id));
  const missing = wanted.filter((id) => !(extensions?.active ?? []).includes(id));
  if (failed.length > 0 || missing.length > 0) {
    throw new ScratchError(
      `The kernel runs, but ${[...failed.map((each) => `${each.id}: ${each.error}`), ...missing.filter((id) => !failed.some((each) => each.id === id)).map((id) => `${id} is not active`)].join("; ")}. Its log is ${kernel.log}.`,
    );
  }
  const exported = Object.entries(env).map(([key, value]) =>
    key === "PATH"
      ? `PATH=${fakes.map(shellQuote).join(path.delimiter)}${path.delimiter}"$PATH"`
      : `${key}=${shellQuote(value)}`,
  );
  console.log(
    JSON.stringify(
      {
        name,
        folder,
        home,
        repo,
        clones,
        pid: kernel.pid,
        socket: kernel.socket,
        log: kernel.log,
        env,
        export: `export ${exported.join(" ")}; unset ${THREAD_VARIABLES.join(" ")}`,
        stop: `UNBLOCK_HOME=${shellQuote(home)} vp run un stop`,
        down: `vp run scratch down ${name}`,
      },
      null,
      2,
    ),
  );
};

const down = (name: string) => {
  const scratch = read(name);
  const stopped = un(scratch.env, "stop");
  if (stopped.status !== 0) {
    throw new ScratchError(`${stopped.stderr.trim()} ${scratch.folder} is kept.`);
  }
  fs.rmSync(scratch.folder, { recursive: true, force: true });
  console.log(`${stopped.stdout.trim()} Removed ${scratch.folder}.`);
};

const list = () => {
  const names = fs.existsSync(ROOT)
    ? fs
        .readdirSync(ROOT)
        .filter((entry) => fs.existsSync(path.join(ROOT, entry, MARKER)))
        .toSorted()
    : [];
  const found = names.map((name) => {
    const scratch = read(name);
    const { running, pid } = statusOf(scratch.env);
    return { name, home: scratch.home, repo: scratch.repo, running, pid: pid ?? null };
  });
  console.log(JSON.stringify(found, null, 2));
};

const gitIn = (name: string, args: string[]) => {
  const scratch = read(name);
  if (scratch.repo === null) {
    throw new ScratchError(
      `${name} has no repository; make one with \`vp run scratch up <name> --repo\`.`,
    );
  }
  writeGitConfig();
  const ran = spawnSync("git", args, {
    cwd: scratch.repo,
    env: { ...process.env, ...TEST_HOME_ENV, ...gitEnvOf(scratch.remotes) },
    stdio: "inherit",
  });
  process.exitCode = ran.status ?? 1;
};

const main = () => {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "up": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          scripted: { type: "boolean", default: false },
          repo: { type: "boolean", default: false },
          "fake-agents": { type: "boolean", default: false },
          "real-codex": { type: "boolean", default: false },
          remote: { type: "string", multiple: true, default: [] },
        },
      });
      return up(positionals[0] ?? "default", {
        scripted: values.scripted,
        repo: values.repo,
        fakeAgents: values["fake-agents"],
        realCodex: values["real-codex"],
        remotes: values.remote.map(remoteOf),
      });
    }
    case "down":
      return down(rest[0] ?? "default");
    case "list":
      return list();
    case "git": {
      const [name, ...args] = rest;
      if (name === undefined) throw new ScratchError(USAGE);
      return gitIn(name, args[0] === "--" ? args.slice(1) : args);
    }
    default:
      throw new ScratchError(USAGE);
  }
};

try {
  main();
} catch (error) {
  if (!(error instanceof ScratchError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
