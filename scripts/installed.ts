import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import type { Bundle } from "sigstore";

import { thisComputer, turnOffAll } from "../extensions/machines/src/boot.ts";
import type { Trust } from "./attested.ts";
import { copiesOf } from "./copies.ts";
import { addToLauncher, APP_ID, notify, openSwitchedWindow, registerApp } from "./desktop.ts";
import { type ReleaseNote, readNotes } from "./release-notes.ts";
import {
  compare,
  format,
  newest,
  parse,
  releases,
  type Release as Tagged,
  type Track,
  type Version,
} from "./release-tags.ts";
import {
  type Failure,
  holding,
  reasonOf,
  runningSpaces,
  SwitchRefused,
  switchVersion,
  unOf,
  type WentBack,
} from "./switch.ts";

/** The copy this script came in. */
const TREE = path.join(import.meta.dirname, "..");
const DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const COPIES = copiesOf(TREE);
const ROOT = COPIES.root;
/** On macOS the person puts the app in place, where on Linux the install script does. */
const APP = COPIES.window.app;
const HOME = path.resolve(process.env.UNBLOCK_HOME || path.join(os.homedir(), ".un"));
const CURRENT = COPIES.current;
const VERSIONS = path.join(ROOT, "versions");
const PREPARED = path.join(ROOT, "prepared.json");
const REPORT = path.join(ROOT, "update.json");
/** Which app last settled in on macOS. un.sh compares it before each start. */
const SETTLED = path.join(ROOT, "app");
/** Beside the folder it guards, which uninstalling removes. */
const LOCK = `${ROOT}.lock`;
/** What nobody finished is swept once it is this old, when no install can still be using it. */
const ABANDONED = 24 * 60 * 60 * 1000;
const ARCHIVE_MOST = 1024 ** 3;
const ANSWER_MOST = 16 * 1024 ** 2;
const ENTRY = path.join(DATA, "applications", `${APP_ID}.desktop`);
const BIN = path.join(os.homedir(), ".local", "bin");
const COMMANDS = ["un", "unblock"].map((name) => path.join(BIN, name));
const TARGET = `${process.platform}-${process.arch}`;
const PROVENANCE = "provenance.sigstore.json";
const ANSWERS_WITHIN = 30_000;
const NOTES_MOST = 6;
const THREAD_VARIABLES = [
  "UNBLOCK_THREAD_CREDENTIAL",
  "UNBLOCK_THREAD_SOCKET",
  "UNBLOCK_THREAD_HOME",
  "UNBLOCK_MACHINE",
];

const USAGE = `Usage: installed.ts <command>
  install <folder>                       put an unpacked download in use for this user, on Linux
  settle                                 make this app's command and links reachable, on macOS
  uninstall                              remove Unblock and keep ~/.un
  check [--track stable|nightly]         print the newest release on the track
  prepare [--track stable|nightly]       download, check and unpack it beside the version in use
  switch [--window] [--space id]         restart into it, going back when it doesn't start`;

class InstallError extends Error {}

