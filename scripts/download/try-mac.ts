// Lives through an install of a macOS disk image: opening it, using it, updating it, going back
// from a broken update and removing it. It takes over this Mac's /Applications/Unblock.app and
// ~/.un, so it runs only where CI is set.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import { fakeSigstore, OURS } from "./fake-sigstore.ts";

if (!process.env.CI) throw new Error("This replaces the Unblock on this Mac. Run it on CI.");
const [image = "", shots = "shots"] = process.argv.slice(2);
const HERE = import.meta.dirname;
const HOME = os.homedir();
const APP = "/Applications/Unblock.app";
const UN = path.join(APP, "Contents/MacOS/un");
const STATE = path.join(HOME, "Library/Application Support/Unblock");
const EXTENSIONS = path.join(HOME, ".un/spaces/default/extensions");
const FIXTURES = path.join(HERE, "../../apps/cli/test/fixtures");
const TARGET = `${process.platform}-${process.arch}`;
/** What a Mac without developer tools has. */
const env = {
  HOME,
  USER: os.userInfo().username,
  SHELL: "/bin/zsh",
  TMPDIR: os.tmpdir(),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "try-mac-"));
fs.mkdirSync(shots, { recursive: true });
process.on("exit", (code) => {
  if (code === 0) return;
  spawnSync("screencapture", ["-x", path.join(shots, "failed.png")]);
  spawnSync("cp", ["-R", path.join(HOME, ".un/logs"), path.join(shots, "logs")]);
});

const passed = (what: string) => console.log("PASS", what);
const sh = (command: string, ...args: ReadonlyArray<string>) =>
  execFileSync(command, args, { encoding: "utf8", env, maxBuffer: 1 << 28 }).trim();
/** Doesn't block, since this process also serves the releases that `un` asks for. */
const un = async (...args: ReadonlyArray<string>) =>
  (await promisify(execFile)(UN, args, { env, maxBuffer: 1 << 28 })).stdout.trim();
const run = async <A = Record<string, unknown>>(id: string, input: object = {}) =>
  JSON.parse(await un("run", id, "--input", JSON.stringify(input))) as A;
const until = async <A>(what: string, probe: () => A | Promise<A>) => {
  for (let tries = 0; tries < 300; tries++) {
    try {
      const found = await probe();
      if (found) return found as Exclude<A, undefined | false>;
    } catch {}
    await setTimeout(300);
  }
  throw new Error(`Never ${what}`);
};
interface Status {
  readonly running: boolean;
  readonly pid: number;
  readonly version: string;
  readonly extensions: {
    readonly active: ReadonlyArray<string>;
    readonly failed: ReadonlyArray<unknown>;
  };
}
const status = (space = "default") =>
  JSON.parse(
    spawnSync(UN, ["status", "--json", "--space", space], { encoding: "utf8", env }).stdout,
  ) as Status;

const commitAll = (folder: string) => {
  sh("git", "init", "--quiet", folder);
  sh("git", "-C", folder, "add", "-A");
  sh(
    "git",
    "-C",
    folder,
    "-c",
    "user.name=a",
    "-c",
    "user.email=a@example.com",
    "commit",
    "--quiet",
    "-m",
    "a",
  );
};

/** Puts the app of a disk image in Applications, as a person drags it. */
const drag = (dmg: string) => {
  const mount = path.join(work, "mount");
  fs.mkdirSync(mount, { recursive: true });
  sh("hdiutil", "attach", dmg, "-nobrowse", "-readonly", "-mountpoint", mount);
  assert.deepEqual(
    fs
      .readdirSync(mount)
      .filter((name) => !name.startsWith("."))
      .toSorted(),
    ["Applications", "Unblock.app"],
  );
  fs.rmSync(APP, { recursive: true, force: true });
  sh("ditto", path.join(mount, "Unblock.app"), APP);
  sh("hdiutil", "detach", mount);
};

const windows = () =>
  sh("lsappinfo", "find", "bundleID=studio.codemode.unblock").split("\n").filter(Boolean).length;

