import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

import { format, newest, releases, type Track, versionOf } from "./release-tags.ts";

const REPO = path.join(import.meta.dirname, "..");
const DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const DEFAULT_DIR = path.join(DATA, "unblock", "stable");
const DIR = path.resolve(process.env.UNBLOCK_STABLE_DIR || DEFAULT_DIR);
const HOME = path.resolve(process.env.UNBLOCK_HOME || path.join(os.homedir(), ".un"));
const MAIN = path.join(DIR, "apps/cli/src/main.ts");
const REPO_MAIN = path.join(REPO, "apps/cli/src/main.ts");
const BINARY = path.join(DIR, ".scratch/target/app/release/unblock");
const APP_PATH = path.join(os.homedir(), "Applications", "Unblock.app");
const APP =
  process.platform === "darwin" && DIR === DEFAULT_DIR
    ? {
        path: APP_PATH,
        next: `${APP_PATH}.next`,
        binary: path.join(APP_PATH, "Contents/MacOS/unblock"),
      }
    : undefined;
const APP_ID = "studio.codemode.unblock";
const WINDOW_SOCKET = path.join(
  process.env.XDG_RUNTIME_DIR || "/nonexistent",
  `rune-instance-${APP_ID}.sock`,
);
const WINDOW_CLOSES_WITHIN = 5_000;
const DESKTOP_ENTRY =
  process.platform === "linux" && DIR === DEFAULT_DIR
    ? path.join(DATA, "applications", `${APP_ID}.desktop`)
    : undefined;
const WINDOW_LOG = path.join(DIR, ".scratch/desktop.log");
const SLOTS = [`${DIR}.a`, `${DIR}.b`] as const;
const REPORT = `${DIR}.update.json`;
const CI_REPOSITORY = "codemode-studio/unblock";
const CI_FAILURES = new Set(["failure", "timed_out", "startup_failure"]);
const THREAD_VARIABLES = [
  "UNBLOCK_THREAD_CREDENTIAL",
  "UNBLOCK_THREAD_SOCKET",
  "UNBLOCK_THREAD_HOME",
  "UNBLOCK_MACHINE",
];

const USAGE = `Usage: vp run stable <command>
  pin [ref] [--force]    move the stable checkout to ref, install its packages and build its desktop app in release mode
  start [--no-window]    start the kernel from the stable checkout unless one runs on the home, then open its desktop window
  stop                   stop the kernel on the home with un stop
  status                 the pinned commit, how far it is behind origin/main, its CI state and whether the kernel runs
  path                   print where the stable checkout is
  check [--track stable|nightly]
                         fetch release tags from origin and print the newest release on the track, stable by default
  prepare [--track stable|nightly]
                         check out the newest release beside the stable checkout and build it there, printing each step
  switch [--window] [--space id]
                         stop the kernel, switch the stable checkout to the prepared release and start its kernel,
                         going back to the version before when the new kernel does not start
The ref is origin/main, fetched first, when left out. A commit whose CI failed needs --force.
The checkout is a detached git worktree of this repository at $UNBLOCK_STABLE_DIR, or unblock/stable under $XDG_DATA_HOME (~/.local/share).
Releases are prepared in $UNBLOCK_STABLE_DIR.a or .b, and the checkout becomes a link to the one in use.
On macOS, pin and switch of the default checkout also install ~/Applications/Unblock.app, which opens the window
from the Dock, Launchpad or Spotlight. On Linux they add Unblock to the app launcher. Either way unblock:// links open in it.
Other checkouts get no app.
The home is $UNBLOCK_HOME, or ~/.un: your real Unblock.`;

class StableError extends Error {}

const firstLine = (text: string | Buffer | null | undefined) =>
  text
    ?.toString()
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "";

const git = (cwd: string, ...args: string[]) => {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (ran.status !== 0) {
    throw new StableError(`git ${args.join(" ")} failed: ${firstLine(ran.stderr)}`);
  }
  return ran.stdout.trim();
};

const build = (cwd: string, command: string, args: string[], env: Record<string, string> = {}) => {
  const ran = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", 2, 2],
  });
  if (ran.status !== 0) {
    throw new StableError(
      `\`${command} ${args.join(" ")}\` failed in ${cwd}. Fix what it printed and try again.`,
    );
  }
};

