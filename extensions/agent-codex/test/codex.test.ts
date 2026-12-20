import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as ServerConfig from "@unblock/orchestration/config";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { ProviderInstanceId } from "@unblock/orchestration-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeCodexAuth } from "../src/auth.ts";
import {
  catalogModels,
  DEFAULT_IDENTITY,
  descriptorFor,
  probe,
  settingsFor,
  textGenerationFor,
} from "../src/codex.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const FAKE_CODEX = NodeURL.fileURLToPath(
  new URL("../../../apps/cli/test/fixtures/fake-codex/codex", import.meta.url),
);
const NODE_FOLDER = NodePath.dirname(process.execPath);

const made: Array<string> = [];
afterAll(() => {
  for (const folder of made) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const scratchFolder = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "agent-codex-"));
  made.push(folder);
  return folder;
};

/** Probes the fake codex, in a state made of the named flag files. */
const probeFake = (program: string, ...flags: ReadonlyArray<string>) => {
  const state = scratchFolder();
  for (const flag of flags) NodeFS.writeFileSync(NodePath.join(state, flag), "");
  return probe(settingsFor({ program, launchArguments: "", home: "" })).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {
      PATH: NODE_FOLDER,
      HOME: state,
      CODEX_HOME: NodePath.join(state, "home"),
      FAKE_CODEX_STATE: state,
    }),
    Effect.provideService(HostProcess.HomeDirectory, state),
    Effect.provide(NodeServices.layer),
  );
};

describe("the availability probe", () => {
  it.effect("says to install codex or set the program when it is not on PATH", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeFake("codex"));
      assert.strictEqual(descriptor.available, false);
      assert.strictEqual(
        descriptor.reason,
        "Codex (`codex`) is not on PATH. Install it, or set agent-codex.program to where it is.",
      );
      assert.deepStrictEqual(descriptor.models, catalogModels);
    }),
  );

  it.effect("says how to sign in when codex reports it is signed out", () =>
    Effect.gen(function* () {
      const probed = yield* probeFake(FAKE_CODEX, "signed-out");
      assert.strictEqual(
        probed.reason,
        `Codex is not signed in. Run \`${FAKE_CODEX} login\` in a terminal, then agent-codex.refresh.`,
      );
    }),
  );

  it.effect("says what failed when codex cannot run", () =>
    Effect.gen(function* () {
      const probed = yield* probeFake(FAKE_CODEX, "broken");
      assert.match(probed.reason ?? "", /^Codex app-server provider probe failed: /);
    }),
  );

  it("applies custom instance identity fields to the provider descriptor", () => {
    const descriptor = descriptorFor(
      { version: "0.200.0", installed: true, models: catalogModels },
      {
        id: Schema.decodeSync(ProviderInstanceId)("codex-work"),
        name: "Codex (Work)",
        accentColor: "green",
      },
    );
    assert.strictEqual(descriptor.id, "codex-work");
    assert.strictEqual(descriptor.driver, "codex");
    assert.strictEqual(descriptor.name, "Codex (Work)");
    assert.strictEqual(descriptor.accentColor, "green");
    assert.strictEqual(descriptor.available, true);
  });

  it.effect("expands a leading tilde in agent-codex.program when probing", () =>
    Effect.gen(function* () {
      const home = scratchFolder();
      const bin = NodePath.join(home, "bin");
      NodeFS.mkdirSync(bin, { recursive: true });
      const target = NodePath.join(bin, "my-codex");
      NodeFS.symlinkSync(FAKE_CODEX, target);
      const probed = yield* probe(
        settingsFor({ program: "~/bin/my-codex", launchArguments: "", home: "~/.codex-work" }),
      ).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {
          PATH: NODE_FOLDER,
          HOME: home,
          FAKE_CODEX_STATE: home,
        }),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provide(NodeServices.layer),
      );
      assert.strictEqual(probed.installed, true);
      assert.strictEqual(probed.version, "0.200.0");
      assert.strictEqual(probed.reason, undefined);
    }),
  );

  it.effect("omits usageLimits when codex is signed out", () =>
    Effect.gen(function* () {
      const probed = yield* probeFake(FAKE_CODEX, "signed-out");
      assert.strictEqual(probed.auth?.status, "unauthenticated");
      assert.strictEqual(probed.usageLimits, undefined);
    }),
  );
});