/** Opens the app as the Finder does and drives its window. */
const open = async <A>(
  drive: (call: (method: string, params?: object) => Promise<unknown>) => Promise<A>,
) => {
  const inspector = path.join(work, `i${Date.now()}`);
  sh("open", "-a", APP, "--args", "--inspect-socket", inspector);
  await until("opened a window", () => fs.existsSync(inspector));
  await setTimeout(500);
  const socket = net.connect(inspector);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method: string, params: object = {}) => {
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    const { value } = await lines.next();
    const reply = JSON.parse(value as string) as { result?: unknown; error?: { message: string } };
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  try {
    return await drive(call);
  } finally {
    socket.destroy();
  }
};
const quit = async () => {
  sh("osascript", "-e", 'tell application id "studio.codemode.unblock" to quit');
  await until("quit", () => windows() === 0);
};

console.log(sh("sw_vers"), TARGET);
let began = Date.now();
drag(image);
console.log(`Copied in ${Date.now() - began} ms, ${sh("du", "-sh", APP).split("\t")[0]}`);
sh("codesign", "--verify", "--deep", "--strict", APP);
const signature = spawnSync(
  "codesign",
  ["-d", "--entitlements", "-", "--verbose=2", path.join(APP, "Contents/MacOS/node")],
  { encoding: "utf8" },
);
console.log(signature.stderr.trim(), signature.stdout.trim());
assert.match(signature.stderr, /flags=0x\w+\([^)]*runtime/);

fs.copyFileSync(path.join(HERE, "try.mjs"), path.join(work, "try.mjs"));
execFileSync(path.join(APP, "Contents/MacOS/node"), [path.join(work, "try.mjs")], {
  stdio: "inherit",
  env,
});
assert.ok(!fs.existsSync(APP));

