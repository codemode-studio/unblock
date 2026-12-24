import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

const REPO = path.join(import.meta.dirname, "..");
const MAIN = path.join(REPO, "apps/cli/src/main.ts");
const DEV = path.join(REPO, "scripts/dev.ts");
const FIXTURES = path.join(REPO, "apps/cli/test/fixtures");
const SCRATCH = path.join(REPO, ".scratch", "tmp");

interface Homes {
  readonly folder: string;
  readonly real: string;
  readonly env: NodeJS.ProcessEnv;
}

const made: Array<Homes> = [];

/** An empty home standing in for the real one, with only fake agent programs on PATH. */
const newHomes = (): Homes => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const folder = fs.mkdtempSync(path.join(SCRATCH, "dev-"));
  const real = path.join(folder, "real");
  const fakes = ["fake-claude", "fake-codex", "fake-tailscale", "fake-acp", "fake-gh"];
  fs.mkdirSync(real, { mode: 0o700 });
  fs.writeFileSync(
    path.join(real, "settings.json"),
    JSON.stringify({
      "threads.cloneFolder": path.join(folder, "clones"),
      "github.apiUrl": "http://127.0.0.1:9",
    }),
  );
  const { UNBLOCK_SPACE: _space, ...inherited } = process.env;
  const homes = {
    folder,
    real,
    env: {
      ...inherited,
      PATH: [...fakes.map((fake) => path.join(FIXTURES, fake)), process.env.PATH].join(
        path.delimiter,
      ),
      FAKE_CLAUDE_STATE: path.join(folder, "fake-claude"),
      CLAUDE_CONFIG_DIR: path.join(folder, "claude"),
      FAKE_CODEX_STATE: path.join(folder, "fake-codex"),
      CODEX_HOME: path.join(folder, "codex"),
      FAKE_ACP_STATE: path.join(folder, "fake-acp"),
      UNBLOCK_HOME: real,
      XDG_DATA_HOME: path.join(folder, "data"),
      UNBLOCK_STABLE_DIR: path.join(folder, "no-stable-checkout"),
      UNBLOCK_TEST_KERNEL: "1",
      UNBLOCK_MACHINE: "",
    },
  };
  made.push(homes);
  return homes;
};

const un = (homes: Homes, home: string, ...args: ReadonlyArray<string>) =>
  spawnSync(process.execPath, [MAIN, ...args], {
    env: { ...homes.env, UNBLOCK_HOME: home },
    encoding: "utf8",
  });

const dev = (homes: Homes, ...args: ReadonlyArray<string>) =>
  spawnSync(process.execPath, [DEV, ...args, "--no-window"], { env: homes.env, encoding: "utf8" });

const kernel = (homes: Homes, home: string) =>
  JSON.parse(un(homes, home, "status", "--json").stdout) as { running: boolean; pid?: number };

afterEach(() => {
  for (const homes of made.splice(0)) {
    if (kernel(homes, homes.real).running) expect(un(homes, homes.real, "stop").status).toBe(0);
    fs.rmSync(homes.folder, { recursive: true, force: true });
  }
});

it("starts no kernel of this checkout on the home when none runs there and no stable checkout exists", () => {
  const homes = newHomes();

  const ran = dev(homes);

  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain("vp run stable pin && vp run stable start");
  expect(kernel(homes, homes.real).running).toBe(false);
});

it("starts the stable checkout's kernel on the home when none runs, and connects to it afterwards", () => {
  const homes = newHomes();
  const stableMain = path.join(homes.env.UNBLOCK_STABLE_DIR!, "apps/cli/src/main.ts");
  const ranStable = path.join(homes.folder, "stable-cli-ran");
  fs.mkdirSync(path.dirname(stableMain), { recursive: true });
  fs.writeFileSync(
    stableMain,
    `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(ranStable)}, "");\nawait import(${JSON.stringify(MAIN)});\n`,
  );

  const started = dev(homes);

  expect(JSON.parse(started.stdout)).toMatchObject({ home: homes.real, started: true });
  expect(fs.existsSync(ranStable)).toBe(true);
  const running = kernel(homes, homes.real);
  expect(running.running).toBe(true);
  expect(JSON.parse(dev(homes).stdout)).toMatchObject({ pid: running.pid, started: false });
});

it("runs this checkout's kernel on the home with --kernel, and refuses while another kernel runs there", () => {
  const homes = newHomes();
  expect(un(homes, homes.real, "serve", "--detach").status).toBe(0);
  const other = kernel(homes, homes.real);

  const fromWork = { ...homes, env: { ...homes.env, UNBLOCK_SPACE: "work" } };
  const refused = dev(fromWork, "--kernel", "--space", "default");
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("un stop --space default");
  expect(kernel(homes, homes.real).pid).toBe(other.pid);

  expect(un(homes, homes.real, "stop").status).toBe(0);
  const started = dev(fromWork, "--kernel", "--space", "default");
  expect(started.stderr).toContain("un backup --space default");
  expect(JSON.parse(started.stdout)).toMatchObject({
    home: homes.real,
    started: true,
    session: path.join(homes.real, "spaces", "default", "desktop-dev.json"),
  });
  expect(kernel(homes, homes.real).running).toBe(true);
});