const writeEnvRecordingCodex = (folder: string, logPath: string) => {
  const script = NodePath.join(folder, "codex-spy");
  NodeFS.writeFileSync(
    script,
    `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const record = {
  args,
  codexHome: process.env.CODEX_HOME ?? null,
  codexApiKey: process.env.CODEX_API_KEY ?? null,
  openaiApiKey: process.env.OPENAI_API_KEY ?? null,
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? null,
  openaiOrg: process.env.OPENAI_ORGANIZATION ?? null,
  openaiProject: process.env.OPENAI_PROJECT ?? null,
  codexAccessToken: process.env.CODEX_ACCESS_TOKEN ?? null,
  chatgptBaseUrl: process.env.CHATGPT_BASE_URL ?? null,
  threadCredential: process.env.UNBLOCK_THREAD_CREDENTIAL ?? null,
};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(record) + "\\n");

if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.200.0\\n");
  process.exit(0);
}
if (process.env.CODEX_HOME && !fs.existsSync(process.env.CODEX_HOME)) {
  process.stderr.write(\`Error: CODEX_HOME points to "\${process.env.CODEX_HOME}", but that path does not exist\\n\`);
  process.exit(1);
}
if (args.includes("mcp")) {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (args[0] === "exec") {
  const output = args[args.indexOf("--output-last-message") + 1];
  process.stdin.resume();
  process.stdin.on("end", () => {
    fs.writeFileSync(output, JSON.stringify({ title: "Isolated Codex title" }));
    process.exit(0);
  });
} else if (args[0] === "app-server") {
  const codexHome = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/", ".codex");
  const authPath = path.join(codexHome, "auth.json");
  let buffered = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffered += chunk;
    let end;
    while ((end = buffered.indexOf("\\n")) !== -1) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex_cli_rs/0.200.0", codexHome, platformFamily: "unix", platformOs: "linux" } }) + "\\n");
      } else if (msg.method === "account/read") {
        const hasAuth = fs.existsSync(authPath);
        const account = hasAuth ? JSON.parse(fs.readFileSync(authPath, "utf8")) : null;
        process.stdout.write(JSON.stringify({ id: msg.id, result: { account, requiresOpenaiAuth: true } }) + "\\n");
      } else if (msg.method === "account/login/start") {
        fs.writeFileSync(authPath, JSON.stringify({ type: "apiKey" }));
        process.stdout.write(JSON.stringify({ id: msg.id, result: { type: "apiKey" } }) + "\\n");
      } else if (msg.method === "account/logout") {
        fs.rmSync(authPath, { force: true });
        process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
      } else if (msg.method === "model/list") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }) + "\\n");
      } else if (msg.method === "skills/list") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [] } }) + "\\n");
      } else if (msg.method === "config/read") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {}, origins: {} } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: msg.method } }) + "\\n");
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
`,
    { mode: 0o755 },
  );
  return script;
};

