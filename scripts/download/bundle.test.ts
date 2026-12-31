import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { bundle } from "./bundle.ts";

const REPO = path.join(import.meta.dirname, "../..");
const FIXTURES = path.join(REPO, "apps/cli/test/fixtures");
const SCRATCH = path.join(REPO, ".scratch", "tmp");
const { UNBLOCK_SPACE: _space, ...inherited } = process.env;

let folder: string;
let home: string;
let chunks: Awaited<ReturnType<typeof bundle>>;

const un = (...args: ReadonlyArray<string>) => {
  const ran = spawnSync(process.execPath, [path.join(folder, "dist/main.js"), ...args], {
    env: {
      ...inherited,
      PATH: [
        ...["fake-claude", "fake-codex", "fake-tailscale", "fake-acp", "fake-gh"].map((fake) =>
          path.join(FIXTURES, fake),
        ),
        process.env.PATH,
      ].join(path.delimiter),
      FAKE_CLAUDE_STATE: path.join(folder, "fake-claude"),
      CLAUDE_CONFIG_DIR: path.join(folder, "claude"),
      FAKE_CODEX_STATE: path.join(folder, "fake-codex"),
      CODEX_HOME: path.join(folder, "codex"),
      FAKE_ACP_STATE: path.join(folder, "fake-acp"),
      UNBLOCK_HOME: home,
      UNBLOCK_TEST_KERNEL: "1",
      UNBLOCK_MACHINE: "",
    },
    encoding: "utf8",
  });
  if (ran.status !== 0) throw new Error(`un ${args.join(" ")}: ${ran.stderr || ran.stdout}`);
  return ran.stdout;
};

beforeAll(async () => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  folder = fs.mkdtempSync(path.join(SCRATCH, "bundle-"));
  home = path.join(folder, "home");
  chunks = await bundle(REPO, path.join(folder, "dist"));
}, 60_000);

afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

it("runs a kernel with every built-in, whose modules extensions of a space share", () => {
  const extension = path.join(home, "spaces/default/extensions/hello");
  const shared = ["effect/Effect", "@unblock/sdk", "@unblock/extension-git/checkouts"];
  fs.mkdirSync(path.join(extension, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(extension, "src/index.ts"),
    `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import "@unblock/extension-git/checkouts";
const Shared = Command.make("hello.shared", {
  title: "Shared", access: "read", expose: ["cli"], input: Schema.Struct({}), output: Schema.Array(Schema.String),
});
export default Extension.make({
  activate: Command.handle(Shared, () => Effect.succeed(${JSON.stringify(shared)}.map((name) => import.meta.resolve(name)))),
});
`,
  );
  fs.writeFileSync(
    path.join(extension, "extension.json"),
    JSON.stringify({ name: "Hello", version: "0.1.0" }),
  );

  un("serve", "--detach");
  try {
    const { extensions } = JSON.parse(un("status", "--json"));
    const builtins = fs.globSync("extensions/*/extension.json", { cwd: REPO }).map(path.dirname);
    expect(extensions.failed).toEqual([]);
    expect(extensions.active.toSorted()).toEqual(
      ["hello", ...builtins.map((each) => path.basename(each))].toSorted(),
    );
    const dist = url.pathToFileURL(path.join(folder, "dist/")).href;
    for (const each of JSON.parse(un("run", "hello.shared"))) expect(each).toContain(dist);
  } finally {
    un("stop");
  }
}, 60_000);

it("loads every part, also what a kernel only needs later", () => {
  const sdk = path.join(
    REPO,
    "packages/orchestration/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
  );
  const program = /^(main|@unblock\.orchestration\.(bin|claude-history-worker))\.js$/;
  const parts = chunks.map(({ fileName }) => fileName).filter((name) => !program.test(name));
  const ran = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { registerHooks } from "node:module";
registerHooks({ resolve: (name, context, next) =>
  next(name === "@anthropic-ai/claude-agent-sdk" ? ${JSON.stringify(url.pathToFileURL(sdk).href)} : name, context) });
for (const part of ${JSON.stringify(parts)}) await import(${JSON.stringify(url.pathToFileURL(path.join(folder, "dist/")).href)} + part);
process.stdout.write("\\nloaded every part", () => process.exit(0));`,
    ],
    { env: { ...inherited, UNBLOCK_HOME: home }, encoding: "utf8" },
  );

  expect(ran.stderr).toBe("");
  expect(ran.stdout).toMatch(/\nloaded every part$/);
}, 60_000);

it("loads no extension for a command", () => {
  const named = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const has = (name: string, module: string) =>
    named.get(name)?.moduleIds.some((id) => id.startsWith(path.join(REPO, module))) ?? false;
  const loaded = new Set(
    chunks
      .filter(({ fileName }) => has(fileName, "apps/cli/src/cli.ts"))
      .map(({ fileName }) => fileName),
  );
  for (const name of loaded) for (const next of named.get(name)?.imports ?? []) loaded.add(next);

  expect(loaded.size).toBeGreaterThan(1);
  expect([...loaded].filter((name) => has(name, "extensions/threads/src/index.ts"))).toEqual([]);
});