interface Release {
  readonly version: string;
  readonly commit: string;
  /** Where updates come from. */
  readonly updates: {
    readonly api: string;
    readonly files: string;
    readonly sigstore?: Trust;
  };
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const writeJson = (file: string, value: object) => {
  const written = `${file}.${process.pid}`;
  fs.writeFileSync(written, `${JSON.stringify(value)}\n`);
  fs.renameSync(written, file);
};

const releaseIn = (tree: string) => {
  const release = readJson<Release>(path.join(tree, "release.json"));
  if (release === undefined) throw new InstallError(`${tree} isn’t a download of Unblock.`);
  return release;
};

/** What `version` orders by: a build between releases counts as the release before it. */
const releaseOf = (version: string) => {
  const parsed = parse(`v${version.replace(/\+[0-9a-f]{8}$/, "")}`);
  if (parsed === undefined) throw new InstallError(`${version} isn’t a version of Unblock.`);
  return parsed;
};

const folderOf = (version: string) => {
  releaseOf(version);
  return path.join(VERSIONS, version);
};

const isWhole = (version: string) => {
  releaseOf(version);
  return fs.existsSync(path.join(COPIES.treeOf(version), "release.json"));
};

const inUse = () => readJson<Release>(path.join(CURRENT, "release.json"))?.version;

const keep = (tree: string, version: string) => {
  discard(folderOf(version));
  COPIES.keep(tree, version);
};

/** Removes a version, out of the way first so a half-deleted one never looks whole. */
const discard = (folder: string) => {
  if (!fs.existsSync(folder)) return;
  const removed = path.join(ROOT, `.removing-${process.pid}-${path.basename(folder)}`);
  fs.renameSync(folder, removed);
  fs.rmSync(removed, { recursive: true, force: true });
};

const sweep = () => {
  for (const name of (fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : []).filter((each) =>
    /^\.[a-z]+ing-/.test(each),
  )) {
    const left = path.join(ROOT, name);
    if (Date.now() - fs.lstatSync(left).mtimeMs > ABANDONED) {
      fs.rmSync(left, { recursive: true, force: true });
    }
  }
};

const keepOnly = (...versions: ReadonlyArray<string | undefined>) => {
  for (const name of fs.readdirSync(VERSIONS)) {
    if (!versions.includes(name)) discard(path.join(VERSIONS, name));
  }
};

const unIn = (tree: string) => unOf(tree, HOME);

const alone = <A>(body: () => A | Promise<A>) =>
  holding(
    [LOCK],
    0,
    "Another install or update of Unblock is running. Wait for it to finish.",
    () => {
      sweep();
      return body();
    },
  );

const isOurs = (command: string) => {
  const info = fs.lstatSync(command, { throwIfNoEntry: false });
  if (info?.isSymbolicLink() !== true) return false;
  const target = fs.readlinkSync(command);
  return APP === undefined
    ? target.startsWith(`${CURRENT}/`)
    : target.endsWith("/Unblock.app/Contents/MacOS/un");
};

const link = (command: string, target: string) => {
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.rmSync(command, { force: true });
  fs.symlinkSync(target, command);
};

const LIBRARIES = ["libxkbcommon.so.0", "libfontconfig.so.1", "libvulkan.so.1"];

/** The libraries the window loads that this system doesn't have. */
const missingLibraries = () => {
  const { stdout } = spawnSync("ldconfig", ["-p"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${process.env.PATH}:/sbin:/usr/sbin` },
  });
  if (!stdout) return [];
  const display = ["libwayland-client.so.0", "libX11.so.6"];
  return [
    ...(display.some((library) => stdout.includes(library)) ? [] : [display[0]]),
    ...LIBRARIES.filter((library) => !stdout.includes(library)),
  ];
};

/** What the install script does on Linux and dragging an app doesn't. Someone else's `un` stays. */
const settle = () => {
  if (APP === undefined || COPIES.stuck() !== undefined) return;
  for (const command of COMMANDS) {
    if (fs.lstatSync(command, { throwIfNoEntry: false }) === undefined || isOurs(command)) {
      link(command, path.join(APP, "Contents/MacOS/un"));
    }
  }
  registerApp(APP);
  fs.writeFileSync(SETTLED, APP);
};

const install = (tree: string) => {
  const { version } = releaseIn(tree);
  const folder = folderOf(version);
  for (const command of COMMANDS) {
    if (fs.lstatSync(command, { throwIfNoEntry: false }) !== undefined && !isOurs(command)) {
      throw new InstallError(
        `${command} is already there and isn’t this app’s. Move it aside, then run this again.`,
      );
    }
  }
  fs.mkdirSync(VERSIONS, { recursive: true });
  if (!isWhole(version)) keep(tree, version);
  const before = inUse();
  const running = [...runningSpaces(HOME, unIn(folder)).keys()];
  if (before !== undefined && running.length > 0) {
    const un = path.join(folder, "bin/un");
    const stops = running.map(
      (space) => `  ${un} stop${space === "default" ? "" : ` --space ${space}`}`,
    );
    throw new InstallError(
      `Unblock is running, and this needs it stopped. Close its window, then run:\n${stops.join("\n")}\nand this again.`,
    );
  }
  COPIES.use(version);
  if (before !== undefined && before !== version) keepOnly(before, version);
  fs.rmSync(PREPARED, { force: true });

  for (const command of COMMANDS) link(command, path.join(CURRENT, "bin/un"));
  addToLauncher(ENTRY, path.join(CURRENT, "bin/unblock"), path.join(CURRENT, "icon.png"));
  console.log(`Installed Unblock ${version}. Open it from your app launcher.`);
  if (running.length > 0) {
    console.log(
      `Another copy of Unblock is running on ${HOME}, and the app uses it until you stop it with \`${COMMANDS[0]} stop\`.`,
    );
  }
  const missing = missingLibraries();
  if (missing.length > 0) {
    console.log(
      `Its window needs libraries this system doesn’t have: ${missing.join(", ")}. Install them with your package manager.`,
    );
  }
  if (!(process.env.PATH ?? "").split(path.delimiter).includes(BIN)) {
    console.log(`To use \`un\` in a terminal, add ${BIN} to your PATH.`);
  }
};

const uninstall = async () => {
  const un = unIn(TREE);
  for (const space of runningSpaces(HOME, un).keys()) {
    const stopped = un("stop", "--space", space);
    if (stopped.status !== 0) {
      throw new InstallError(`Nothing was removed: ${reasonOf(stopped)}`);
    }
  }
  if (APP !== undefined) {
    const away = `${APP}.removing-${process.pid}`;
    try {
      fs.renameSync(APP, away);
    } catch {
      throw new InstallError(
        `Nothing was removed: this account can’t change ${path.dirname(APP)}. Drag Unblock from there to the Trash.`,
      );
    }
    fs.rmSync(away, { recursive: true, force: true });
  }
  const computer = thisComputer();
  if (computer !== undefined) await turnOffAll(computer);
  for (const command of COMMANDS) if (isOurs(command)) fs.rmSync(command);
  if (fs.existsSync(ENTRY) && fs.readFileSync(ENTRY, "utf8").includes(`${CURRENT}/`)) {
    fs.rmSync(ENTRY);
  }
  const removed = `${ROOT}.removing-${process.pid}`;
  if (fs.existsSync(ROOT)) fs.renameSync(ROOT, removed);
  fs.rmSync(removed, { recursive: true, force: true });
  console.log(`Removed Unblock. Your threads, spaces and settings are still in ${HOME}.`);
};

/** Removes the lock an uninstall held, and the folder around it when nothing else is there. */
const removeLock = () => {
  if (fs.existsSync(ROOT)) return;
  fs.rmSync(LOCK, { force: true });
  const around = path.dirname(ROOT);
  if (fs.existsSync(around) && fs.readdirSync(around).length === 0) fs.rmdirSync(around);
};

const get = async (url: string) => {
  const { host } = new URL(url);
  const response = await fetch(url, {
    headers: { "user-agent": "unblock" },
    signal: AbortSignal.timeout(ANSWERS_WITHIN),
  }).catch((error: Error) => {
    const cause = error.cause instanceof Error ? error.cause : error;
    throw new InstallError(`Couldn’t reach ${host}: ${cause.message}`);
  });
  if ((response.status === 403 || response.status === 429) && url.includes("/repos/")) {
    throw new InstallError(`${host} is limiting requests from this network. Try again in an hour.`);
  }
  return response;
};

const json = async (url: string): Promise<unknown> => {
  const response = await get(url);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new InstallError(`${new URL(url).host} answered ${response.status}.`);
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > ANSWER_MOST) throw new InstallError(`${new URL(url).host} sent too much.`);
  }
  return JSON.parse(text) as unknown;
};

