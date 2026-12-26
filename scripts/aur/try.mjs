// Moves a person from the install script's copy to the package, upgrades it under a running kernel and
// removes it. try.sh runs it in a container.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";

const home = os.homedir();
const own = path.join(home, ".local/bin/un");
const ownEntry = path.join(home, ".local/share/applications/studio.codemode.unblock.desktop");
const [, NAME] = /^pkgname=(.*)$/m.exec(fs.readFileSync(path.join(home, "first/PKGBUILD"), "utf8"));
const env = {
  ...process.env,
  XDG_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "run-")),
  PATH: `${path.dirname(own)}:/usr/bin`,
};
const ran = (command, args, more = {}) => {
  const { status, stdout, stderr } = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...env, ...more },
  });
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
};
const did = (command, args, more) => {
  const { status, stdout, stderr } = ran(command, args, more);
  if (status !== 0) throw new Error(`${command} ${args.join(" ")}: ${stderr || stdout}`);
  return `${stdout}\n${stderr}`.trim();
};
const answer = (...args) => {
  const { status, stdout, stderr } = ran("un", args);
  if (status !== 0) throw new Error(`un ${args.join(" ")}: ${stderr || stdout}`);
  return JSON.parse(stdout);
};
const run = (id, input = {}) => answer("run", id, "--input", JSON.stringify(input));
const status = () => answer("status", "--json");
const refusal = (command, ...args) => {
  const { status: code, stderr } = ran(command, args);
  assert.notEqual(code, 0, `${args.join(" ")} was not refused`);
  return stderr;
};
const until = async (what, probe) => {
  for (let tries = 0; tries < 200; tries++) {
    const found = probe();
    if (found) return found;
    await setTimeout(200);
  }
  throw new Error(`Never ${what}`);
};
const passed = (what) => console.log("PASS", what);
const packageIn = (folder) =>
  path.join(home, folder, fs.globSync("*.pkg.tar", { cwd: path.join(home, folder) })[0]);
const pacman = (...args) => did("sudo", ["pacman", "--noconfirm", ...args]);
const released = () => JSON.parse(fs.readFileSync("/usr/lib/unblock/release.json", "utf8")).version;

assert.equal(did("sh", ["-c", "command -v un"]), own);
did("un", ["serve", "--detach"]);
run("settings.set", { id: "settings.developerTools", value: true });
const said = pacman("-U", packageIn("first"));
assert.match(
  said,
  /ana already has Unblock from its install script[^]*~\/\.local\/bin\/un uninstall/,
);
passed("Installing it says who still has the install script's copy, and how to move over");

assert.match(
  refusal("sh", "/scripts/download/install.sh"),
  new RegExp(`${NAME} is already installed`),
);
passed("The install script refuses to hide the package");

did("un", ["uninstall"]);
assert.ok(!fs.existsSync(ownEntry));
assert.equal(did("sh", ["-c", "command -v un unblock"]), "/usr/bin/un\n/usr/bin/unblock");
did("desktop-file-validate", ["/usr/share/applications/studio.codemode.unblock.desktop"]);
assert.ok(fs.statSync("/usr/share/pixmaps/studio.codemode.unblock.png").size > 0);

// A terminal inside the other copy would still hand down its variables.
did("un", ["serve", "--detach"], {
  UNBLOCK_INSTALL: "/nowhere",
  UNBLOCK_STABLE_CHECKOUT: "/nowhere",
});
const first = status();
assert.deepEqual(first.extensions.failed, []);
assert.equal(first.version, released());
assert.equal(run("settings.get", { id: "settings.developerTools" }).value, true);
passed("After un uninstall the package runs on the same data, with one launcher entry");

const checked = run("updater.check");
assert.equal(checked.phase, "unsupported");
assert.equal(checked.package, NAME);
assert.equal(checked.current.version, first.version);
for (const id of ["updater.prepare", "updater.restart"]) {
  assert.ok(refusal("un", "run", id).includes(checked.reason));
}
assert.match(refusal("un", "uninstall"), new RegExp(`package ${NAME}.*package manager`));
passed(`The updater says: ${checked.reason}`);

const extensions = run("extensions.list");
pacman("-U", packageIn("later"));
const later = released();
assert.notEqual(later, first.version);
const ready = run("updater.check");
assert.equal(ready.phase, "ready");
assert.equal(ready.available.version, later);
assert.equal(ready.current.version, first.version);
assert.equal(status().pid, first.pid);
assert.deepEqual(run("extensions.list"), extensions);
passed(`Upgrading left the kernel on ${first.version} alone, and it offers ${later}`);

run("updater.restart");
const now = await until("restarted", () => {
  const { status: code, stdout } = ran("un", ["status", "--json"]);
  const found = code === 0 && JSON.parse(stdout);
  return found && found.pid !== first.pid && found;
});
assert.equal(now.version, later);
assert.deepEqual(now.extensions.failed, []);
assert.equal(run("extensions.list").find(({ id }) => id === "tailscale").name, "Later");
assert.equal(run("updater.check").phase, "unsupported");
assert.equal(run("settings.get", { id: "settings.developerTools" }).value, true);
passed(`Restarting moved it to ${later} with its data`);

did("un", ["stop"]);
pacman("-R", NAME);
assert.ok(!fs.existsSync("/usr/lib/unblock"));
assert.ok(!fs.existsSync("/usr/bin/un"));
assert.ok(fs.existsSync(path.join(home, ".un/spaces/default/data.db")));
passed("Removed, with the data kept");