describe("account isolation for configured Codex homes", () => {
  it.effect(
    "scrubs ambient OpenAI/Codex credentials for configured homes across probe, auth, logout and text generation while preserving inherited defaults",
    () =>
      Effect.gen(function* () {
        const root = scratchFolder();
        const logPath = NodePath.join(root, "calls.jsonl");
        const spy = writeEnvRecordingCodex(root, logPath);
        const spaceAHome = NodePath.join(root, ".codex-space-a");
        const spaceBHome = NodePath.join(root, ".codex-space-b");
        const inheritedHome = NodePath.join(root, "ambient-codex");
        NodeFS.mkdirSync(spaceAHome, { recursive: true });
        NodeFS.mkdirSync(inheritedHome, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(spaceAHome, "auth.json"),
          JSON.stringify({ type: "chatgpt", email: "space-a@monodrive.invalid", planType: "pro" }),
        );
        NodeFS.writeFileSync(
          NodePath.join(spaceAHome, "models_cache.json"),
          JSON.stringify({ fetched_at: "2099-01-01T00:00:00.000Z" }),
        );
        NodeFS.writeFileSync(
          NodePath.join(inheritedHome, "auth.json"),
          JSON.stringify({ type: "apiKey" }),
        );

        const prevCodexApiKey = process.env.CODEX_API_KEY;
        const prevOpenaiApiKey = process.env.OPENAI_API_KEY;
        process.env.CODEX_API_KEY = "sk-process-env-leak";
        process.env.OPENAI_API_KEY = "sk-process-openai-leak";
        const ambientEnv: NodeJS.ProcessEnv = {
          PATH: NODE_FOLDER,
          HOME: root,
          CODEX_HOME: inheritedHome,
          CODEX_API_KEY: "sk-ambient-codex",
          OPENAI_API_KEY: "sk-ambient-openai",
          OPENAI_BASE_URL: "https://ambient.invalid/v1",
          OPENAI_ORGANIZATION: "org-ambient",
          OPENAI_PROJECT: "proj-ambient",
          CODEX_ACCESS_TOKEN: "tok-ambient",
          CHATGPT_BASE_URL: "https://chatgpt-ambient.invalid",
          UNBLOCK_THREAD_CREDENTIAL: "secret-thread-token",
        };
        const runWithAmbient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.scoped,
            Effect.provideService(HostProcess.Environment, ambientEnv),
            Effect.provideService(HostProcess.HomeDirectory, root),
            Effect.provide(ServerConfig.ServerConfig.layerTest(root, root)),
            Effect.provide(NodeServices.layer),
          );

        try {
          // 1. Existing configured home (space A): isolated from ambient credentials & process.env
          const probedA = yield* runWithAmbient(
            probe(settingsFor({ program: spy, launchArguments: "", home: "~/.codex-space-a" })),
          );
          assert.strictEqual(probedA.auth?.status, "authenticated");
          assert.strictEqual(probedA.auth?.email, "space-a@monodrive.invalid");

          // 2. Nonexistent configured home (space B): reports unauthenticated instead of crashing
          const probedB = yield* runWithAmbient(
            probe(settingsFor({ program: spy, launchArguments: "", home: "~/.codex-space-b" })),
          );
          assert.strictEqual(probedB.installed, true);
          assert.strictEqual(probedB.version, "0.200.0");
          assert.strictEqual(probedB.auth?.status, "unauthenticated");
          assert.strictEqual(probedB.usageLimits, undefined);
          assert.include(probedB.reason ?? "", `CODEX_HOME=${spaceBHome}`);
          assert.strictEqual(NodeFS.existsSync(spaceBHome), false);

          // 3. Auth on nonexistent space B home: logout succeeds cleanly, login creates dir & signs in isolated
          yield* runWithAmbient(
            Effect.gen(function* () {
              const authB = yield* makeCodexAuth({
                instanceId: DEFAULT_IDENTITY.id,
                getSettings: () =>
                  settingsFor({ program: spy, launchArguments: "", home: "~/.codex-space-b" }),
                onChanged: Effect.void,
              });
              const authBCanonical = yield* makeCodexAuth({
                instanceId: DEFAULT_IDENTITY.id,
                getSettings: () =>
                  settingsFor({
                    program: spy,
                    launchArguments: "",
                    home: `${spaceBHome}/`,
                  }),
                onChanged: Effect.void,
              });
              assert.strictEqual(authB.credentialBinding?.key, `codex:${spaceBHome}`);
              assert.strictEqual(
                authB.credentialBinding?.key,
                authBCanonical.credentialBinding?.key,
              );

              // Logout before folder exists succeeds without failing
              yield* authB.logout(Effect.void);

              // API-key sign-in creates space B folder and writes only to space B
              const started = yield* authB.start("local", Effect.void, "apiKey");
              const waiting = yield* Stream.runHead(
                authB
                  .subscribe("local")
                  .pipe(Stream.filter((s) => s.phase === "waiting" || s.phase === "failed")),
              );
              assert.strictEqual(waiting._tag, "Some");
              if (waiting._tag === "Some") {
                assert.strictEqual(waiting.value.phase, "waiting");
                if (waiting.value.interaction?.type === "credentials") {
                  yield* authB.respond!("local", {
                    instanceId: DEFAULT_IDENTITY.id,
                    flowId: started.flowId!,
                    interactionId: waiting.value.interaction.id,
                    response: { type: "credentials", values: { apiKey: "sk-space-b" } },
                  });
                }
              }
              const done = yield* Stream.runHead(
                authB
                  .subscribe("local")
                  .pipe(Stream.filter((s) => s.phase === "succeeded" || s.phase === "failed")),
              );
              assert.strictEqual(done._tag, "Some");
              if (done._tag === "Some") assert.strictEqual(done.value.phase, "succeeded");
              assert.strictEqual(NodeFS.existsSync(NodePath.join(spaceBHome, "auth.json")), true);

              // Logout removes only space B auth, leaving space A intact
              yield* authB.logout(Effect.void);
              assert.strictEqual(NodeFS.existsSync(NodePath.join(spaceBHome, "auth.json")), false);
              assert.strictEqual(NodeFS.existsSync(NodePath.join(spaceAHome, "auth.json")), true);
            }),
          );

          // 4. Text generation for configured home A scrubs ambient credentials
          yield* runWithAmbient(
            Effect.gen(function* () {
              const writer = yield* textGenerationFor(
                settingsFor({ program: spy, launchArguments: "", home: "~/.codex-space-a" }),
              );
              const title = yield* writer.generateThreadTitle({
                cwd: root,
                message: "hello",
              });
              assert.strictEqual(title.title, "Isolated Codex title");
            }),
          );

          const isolatedCalls = NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          assert.isAbove(isolatedCalls.length, 0);
          for (const call of isolatedCalls) {
            assert.oneOf(call.codexHome, [spaceAHome, spaceBHome]);
            assert.strictEqual(call.codexApiKey, null);
            assert.strictEqual(call.openaiApiKey, null);
            assert.strictEqual(call.openaiBaseUrl, null);
            assert.strictEqual(call.openaiOrg, null);
            assert.strictEqual(call.openaiProject, null);
            assert.strictEqual(call.codexAccessToken, null);
            assert.strictEqual(call.chatgptBaseUrl, null);
            assert.strictEqual(call.threadCredential, null);
          }

          // 5. Empty home (default): preserves intentional inherited env defaults
          NodeFS.rmSync(logPath, { force: true });
          const probedDefault = yield* runWithAmbient(
            probe(settingsFor({ program: spy, launchArguments: "", home: "" })),
          );
          assert.strictEqual(probedDefault.auth?.status, "authenticated");
          const defaultCalls = NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          assert.isAbove(defaultCalls.length, 0);
          assert.strictEqual(defaultCalls[0]!.codexHome, inheritedHome);
          assert.strictEqual(defaultCalls[0]!.codexApiKey, "sk-ambient-codex");
          assert.strictEqual(defaultCalls[0]!.openaiApiKey, "sk-ambient-openai");
          assert.strictEqual(defaultCalls[0]!.openaiBaseUrl, "https://ambient.invalid/v1");
          assert.strictEqual(defaultCalls[0]!.threadCredential, null);
        } finally {
          if (prevCodexApiKey === undefined) delete process.env.CODEX_API_KEY;
          else process.env.CODEX_API_KEY = prevCodexApiKey;
          if (prevOpenaiApiKey === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = prevOpenaiApiKey;
        }
      }),
  );

  it.effect(
    "matches default credentialBinding key to explicit same home for inherited CODEX_HOME and ~/.codex",
    () =>
      Effect.gen(function* () {
        const root = scratchFolder();
        const inheritedHome = NodePath.join(root, "ambient-codex");
        const defaultHome = NodePath.join(root, ".codex");

        const bindWith = (env: NodeJS.ProcessEnv, home: string) =>
          makeCodexAuth({
            instanceId: DEFAULT_IDENTITY.id,
            getSettings: () => settingsFor({ program: "codex", launchArguments: "", home }),
            onChanged: Effect.void,
          }).pipe(
            Effect.scoped,
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(HostProcess.HomeDirectory, root),
            Effect.provide(NodeServices.layer),
          );

        const inheritedEnv: NodeJS.ProcessEnv = {
          PATH: NODE_FOLDER,
          CODEX_HOME: `${inheritedHome}/`,
        };
        const defaultWithInherited = yield* bindWith(inheritedEnv, "");
        const explicitInherited = yield* bindWith(inheritedEnv, inheritedHome);
        assert.strictEqual(defaultWithInherited.credentialBinding?.key, `codex:${inheritedHome}`);
        assert.strictEqual(
          defaultWithInherited.credentialBinding?.key,
          explicitInherited.credentialBinding?.key,
        );

        const plainEnv: NodeJS.ProcessEnv = { PATH: NODE_FOLDER };
        const defaultWithoutInherited = yield* bindWith(plainEnv, "");
        const explicitDefault = yield* bindWith(plainEnv, "~/.codex");
        const explicitDefaultAbs = yield* bindWith(plainEnv, `${defaultHome}/`);
        assert.strictEqual(defaultWithoutInherited.credentialBinding?.key, `codex:${defaultHome}`);
        assert.strictEqual(
          defaultWithoutInherited.credentialBinding?.key,
          explicitDefault.credentialBinding?.key,
        );
        assert.strictEqual(
          defaultWithoutInherited.credentialBinding?.key,
          explicitDefaultAbs.credentialBinding?.key,
        );
      }),
  );
});