const runCli = (main: string, ...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: HOME, UNBLOCK_STABLE_CHECKOUT: DIR },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const un = (...args: string[]) => runCli(MAIN, ...args);

interface Kernel {
  readonly running: boolean;
  readonly pid?: number;
}

const reasonOf = (ran: ReturnType<typeof spawnSync>) =>
  firstLine(ran.stderr) ||
  firstLine(ran.stdout) ||
  ran.error?.message ||
  (ran.signal ? `killed by ${ran.signal}` : `exited with code ${ran.status ?? 1}`);

const existsAt = (target: string) => fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;

const headOf = (checkout: string) => {
  const ran = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" });
  return ran.status === 0 ? ran.stdout.trim() : null;
};

const kernel = (main = MAIN): Kernel => {
  const ran = runCli(main, "status", "--json");
  if (ran.status !== 0 && ran.status !== 3) throw new StableError(reasonOf(ran));
  return JSON.parse(ran.stdout) as Kernel;
};

const checkedOut = (checkout = DIR) => fs.existsSync(path.join(checkout, ".git"));

const writeJson = (file: string, value: object) => {
  const written = `${file}.${process.pid}`;
  fs.writeFileSync(written, `${JSON.stringify(value)}\n`);
  fs.renameSync(written, file);
};

const buildInfo = (checkout = DIR) => {
  const marker = path.join(checkout, ".scratch/stable.json");
  if (!fs.existsSync(marker)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, "utf8")) as {
      commit?: unknown;
      preparedFrom?: unknown;
    };
    return typeof parsed?.commit === "string"
      ? { commit: parsed.commit, preparedFrom: parsed.preparedFrom }
      : null;
  } catch {
    return null;
  }
};

const preparedCommit = (slot: string, from: string) => {
  const built = buildInfo(slot);
  return built?.preparedFrom === from && checkedOut(slot) && headOf(slot) === built.commit
    ? built.commit
    : null;
};

const requireCheckout = () => {
  if (!checkedOut()) {
    throw new StableError(
      `There is no stable checkout at ${DIR}. Run \`vp run stable pin\` first.`,
    );
  }
};

const pinned = () => {
  requireCheckout();
  const commit = git(DIR, "rev-parse", "HEAD");
  if (buildInfo()?.commit !== commit) {
    throw new StableError(
      `The stable checkout at ${DIR} is at ${commit.slice(0, 8)}, which was never built there. Run \`vp run stable pin\` again.`,
    );
  }
  return commit;
};

const linked = () => fs.lstatSync(DIR, { throwIfNoEntry: false })?.isSymbolicLink() === true;

const inUse = () => (linked() ? path.resolve(path.dirname(DIR), fs.readlinkSync(DIR)) : DIR);

const spare = () => (linked() ? (SLOTS.find((slot) => slot !== inUse()) ?? SLOTS[1]) : SLOTS[1]);

const pointAt = (slot: string) => {
  const next = `${DIR}.link.${process.pid}`;
  fs.symlinkSync(path.basename(slot), next);
  try {
    fs.renameSync(next, DIR);
  } catch (error) {
    fs.rmSync(next, { force: true });
    throw error;
  }
};

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The `un` the desktop runs from beside its binary, so a kernel it starts knows it is the stable one. */
const launcher = () =>
  [
    "#!/bin/sh",
    `UNBLOCK_STABLE_CHECKOUT=${quoted(DIR)}`,
    "export UNBLOCK_STABLE_CHECKOUT",
    "if ! command -v node >/dev/null 2>&1; then",
    `  found=$("\${SHELL:-/bin/sh}" -lc 'printf %s "$PATH"') && PATH="$found:$PATH" && export PATH`,
    "fi",
    `exec node ${quoted(MAIN)} "$@"`,
    "",
  ].join("\n");