interface Published {
  readonly tag_name: string;
  readonly target_commitish: string;
  readonly draft: boolean;
  readonly assets: ReadonlyArray<{ readonly name: string }>;
  readonly body?: string | null;
  readonly published_at?: string | null;
  readonly html_url?: string;
}

const fileOf = (version: string) => `unblock-${version}-${TARGET}${COPIES.ending}`;

let everyRelease: Promise<ReadonlyArray<Published>> | undefined;
const listed = (api: string) =>
  (everyRelease ??= json(`${api}/releases?per_page=100`).then(
    (answer) => (answer ?? []) as ReadonlyArray<Published>,
  ));

/**
 * The newest release on the track with a file for this system: one can go out without the macOS
 * app. Stable ones have an address of their own, past any number of nightlies.
 */
const latest = async (track: Track, { api }: Release["updates"]) => {
  const all =
    track === "stable"
      ? [(await json(`${api}/releases/latest`)) as Published | undefined]
      : await listed(api);
  const published = all.flatMap((release) =>
    release === undefined ||
    release.draft ||
    !release.assets.some(({ name }) => name === fileOf(release.tag_name.slice(1)))
      ? []
      : [{ tag: release.tag_name, commit: release.target_commitish }],
  );
  return newest(releases(published), track);
};

/** What each release after `running` up to `target` says about itself, newest first. */
const notesUpTo = async (
  target: Tagged,
  running: Version,
  track: Track,
  { api }: Release["updates"],
) => {
  const notes = (await listed(api).catch(() => []))
    .flatMap((release) => {
      const version = parse(release.tag_name);
      return version === undefined ||
        release.draft ||
        (track === "stable" && version.nightly !== undefined) ||
        compare(version, running) <= 0 ||
        compare(version, target.version) > 0
        ? []
        : [{ ...release, version }];
    })
    .toSorted((a, b) => compare(b.version, a.version))
    .map(({ version, body, published_at, html_url }): ReleaseNote => ({
      version: format(version),
      ...(published_at && { releasedAt: published_at }),
      ...(html_url && { url: html_url }),
      ...readNotes(body ?? ""),
    }))
    .filter(
      ({ version, stats, items }, index) =>
        (index === 0 && version === format(target.version)) || stats || items.length > 0,
    );
  return {
    notes: notes.slice(0, NOTES_MOST),
    olderReleases: Math.max(0, notes.length - NOTES_MOST),
  };
};

