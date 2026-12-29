// Uses an installed Unblock on a system without developer tools, on the Node it brought. try.sh runs
// it on Linux and try-mac.ts on macOS.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";

const home = os.homedir();
const mac = process.platform === "darwin";
const app = "/Applications/Unblock.app";
const installed = mac
  ? path.join(home, "Library/Application Support/Unblock")
  : path.join(home, ".local/share/unblock");
const tree = mac ? path.join(app, "Contents/Resources/app") : path.join(installed, "app/current");
const un = mac ? path.join(app, "Contents/MacOS/un") : path.join(home, ".local/bin/un");
const agents = path.join(home, "agents");
fs.mkdirSync(agents);
fs.writeFileSync(
  path.join(agents, "claude"),
  `#!/bin/sh
case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"apiKey"}' ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o755 },
);
const env = {
  ...process.env,
  ...(mac ? {} : { XDG_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "run-")) }),
  PATH: `${agents}:${process.env.PATH}`,
};
const call = (args, more = {}) => {
  const ran = spawnSync(un, args, { encoding: "utf8", env: { ...env, ...more } });
  if (ran.status !== 0) throw new Error(`un ${args.join(" ")}: ${ran.stderr || ran.stdout}`);
  return ran.stdout.trim();
};
const run = (id, input = {}) => JSON.parse(call(["run", id, "--input", JSON.stringify(input)]));
const until = async (what, probe) => {
  for (let tries = 0; tries < 150; tries++) {
    const found = probe();
    if (found) return found;
    await setTimeout(200);
  }
  throw new Error(`Never ${what}`);
};
const claude = () => run("agent-claude.refresh");
const passed = (what) => console.log("PASS", what);

// macOS has a cc of its own that offers to install one.
for (const tool of ["node", "npm", "cargo", ...(mac ? [] : ["cc"])]) {
  assert.notEqual(spawnSync("sh", ["-c", `command -v ${tool}`]).status, 0, `${tool} is here`);
}

const server = path.join(tree, "server.tar.gz");
const release = JSON.parse(fs.readFileSync(path.join(tree, "release.json"), "utf8"));
assert.equal(
  createHash("sha256").update(fs.readFileSync(server)).digest("hex"),
  release.serverSha256,
);
const files = spawnSync("tar", ["-tzf", server], { encoding: "utf8" });
assert.equal(files.status, 0, files.stderr);
const entries = files.stdout.split("\n");
for (const file of [
  "apps/cli/src/main.ts",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "extensions/ssh/remote/provision.sh",
]) {
  assert.ok(entries.includes(file), file);
}
assert.doesNotMatch(files.stdout, /^(bin\/|release\.json|.*\bnode_modules\/)/m);
passed("The server archive matches the release and contains portable sources and lockfiles");

const began = Date.now();
call(["serve", "--detach"], { npm_config_registry: "http://127.0.0.1:9" });
console.log(`First start in ${Date.now() - began} ms`);
const { extensions, version } = JSON.parse(call(["status", "--json"]));
assert.deepEqual(extensions.failed, []);
assert.ok(extensions.active.length > 25);
assert.ok(run("themes.list").length > 0);
passed(`Unblock ${version} started with every built-in`);

if (!mac) {
  const entry = path.join(home, ".local/share/applications/studio.codemode.unblock.desktop");
  const [, icon] = /^Icon=(.*)$/m.exec(fs.readFileSync(entry, "utf8"));
  assert.ok(fs.statSync(icon).size > 0);
  passed("The app launcher has its icon");
}

const bridge = spawnSync(un, ["acp-mcp-bridge"], { encoding: "utf8", env, input: "" });
assert.match(bridge.stderr + bridge.stdout, /requires UNBLOCK_ACP_MCP_ENDPOINT/);
passed("Agents that speak ACP can reach Unblock's tools");

const without = claude();
assert.equal(without.available, false);
assert.match(
  without.reason,
  /Claude Agent SDK, which Unblock downloads from npm once.*Connect to the internet/,
);
passed(`Without internet Claude Code says: ${without.reason}`);

const { path: folder } = run("extensions.create", { id: "hello", name: "Hello" });
const entry = path.join(folder, "src/index.ts");
const builtins = path.join(tree, "extensions");
const offers = fs
  .globSync("*/extension.json", { cwd: builtins })
  .flatMap(
    (manifest) => JSON.parse(fs.readFileSync(path.join(builtins, manifest), "utf8")).offers ?? [],
  );
// The last one's types come from Claude's SDK, which a download doesn't have.
const offered = [
  ...offers.filter((module) => module.split("/").length > 2),
  "@unblock/orchestration/provider/ClaudeModelCatalog",
];
const source = (
  body,
) => `${offered.map((module, index) => `import * as Offered${index} from "${module}";`).join("\n")}
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
const Hello = Command.make("hello.offers", { title: "Offers", access: "read", expose: ["cli"], input: Schema.Struct({}), output: Schema.Number });
export default Extension.make({ activate: Command.handle(Hello, () => Effect.succeed(${body})) });
`;
const all = `[${offered.map((_, index) => `Offered${index}`).join(", ")}].length`;
fs.writeFileSync(entry, source(`"text"`));
assert.match(JSON.stringify(run("extensions.check", { id: "hello" }).problems), /not assignable/);
fs.writeFileSync(entry, source(all));
assert.deepEqual(run("extensions.check", { id: "hello" }).problems, []);
await until("loaded the extension", () => {
  const ran = spawnSync(un, ["run", "hello.offers"], { encoding: "utf8", env });
  return ran.status === 0 && Number(ran.stdout) === offered.length;
});
passed(`A space extension type-checked and ran on all ${offered.length} modules built-ins offer`);

call(["stop"]);
call(["serve", "--detach"]);
const ready = await until("got the Claude Agent SDK", () => {
  const found = claude();
  return found.available && found;
});
assert.equal(ready.reason, undefined);
const kept = path.join(home, ".un/cache/claude-agent-sdk");
assert.equal(fs.readdirSync(kept).length, 1);
call(["stop"]);
call(["serve", "--detach"], { npm_config_registry: "http://127.0.0.1:9" });
await until("used the kept SDK", () => claude().available);
passed("Claude Code came up once npm answered, and again without it");

call(["uninstall"]);
assert.ok(!fs.existsSync(installed));
assert.ok(!fs.existsSync(un));
assert.ok(fs.existsSync(path.join(home, ".un/spaces/default/data.db")));
passed("Uninstalled, with the data kept");