const buildCheckout = (checkout: string, step: (name: string) => void = () => {}) => {
  const target = path.join(checkout, ".scratch/target/app");
  fs.rmSync(path.join(checkout, ".scratch/stable.json"), { force: true });
  step("install");
  build(checkout, "vp", ["i", "--frozen-lockfile"]);
  step("build");
  build(
    path.join(checkout, "apps/app"),
    "cargo",
    ["build", "--locked", "--release", "--bin", "unblock"],
    {
      CARGO_TARGET_DIR: target,
    },
  );
  fs.writeFileSync(path.join(target, "release/un"), launcher(), { mode: 0o755 });
  const commit = git(checkout, "rev-parse", "HEAD");
  const marker = path.join(checkout, ".scratch/stable.json");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  writeJson(marker, { commit });
  return commit;
};

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>unblock</string>
  <key>CFBundleIconFile</key><string>classic</string>
  <key>CFBundleIconName</key><string>classic</string>
  <key>CFBundleIdentifier</key><string>studio.codemode.unblock</string>
  <key>CFBundleName</key><string>Unblock</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>studio.codemode.unblock</string>
      <key>CFBundleURLSchemes</key><array><string>unblock</string></array>
    </dict>
  </array>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Unblock finds and connects to your other computers on this network.</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
`;

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const SIGNER = "Developer ID Application: DS Technologies LLC (YNNZS92R87)";

const signer = () =>
  spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  }).stdout?.includes(SIGNER)
    ? SIGNER
    : "-";

const assembleApp = (checkout: string) => {
  if (APP === undefined) return;
  const { next } = APP;
  const contents = path.join(next, "Contents");
  const resources = path.join(contents, "Resources");
  fs.rmSync(next, { recursive: true, force: true });
  try {
    fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
    fs.mkdirSync(resources);
    fs.copyFileSync(
      path.join(checkout, ".scratch/target/app/release/unblock"),
      path.join(next, "Contents/MacOS/unblock"),
    );
    fs.chmodSync(path.join(contents, "MacOS/unblock"), 0o755);
    fs.writeFileSync(path.join(contents, "MacOS/un"), launcher(), { mode: 0o755 });
    fs.writeFileSync(path.join(contents, "Info.plist"), PLIST);
    const icon = path.join(checkout, "assets/app-icons");
    const compiled = spawnSync(
      "xcrun",
      [
        "actool",
        path.join(icon, "classic.icon"),
        "--compile",
        resources,
        "--app-icon",
        "classic",
        "--output-partial-info-plist",
        path.join(next, "icon.plist"),
        "--platform",
        "macosx",
        "--minimum-deployment-target",
        "12.0",
      ],
      { stdio: "ignore" },
    );
    fs.rmSync(path.join(next, "icon.plist"), { force: true });
    if (compiled.status !== 0 || !fs.existsSync(path.join(resources, "classic.icns"))) {
      build(checkout, "sips", [
        "-s",
        "format",
        "icns",
        path.join(icon, "unblock-1024.png"),
        "--out",
        path.join(resources, "classic.icns"),
      ]);
    }
    const identity = signer();
    for (const signed of [path.join(contents, "MacOS/un"), next]) {
      build(checkout, "codesign", ["--force", "--timestamp=none", "--sign", identity, signed]);
    }
  } catch (error) {
    fs.rmSync(next, { recursive: true, force: true });
    throw error;
  }
};

/** xdg-open runs a quoted program only through some desktops, so quote just a path that needs it. */
const program = /^[\w@+=:,./-]+$/.test(BINARY)
  ? BINARY
  : `"${BINARY.replaceAll(/["`$\\]/g, "\\$&")
      .replaceAll("\\", "\\\\")
      .replaceAll("%", "%%")}"`;

const desktopEntry = () => `[Desktop Entry]
Type=Application
Name=Unblock
Exec=${program} %u
Icon=${path.join(DIR, "assets/app-icons/unblock-1024.png")}
Terminal=false
Categories=Development;
MimeType=x-scheme-handler/unblock;
`;

const placeApp = () => {
  if (DESKTOP_ENTRY !== undefined) {
    fs.mkdirSync(path.dirname(DESKTOP_ENTRY), { recursive: true });
    fs.writeFileSync(DESKTOP_ENTRY, desktopEntry());
    spawnSync("xdg-mime", ["default", path.basename(DESKTOP_ENTRY), "x-scheme-handler/unblock"], {
      stdio: "ignore",
    });
  }
  if (APP === undefined || !fs.existsSync(APP.next)) return;
  fs.rmSync(APP.path, { recursive: true, force: true });
  fs.renameSync(APP.next, APP.path);
  spawnSync(LSREGISTER, ["-f", APP.path], { stdio: "ignore" });
};

const subjectOf = (commit: string) => git(REPO, "log", "-1", "--format=%s", commit);