const preparedVersion = (from: string) => {
  const prepared = readJson<{ version: string; from: string }>(PREPARED);
  return prepared?.from === from && isWhole(prepared.version) ? prepared.version : undefined;
};

const check = async (track: Track) => {
  const stuck = COPIES.stuck();
  if (stuck !== undefined) throw new InstallError(stuck);
  const { version, commit, updates } = releaseIn(TREE);
  const current = { version, commit };
  const ready = preparedVersion(version);
  let target: Awaited<ReturnType<typeof latest>>;
  try {
    target = await latest(track, updates);
  } catch (error) {
    if (ready === undefined || !(error instanceof InstallError)) throw error;
    const available = {
      version: ready,
      tag: `v${ready}`,
      commit: releaseIn(COPIES.treeOf(ready)).commit,
    };
    return { track, current, available, prepared: true, error: error.message };
  }
  const available =
    target && compare(target.version, releaseOf(version)) > 0
      ? { version: format(target.version), tag: target.tag, commit: target.commit }
      : null;
  const failed = readJson<{ failed?: Failure }>(REPORT)?.failed;
  return {
    track,
    current,
    available,
    ...(target && available ? await notesUpTo(target, releaseOf(version), track, updates) : {}),
    prepared: available !== null && ready === available.version,
    ...(failed !== undefined && failed.version === available?.version ? { failed } : {}),
  };
};

const step = (name: string, percent?: number) =>
  console.log(JSON.stringify({ step: name, percent }));

/** Saves `url` in `file` and answers its SHA-256, giving up when nothing arrives for a while. */
const download = async (url: string, file: string) => {
  const stalled = new AbortController();
  const wait = () => setTimeout(() => stalled.abort(), ANSWERS_WITHIN);
  let timer = wait();
  try {
    const response = await fetch(url, { signal: stalled.signal });
    if (!response.ok || response.body === null) {
      throw new Error(`${new URL(url).host} answered ${response.status}`);
    }
    const hash = crypto.createHash("sha256");
    const size = Number(response.headers.get("content-length"));
    let bytes = 0;
    let shown = 0;
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          clearTimeout(timer);
          timer = wait();
          bytes += chunk.length;
          if (bytes > ARCHIVE_MOST) throw new Error("it is larger than Unblock has ever been");
          hash.update(chunk);
          const percent = size > 0 ? Math.min(100, Math.floor((bytes / size) * 100)) : 0;
          if (percent > shown) step("download", (shown = percent));
          yield chunk;
        }
      },
      fs.createWriteStream(file),
    );
    return hash.digest("hex");
  } catch (error) {
    if (stalled.signal.aborted) throw new InstallError("The download stopped arriving. Try again.");
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new InstallError(
      `The download failed: ${cause instanceof Error ? cause.message : String(cause)}.`,
    );
  } finally {
    clearTimeout(timer);
  }
};