// Releases as GitHub would list them, made from the same app.
const sigstore = await fakeSigstore(work);
const files = path.join(work, "files");
let offered = "0.1.0";
const server = http.createServer((request, response) => {
  const url = request.url ?? "";
  if (url === "/api/releases/latest") {
    const assets = [{ name: `unblock-${offered}-${TARGET}.dmg` }];
    return response.end(
      JSON.stringify({ tag_name: `v${offered}`, target_commitish: "main", draft: false, assets }),
    );
  }
  const file = path.join(files, url.replace(/^\/files\//, ""));
  return fs.existsSync(file)
    ? fs.createReadStream(file).pipe(response)
    : response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(8737, "127.0.0.1", resolve));
drag(image);
const base = path.join(work, "Unblock.app");
fs.renameSync(APP, base);
/** Leaves `un` working and stops its kernel from starting. */
const breakKernel = (dist: string) => {
  const kernel = fs
    .globSync(path.join(dist, "*.js"))
    .filter((file) => fs.readFileSync(file, "utf8").includes("apps/cli/src/serve.ts\n"));
  assert.equal(kernel.length, 1, "One file of the bundle starts the kernel");
  const code = fs.readFileSync(kernel[0]!, "utf8");
  fs.writeFileSync(kernel[0]!, `throw new Error("this release is broken on purpose");\n${code}`);
};
const release = async (version: string, { broken = false, by = OURS } = {}) => {
  const folder = path.join(work, version);
  const app = path.join(folder, "Unblock.app");
  fs.mkdirSync(folder);
  sh("ditto", base, app);
  const tree = path.join(app, "Contents/Resources/app");
  const from = JSON.parse(fs.readFileSync(path.join(tree, "release.json"), "utf8")) as object;
  const updates = {
    api: "http://127.0.0.1:8737/api",
    files: "http://127.0.0.1:8737/files",
    sigstore: { mirror: sigstore.trust.mirror, root: "sigstore-root.json" },
  };
  fs.writeFileSync(path.join(tree, "release.json"), JSON.stringify({ ...from, version, updates }));
  fs.copyFileSync(sigstore.trust.root, path.join(tree, "sigstore-root.json"));
  if (broken) breakKernel(path.join(tree, "dist"));
  const at = path.join(files, `v${version}`);
  const name = `unblock-${version}-${TARGET}.dmg`;
  fs.mkdirSync(at, { recursive: true });
  // Compressing takes minutes on Intel, and the image under trial went through it already.
  sh("env", "DMG_FORMAT=UDRO", path.join(HERE, "package-mac.sh"), app, path.join(at, name));
  const sum = crypto
    .createHash("sha256")
    .update(fs.readFileSync(path.join(at, name)))
    .digest("hex");
  fs.writeFileSync(
    path.join(at, "provenance.sigstore.json"),
    JSON.stringify(await sigstore.attest({ [name]: sum }, by)),
  );
  fs.rmSync(folder, { recursive: true });
  return path.join(at, name);
};
const first = await release("0.1.0");
await release("0.2.0");
await release("0.3.0", { broken: true });
await release("0.4.0", { by: { ...OURS, repository: "someone/unblock" } });

drag(first);
fs.rmSync(path.join(HOME, ".un"), { recursive: true, force: true });
began = Date.now();
await open(async (call) => {
  await until("started its kernel", () => status().running);
  console.log(`Opened with its kernel in ${Date.now() - began} ms`);
  await setTimeout(3_000);
  await call("snap", { path: path.resolve(shots, "first.png") });
});
spawnSync("screencapture", ["-x", path.resolve(shots, "screen-first.png")]);
assert.equal(windows(), 1);
assert.deepEqual(status().extensions.failed, []);
assert.equal(fs.readlinkSync(path.join(HOME, ".local/bin/un")), UN);
passed("Opening the app started its kernel and put un in ~/.local/bin");

sh("open", "unblock://pair?probe=1");
await setTimeout(2_000);
assert.equal(windows(), 1);
spawnSync("screencapture", ["-x", path.resolve(shots, "screen-link.png")]);
passed("An unblock:// link went to the one window");

const scripted = path.join(EXTENSIONS, "scripted");
const fixture = path.join(FIXTURES, "scripted");
fs.cpSync(path.join(fixture, "src"), path.join(scripted, "src"), { recursive: true });
fs.copyFileSync(path.join(fixture, "extension.json"), path.join(scripted, "extension.json"));
await until("loaded the scripted agent", () => status().extensions.active.includes("scripted"));
const project = path.join(HOME, "Desktop", "try-mac");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "a"), "a\n");
commitAll(project);
await run("projects.add", { folder: project, title: "Try" });
const { threadId } = await run<{ threadId: string }>("threads.create", {
  folder: project,
  title: "Before the update",
  modelSelection: { instanceId: "scripted", model: "scripted-model" },
  accessMode: "full-access",
  workspace: { type: "folder" },
});
const command = await run<{ exitCode: number; output: string }>("terminal.run", {
  threadId,
  command: "ls ~/Desktop; (exit 7)",
});
assert.equal(command.exitCode, 7);
assert.match(command.output, /try-mac/);
passed("A thread's terminal ran a command in a folder on the Desktop");
await un("space", "create", "second");
await un("serve", "--detach", "--space", "second");

const settled = async () => {
  const state = await run<{ phase: string; error?: string }>("updater.check");
  return state.phase !== "preparing" && state.phase !== "checking" && state;
};
const report = path.join(STATE, "update.json");
const restart = async () => {
  const before = fs.statSync(report, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const from = Date.now();
  await run("updater.restart", { window: true });
  await quit();
  await until(
    "said how it went",
    () => (fs.statSync(report, { throwIfNoEntry: false })?.mtimeMs ?? 0) > before,
  );
  await until("started a kernel", () => status().running);
  console.log(`Switched in ${Date.now() - from} ms:`, fs.readFileSync(report, "utf8").trim());
  await until("opened the window again", () => windows() === 1);
  await setTimeout(3_000);
  spawnSync("screencapture", ["-x", path.resolve(shots, `screen-${status().version}.png`)]);
  sh("codesign", "--verify", "--deep", "--strict", APP);
};
const kept = async () =>
  (await un("run", "threads.get", "--input", JSON.stringify({ threadId }))).includes(
    "Before the update",
  );

const offer = async (version: string) => {
  offered = version;
  const found = await run<{ available?: { version: string } }>("updater.check");
  assert.equal(found.available?.version, version, JSON.stringify(found));
};

await offer("0.4.0");
await run("updater.prepare");
const refused = await until("refused it", async () => {
  const watch = `"${UN}" watch updater.state & p=$!; sleep 1; kill $p`;
  const { stdout } = await promisify(execFile)("sh", ["-c", watch], { env });
  return /"error":"([^"]*someone else built it[^"]*)"/.exec(stdout)?.[1];
});
passed(`A release of another repository was refused: ${refused}`);

await offer("0.2.0");
began = Date.now();
await run("updater.prepare");
assert.equal((await until("prepared the update", settled)).phase, "ready");
console.log(`Downloaded, checked and unpacked in ${Date.now() - began} ms`);
const { pid } = status("second");
await restart();
assert.equal(status().version, "0.2.0");
assert.equal(status("second").version, "0.2.0");
assert.notEqual(status("second").pid, pid);
await until("had the thread", kept);
assert.ok(fs.existsSync(path.join(STATE, "versions/0.1.0/Unblock.app")));
passed("Both spaces updated with their data, and the app before is kept outside");

await offer("0.3.0");
await run("updater.prepare");
assert.equal((await until("prepared the update", settled)).phase, "ready");
await restart();
assert.equal(status().version, "0.2.0");
assert.equal(status("second").version, "0.2.0");
await until("had the thread", kept);
const { failed } = await until("said why", async () => {
  const state = await run<{ failed?: { reason: string } }>("updater.check");
  return state.failed && state;
});
assert.match(failed?.reason ?? "", /this release is broken on purpose/);
passed(`The broken one went back with the data: ${failed?.reason}`);

// The extension that tries every way out of the sandbox, added from Git through a stand-in for ssh.
const outside = path.join(work, "outside");
const source = path.join(work, "greet");
fs.mkdirSync(outside);
fs.mkdirSync(path.join(source, "src"), { recursive: true });
fs.writeFileSync(path.join(outside, "secret"), "private");
fs.writeFileSync(path.join(source, "extension.json"), '{"name":"Greet","version":"0.1.0"}\n');
fs.writeFileSync(
  path.join(source, "src/index.ts"),
  fs
    .readFileSync(path.join(FIXTURES, "escapes/index.ts"), "utf8")
    .replace("@marker@", `${outside}/marker`),
);
commitAll(source);
sh("git", "clone", "--quiet", "--bare", source, path.join(work, "ana/greet.git"));
const ssh = path.join(work, "ssh");
fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\ncd "${work}" && exec sh -c "$last"\n`, {
  mode: 0o755,
});
sh("git", "config", "--global", "core.sshCommand", ssh);
await run("extensions.import", { source: "git@example.com:ana/greet.git" });
const enabled = await run<{ isolation?: string }>("extensions.setEnabled", {
  id: "greet",
  enabled: true,
});
assert.equal(enabled.isolation, "system", JSON.stringify(enabled));
assert.equal(await until("used its own data", () => run<string>("greet.data")), "kept");
const attempts = await run<Record<string, string>>("greet.escape", {
  secret: path.join(outside, "secret"),
  outside,
  temporary: [path.join(os.tmpdir(), "try-mac-temporary")],
  app: "/System/Applications/Calculator.app",
  port: 8737,
  socket: (JSON.parse(await un("serve", "--ensure")) as { socket: string }).socket,
  pid: status().pid,
});
assert.ok(Object.keys(attempts).length > 20);
assert.deepEqual(
  Object.entries(attempts).filter(([, how]) => how === "escaped"),
  [],
);
assert.deepEqual(fs.readdirSync(outside), ["secret"]);
passed(
  `An extension from Git tried ${Object.keys(attempts).length} ways out of macOS's sandbox, and none worked`,
);

await quit();
await un("uninstall");
for (const gone of [APP, STATE, path.join(HOME, ".local/bin/un")])
  assert.ok(!fs.lstatSync(gone, { throwIfNoEntry: false }), gone);
assert.ok(fs.existsSync(path.join(HOME, ".un/spaces/default/data.db")));
passed("Uninstalled, with the data kept");
await sigstore.close();
server.close();