const ciOf = (commit: string) => {
  const ran = spawnSync(
    "gh",
    [
      "run",
      "list",
      "--repo",
      CI_REPOSITORY,
      "--commit",
      commit,
      "--workflow",
      "CI",
      "--limit",
      "1",
      "--json",
      "conclusion,status",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (ran.error !== undefined) return "unknown: gh is not installed";
  if (ran.status !== 0) return `unknown: ${ran.stderr.trim().split("\n")[0]}`;
  const [latest] = JSON.parse(ran.stdout) as ReadonlyArray<{ conclusion: string; status: string }>;
  if (latest === undefined) return "not found";
  if (latest.status !== "completed") return "running";
  if (latest.conclusion === "success") return "passed";
  return CI_FAILURES.has(latest.conclusion) ? "failed" : latest.conclusion;
};

const pin = (ref: string | undefined, force: boolean) => {
  const exists = checkedOut();
  if (exists && kernel(REPO_MAIN).running) {
    throw new StableError(
      `The stable kernel is running on ${HOME}. Stop it first with \`vp run stable stop\`.`,
    );
  }
  if (exists && git(DIR, "status", "--porcelain") !== "") {
    throw new StableError(
      `${DIR} has local changes that pinning would overwrite. Move them to a development checkout or discard them, then pin again.`,
    );
  }
  if (ref === undefined) git(REPO, "fetch", "origin");
  const wanted = ref ?? "origin/main";
  const resolved = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${wanted}^{commit}`], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (resolved.status !== 0) {
    throw new StableError(
      `${wanted} names no commit in this repository. Pass a branch, tag or commit.`,
    );
  }
  const commit = resolved.stdout.trim();
  const subject = subjectOf(commit);
  const ci = ciOf(commit);
  if (ci === "failed" && !force) {
    throw new StableError(
      `CI failed for ${commit.slice(0, 8)} (${subject}). Pin another commit, or pass --force to pin this one.`,
    );
  }
  if (exists) {
    fs.rmSync(path.join(DIR, ".scratch/stable.json"), { force: true });
    git(DIR, "checkout", "--quiet", "--detach", commit);
  } else {
    git(REPO, "worktree", "add", "--quiet", "--detach", DIR, commit);
  }
  buildCheckout(DIR);
  assembleApp(DIR);
  placeApp();
  console.log(JSON.stringify({ path: DIR, commit, subject, ci }, null, 2));
};

const windowAnswers = () =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(WINDOW_SOCKET, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/**
 * Opens the window of the version just switched to. The one before is closing, and a launch that
 * reaches it would be handed to the old version, so this waits for it. If it stays, the new window
 * opens beside it.
 */
const openSwitchedWindow = async (space: string | undefined) => {
  if (space !== undefined && space !== "default") return openWindow(space);
  for (let waited = 0; waited < WINDOW_CLOSES_WITHIN; waited += 100) {
    if (!(await windowAnswers())) return openWindow();
    await setTimeout(100);
  }
  return openWindow("default");
};

const openWindow = (space?: string) => {
  const log = fs.openSync(WINDOW_LOG, "a", 0o600);
  const binary = APP !== undefined && fs.existsSync(APP.binary) ? APP.binary : BINARY;
  const child = spawn(binary, space === undefined ? [] : ["--space", space], {
    cwd: os.homedir(),
    env: { ...process.env, UNBLOCK_HOME: HOME },
    detached: true,
    stdio: ["ignore", log, log],
  });
  fs.closeSync(log);
  child.unref();
  return { pid: child.pid ?? null, log: WINDOW_LOG };
};

const start = (window: boolean) => {
  if (THREAD_VARIABLES.some((key) => process.env[key])) {
    throw new StableError("Run `vp run stable start` outside a thread or remote shell.");
  }
  const commit = pinned();
  const before = kernel();
  let pid = before.pid ?? null;
  if (!before.running) {
    const started = un("serve", "--detach");
    if (started.status !== 0) throw new StableError(reasonOf(started));
    pid = (JSON.parse(started.stdout) as { pid: number }).pid;
  }
  console.log(
    JSON.stringify(
      {
        path: DIR,
        commit,
        home: HOME,
        kernel: { pid, started: !before.running },
        window: window ? openWindow() : null,
      },
      null,
      2,
    ),
  );
};

const stop = () => {
  requireCheckout();
  const stopped = runCli(REPO_MAIN, "stop");
  if (stopped.status !== 0) throw new StableError(reasonOf(stopped));
  console.log(stopped.stdout.trim());
};

const status = () => {
  const commit = pinned();
  const originFetched = spawnSync("git", ["fetch", "origin"], { cwd: REPO }).status === 0;
  const { running, pid } = kernel();
  console.log(
    JSON.stringify(
      {
        path: DIR,
        commit,
        subject: subjectOf(commit),
        ci: ciOf(commit),
        behindOriginMain: Number(git(REPO, "rev-list", "--count", `${commit}..origin/main`)),
        originFetched,
        home: HOME,
        kernel: { running, pid: pid ?? null },
      },
      null,
      2,
    ),
  );
};

const tagged = () =>
  releases(
    git(DIR, "for-each-ref", "--format=%(refname:short) %(*objectname) %(objectname)", "refs/tags")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [tag = "", peeled = "", object = ""] = line.split(" ");
        return { tag, commit: peeled || object };
      }),
  );

const contains = (descendant: string, ancestor: string) =>
  spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: DIR }).status ===
  0;

const labelOf = (list: ReturnType<typeof tagged>, commit: string) => {
  const release = versionOf(list, commit);
  return release ? format(release.version) : null;
};

interface Failure {
  readonly version: string;
  readonly commit: string;
  readonly reason: string;
}

const failedStart = () => {
  if (!fs.existsSync(REPORT)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(REPORT, "utf8")) as { failed?: Partial<Failure> };
    const failed = parsed?.failed;
    return typeof failed?.version === "string" &&
      typeof failed?.commit === "string" &&
      typeof failed?.reason === "string"
      ? (failed as Failure)
      : undefined;
  } catch {
    return undefined;
  }
};

const readTrack = (value: string | undefined): Track => {
  if (value === undefined || value === "stable" || value === "nightly") return value ?? "stable";
  throw new StableError(`${value} is not a track. Use stable or nightly.`);
};

const check = (track: Track) => {
  const head = pinned();
  const fetched = spawnSync("git", ["fetch", "--quiet", "--tags", "origin"], {
    cwd: DIR,
    encoding: "utf8",
  });

  const list = tagged();
  const target = newest(list, track);
  const available =
    target && target.commit !== head && !contains(head, target.commit)
      ? { version: format(target.version), tag: target.tag, commit: target.commit }
      : null;
  const prepared = available !== null && preparedCommit(spare(), head) === available.commit;
  const error =
    fetched.status === 0 ? undefined : `Couldn’t fetch releases from origin: ${reasonOf(fetched)}`;
  if (error && !prepared) throw new StableError(error);
  const failed = failedStart();
  return {
    path: DIR,
    track,
    current: { version: labelOf(list, head), commit: head },
    available,
    prepared,
    error,
    ...(failed && failed.commit === available?.commit ? { failed } : {}),
  };
};

const step = (name: string, more: object = {}) =>
  console.log(JSON.stringify({ step: name, ...more }));

const prepare = (track: Track) => {
  step("fetch");
  const state = check(track);
  const { available } = state;
  if (available === null) {
    throw new StableError(`Unblock is already at the newest ${track} release.`);
  }
  if (!state.prepared) {
    const slot = spare();
    step("checkout", { version: available.version });
    if (checkedOut(slot)) {
      fs.rmSync(path.join(slot, ".scratch/stable.json"), { force: true });
      git(slot, "checkout", "--quiet", "--force", "--detach", available.commit);
    } else if (existsAt(slot)) {
      throw new StableError(
        `${slot} is in the way and is not a checkout. Move it aside and try again.`,
      );
    } else {
      git(DIR, "worktree", "add", "--quiet", "--detach", slot, available.commit);
    }
    fs.mkdirSync(path.join(slot, ".scratch"), { recursive: true });
    const log = path.join(slot, ".scratch/prepare.log");
    const fd = fs.openSync(log, "w", 0o600);
    const built = spawnSync(process.execPath, [path.join(slot, "scripts/stable.ts"), "build"], {
      cwd: slot,
      env: { ...process.env, UNBLOCK_STABLE_DIR: DIR },
      stdio: ["ignore", "inherit", fd],
    });
    fs.closeSync(fd);
    if (built.status !== 0 || buildInfo(slot)?.commit !== available.commit) {
      const said =
        fs.readFileSync(log, "utf8").trim().split("\n").at(-1) || built.error?.message || "";
      throw new StableError(
        `Building ${available.version} failed${said ? `: ${said}` : ""}. See ${log}.`,
      );
    }
    writeJson(path.join(slot, ".scratch/stable.json"), {
      commit: available.commit,
      preparedFrom: state.current.commit,
    });
  }
  console.log(JSON.stringify({ ...state, prepared: true }));
};

const spaceArgs = (space: string | undefined) => (space === undefined ? [] : ["--space", space]);

const switchTo = async (window: boolean, space: string | undefined) => {
  const from = pinned();
  const slot = spare();
  const commit = preparedCommit(slot, from);
  if (commit === null) {
    throw new StableError("No release is prepared. Run `vp run stable prepare` first.");
  }
  if (!linked() && existsAt(SLOTS[0])) {
    throw new StableError(`${SLOTS[0]} is in the way. Move it aside and switch again.`);
  }
  const list = tagged();
  const version = labelOf(list, commit) ?? commit.slice(0, 8);
  const before = labelOf(list, from) ?? from.slice(0, 8);
  assembleApp(slot);
  const stopped = un("stop", ...spaceArgs(space));
  if (stopped.status !== 0) {
    if (APP !== undefined) fs.rmSync(APP.next, { recursive: true, force: true });
    throw new StableError(reasonOf(stopped));
  }
  const previous = inUse();
  const rollback = (reason: string): never => {
    if (APP !== undefined) fs.rmSync(APP.next, { recursive: true, force: true });
    if (inUse() === slot) pointAt(previous === DIR ? SLOTS[0] : previous);
    else if (previous === DIR && !existsAt(DIR)) git(slot, "worktree", "move", SLOTS[0], DIR);
    const restarted = un("serve", "--detach", ...spaceArgs(space));
    writeJson(REPORT, { failed: { version, commit, reason } });
    if (window && restarted.status === 0) openWindow(space === "default" ? undefined : space);
    throw new StableError(
      `${version} didn’t start, so the stable checkout went back to ${before}: ${reason}` +
        (restarted.status === 0 ? "" : ` ${before} didn’t start either: ${reasonOf(restarted)}`),
    );
  };
  try {
    if (previous === DIR) git(slot, "worktree", "move", DIR, SLOTS[0]);
    pointAt(slot);
  } catch (error) {
    rollback(error instanceof Error ? error.message : String(error));
  }
  const started = un("serve", "--detach", ...spaceArgs(space));
  if (started.status === 0) {
    placeApp();
    writeJson(path.join(slot, ".scratch/stable.json"), { commit });
    writeJson(REPORT, { updated: { from: before, to: version } });
    console.log(
      JSON.stringify({
        path: DIR,
        from: before,
        to: version,
        window: window ? await openSwitchedWindow(space) : null,
      }),
    );
    return;
  }
  rollback(reasonOf(started));
};

const parsed = <T>(parse: () => T) => {
  try {
    return parse();
  } catch {
    throw new StableError(USAGE);
  }
};

const main = () => {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "pin": {
      const { values, positionals } = parsed(() =>
        parseArgs({ args, allowPositionals: true, options: { force: { type: "boolean" } } }),
      );
      if (positionals.length > 1) throw new StableError(USAGE);
      return pin(positionals[0], values.force === true);
    }
    case "start": {
      const { values, positionals } = parsed(() =>
        parseArgs({ args, allowPositionals: true, options: { "no-window": { type: "boolean" } } }),
      );
      if (positionals.length > 0) throw new StableError(USAGE);
      return start(values["no-window"] !== true);
    }
    case "stop":
      return stop();
    case "status":
      return status();
    case "path":
      return console.log(DIR);
    case "check":
    case "prepare": {
      const { values } = parsed(() => parseArgs({ args, options: { track: { type: "string" } } }));
      const track = readTrack(values.track);
      return command === "check" ? console.log(JSON.stringify(check(track))) : prepare(track);
    }
    case "build":
      buildCheckout(REPO, step);
      return;
    case "switch": {
      const { values } = parsed(() =>
        parseArgs({ args, options: { window: { type: "boolean" }, space: { type: "string" } } }),
      );
      return switchTo(values.window === true, values.space);
    }
    default:
      throw new StableError(USAGE);
  }
};

try {
  await main();
} catch (error) {
  if (!(error instanceof StableError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