const unpack = async (track: Track, staging: string) => {
  const state = await check(track);
  const { available, current } = state;
  if (available === null) {
    throw new InstallError(`Unblock is already at the newest ${track} release.`);
  }
  if (state.prepared) return state;
  const { updates } = releaseIn(TREE);
  const name = fileOf(available.version);
  const files = `${updates.files}/${available.tag}`;
  step("download");
  const bundle = (await json(`${files}/${PROVENANCE}`)) as Bundle | undefined;
  if (bundle === undefined) {
    throw new InstallError(
      `${available.version} says nothing about where it was built, so it wasn’t downloaded.`,
    );
  }
  const { attestedDigest } = await import("./attested.ts");
  const attested = await attestedDigest(
    bundle,
    name,
    path.join(HOME, "cache", "sigstore"),
    updates.sigstore && { ...updates.sigstore, root: path.join(TREE, updates.sigstore.root) },
  ).catch((error: Error & { readonly code?: string }) => {
    const why = error.code === "UNTRUSTED_SIGNER_ERROR" ? "someone else built it" : error.message;
    throw new InstallError(
      `Couldn’t prove that ${available.version} comes from Unblock, so it wasn’t downloaded: ${why}.`,
    );
  });
  const archive = path.join(staging, name);
  if ((await download(`${files}/${name}`, archive)) !== attested) {
    throw new InstallError("The download isn’t the file Unblock built, so it was deleted.");
  }
  step("unpack");
  let tree: string;
  try {
    tree = COPIES.unpack(archive, staging);
  } catch (error) {
    throw new InstallError(
      `Couldn’t unpack it: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (releaseIn(tree).version !== available.version) {
    throw new InstallError(
      `The download says it is ${releaseIn(tree).version}, so it was deleted.`,
    );
  }
  const runs = unIn(tree)("--version");
  if (runs.status !== 0) {
    throw new InstallError(`${available.version} doesn’t run on this system: ${reasonOf(runs)}`);
  }
  keep(tree, available.version);
  writeJson(PREPARED, { version: available.version, from: current.version });
  return { ...state, prepared: true };
};

const prepare = async (track: Track) => {
  step("fetch");
  const staging = fs.mkdtempSync(path.join(ROOT, ".preparing-"));
  try {
    console.log(JSON.stringify(await unpack(track, staging)));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
};

const switchTo = async (opening: boolean, space: string | undefined) => {
  const from = releaseIn(TREE).version;
  const version = inUse() === from ? preparedVersion(from) : undefined;
  if (version === undefined) {
    throw new InstallError("No update is ready. Download one first.");
  }
  const { commit } = releaseIn(COPIES.treeOf(version));
  const window = {
    ...COPIES.window,
    home: HOME,
    log: path.join(HOME, "logs", "desktop.log"),
  };
  let wentBack: WentBack | undefined;
  try {
    wentBack = await switchVersion({
      home: HOME,
      space,
      un: unIn(CURRENT),
      point: () => COPIES.use(version),
      back: () => COPIES.use(from),
    });
  } catch (error) {
    if (opening) await openSwitchedWindow(window, space);
    throw error instanceof SwitchRefused ? new InstallError(error.message) : error;
  }
  fs.rmSync(PREPARED, { force: true });
  if (wentBack !== undefined) {
    const { reason } = wentBack;
    writeJson(REPORT, { failed: { version, commit, reason } });
    if (wentBack.recovered) keepOnly(from);
    if (opening && wentBack.recovered) await openSwitchedWindow(window, space);
    else if (opening) notify("Unblock couldn’t go back", reason);
    throw new InstallError(`${version} didn’t start, so Unblock went back to ${from}: ${reason}`);
  }
  writeJson(REPORT, { updated: { from, to: version } });
  if (opening) await openSwitchedWindow(window, space);
  keepOnly(from, version);
  console.log(JSON.stringify({ from, to: version }));
};

const trackOf = (value: string | undefined): Track => {
  if (value === undefined || value === "stable" || value === "nightly") return value ?? "stable";
  throw new InstallError(`${value} is not a track. Use stable or nightly.`);
};

const main = () => {
  const [command, ...args] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      track: { type: "string" },
      window: { type: "boolean" },
      space: { type: "string" },
    },
  });
  if (command !== "check" && THREAD_VARIABLES.some((key) => process.env[key])) {
    throw new InstallError(`Only a person can ${command} Unblock, outside a thread.`);
  }
  switch (command) {
    case "install":
      fs.mkdirSync(ROOT, { recursive: true });
      return alone(() => install(path.resolve(positionals[0] ?? "")));
    case "settle":
      fs.mkdirSync(ROOT, { recursive: true });
      return alone(settle);
    case "uninstall":
      return alone(uninstall).then(removeLock);
    case "check":
      return check(trackOf(values.track)).then((state) => console.log(JSON.stringify(state)));
    case "prepare":
      fs.mkdirSync(ROOT, { recursive: true });
      return alone(() => prepare(trackOf(values.track)));
    case "switch":
      return alone(() => switchTo(values.window === true, values.space));
    default:
      throw new InstallError(USAGE);
  }
};

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
