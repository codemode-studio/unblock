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

import { makeClaudeAuth } from "../src/auth.ts";
import {
  DEFAULT_IDENTITY,
  descriptorFor,
  probe,
  settingsFor,
  textGenerationFor,
} from "../src/claude.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

const defaults = { program: "claude", launchArguments: "", home: "" };
const made: Array<string> = [];
afterAll(() => {
  for (const folder of made) NodeFS.rmSync(folder, { recursive: true, force: true });
});

/** A folder holding a `claude` that answers `--version` and `auth status` as the script says. */
const fakePath = (script?: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "agent-claude-"));
  made.push(folder);
  if (script !== undefined) {
    NodeFS.writeFileSync(NodePath.join(folder, "claude"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  }
  return folder;
};

const probeOn = (folder: string) =>
  probe(settingsFor(defaults)).pipe(
    Effect.provideService(HostProcess.Environment, { PATH: folder }),
    Effect.provideService(HostProcess.HomeDirectory, folder),
    Effect.provide(NodeServices.layer),
  );

describe("agent-claude settings", () => {
  it("carry the program, home folder and launch arguments a person chose", () => {
    const settings = settingsFor({
      program: " /opt/claude/bin/claude ",
      launchArguments: "--chrome",
      home: "~/.claude-work",
    });
    assert.deepStrictEqual(
      { binaryPath: settings.binaryPath, homePath: settings.homePath, args: settings.launchArgs },
      { binaryPath: "/opt/claude/bin/claude", homePath: "~/.claude-work", args: "--chrome" },
    );
  });

  it("applies custom instance identity fields to the provider descriptor", () => {
    const descriptor = descriptorFor(
      { version: "2.1.337", installed: true },
      {
        id: Schema.decodeSync(ProviderInstanceId)("claude-work"),
        name: "Claude (Work)",
        accentColor: "blue",
      },
    );
    assert.strictEqual(descriptor.id, "claude-work");
    assert.strictEqual(descriptor.driver, "claudeAgent");
    assert.strictEqual(descriptor.name, "Claude (Work)");
    assert.strictEqual(descriptor.accentColor, "blue");
    assert.strictEqual(descriptor.available, true);
  });
});

describe("the availability probe", () => {
  it.effect("says to install claude or set the program when it is not on PATH", () =>
    Effect.gen(function* () {
      const descriptor = descriptorFor(yield* probeOn(fakePath()));
      assert.strictEqual(descriptor.available, false);
      assert.strictEqual(
        descriptor.reason,
        "Claude Code (`claude`) is not on PATH. Install it, or set agent-claude.program to where it is.",
      );
    }),
  );

  it.effect("says how claude failed when it cannot run", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(fakePath(`echo "libc not found" >&2; exit 127`));
      assert.deepStrictEqual(probed, {
        version: null,
        installed: true,
        reason: "claude --version failed with exit code 127: libc not found",
      });
    }),
  );

  it.effect("names the account claude is signed in with", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(
        fakePath(`case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": true, "email": "me@monodrive.invalid", "subscriptionType": "max"}' ;;
esac`),
      );
      const { readUsageLimits, ...known } = probed;
      assert.isDefined(readUsageLimits);
      assert.deepStrictEqual(known, {
        version: "2.1.337",
        installed: true,
        auth: { status: "authenticated", label: "Claude Max", email: "me@monodrive.invalid" },
      });
    }),
  );

  it.effect("says how to sign in when claude reports it is signed out", () =>
    Effect.gen(function* () {
      const probed = yield* probeOn(
        fakePath(`case "$1" in
  --version) echo "2.1.337 (Claude Code)" ;;
  auth) echo '{"loggedIn": false}'; exit 1 ;;
esac`),
      );
      assert.deepStrictEqual(probed, {
        version: "2.1.337",
        installed: true,
        auth: { status: "unauthenticated" },
        reason:
          "Claude Code is not signed in. Run `claude auth login` in a terminal, then agent-claude.refresh.",
      });
    }),
  );

  it.effect("expands a leading tilde in agent-claude.program when probing", () =>
    Effect.gen(function* () {
      const home = fakePath();
      const bin = NodePath.join(home, "bin");
      NodeFS.mkdirSync(bin, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(bin, "my-claude"),
        `#!/bin/sh
case "$1" in
  --version) echo "2.1.400 (Claude Code)" ;;
  auth) echo '{"loggedIn": true, "email": "tilde@monodrive.invalid", "subscriptionType": "pro"}' ;;
esac
`,
        { mode: 0o755 },
      );
      const probed = yield* probe(
        settingsFor({ program: "~/bin/my-claude", launchArguments: "", home: "" }),
      ).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provide(NodeServices.layer),
      );
      const { readUsageLimits, ...known } = probed;
      assert.isDefined(readUsageLimits);
      assert.deepStrictEqual(known, {
        version: "2.1.400",
        installed: true,
        auth: { status: "authenticated", label: "Claude Pro", email: "tilde@monodrive.invalid" },
      });
    }),
  );
});

const writeEnvRecordingClaude = (folder: string, logPath: string) => {
  const script = NodePath.join(folder, "claude-spy");
  NodeFS.writeFileSync(
    script,
    `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const record = {
  args,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? null,
  anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
  claudeOauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  useBedrock: process.env.CLAUDE_CODE_USE_BEDROCK ?? null,
  useVertex: process.env.CLAUDE_CODE_USE_VERTEX ?? null,
  useFoundry: process.env.CLAUDE_CODE_USE_FOUNDRY ?? null,
  orgUuid: process.env.CLAUDE_CODE_ORGANIZATION_UUID ?? null,
  accountUuid: process.env.CLAUDE_CODE_ACCOUNT_UUID ?? null,
  threadCredential: process.env.UNBLOCK_THREAD_CREDENTIAL ?? null,
};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(record) + "\\n");

const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || "", ".claude");
const credPath = path.join(configDir, ".credentials.json");

if (args[0] === "--version") {
  process.stdout.write("2.1.400 (Claude Code)\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  if (process.env.ANTHROPIC_API_KEY) {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key" }) + "\\n");
    process.exit(0);
  }
  if (process.env.CLAUDE_CODE_USE_BEDROCK || process.env.CLAUDE_CODE_USE_VERTEX || process.env.CLAUDE_CODE_USE_FOUNDRY) {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "third_party" }) + "\\n");
    process.exit(0);
  }
  if (fs.existsSync(credPath)) {
    const data = JSON.parse(fs.readFileSync(credPath, "utf8"));
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: data.email, subscriptionType: "pro" }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: "none" }) + "\\n");
  process.exit(1);
}
if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("https://claude.ai/oauth/authorize?state=space-b\\n");
  process.stdin.setEncoding("utf8");
  process.stdin.once("data", () => {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(credPath, JSON.stringify({ email: "space-b@monodrive.invalid" }));
    process.exit(0);
  });
} else if (args[0] === "auth" && args[1] === "logout") {
  fs.rmSync(credPath, { force: true });
  process.exit(0);
} else if (args[0] === "-p") {
  process.stdin.resume();
  process.stdin.on("end", () => {
    process.stdout.write(JSON.stringify({ structured_output: { title: "Isolated Claude title" } }) + "\\n");
    process.exit(0);
  });
}
`,
    { mode: 0o755 },
  );
  return script;
};

describe("account isolation for configured Claude homes", () => {
  it.effect(
    "scrubs ambient Anthropic/Claude credentials for configured homes across probe, auth, logout and text generation while preserving inherited defaults",
    () =>
      Effect.gen(function* () {
        const root = fakePath();
        const logPath = NodePath.join(root, "calls.jsonl");
        const spy = writeEnvRecordingClaude(root, logPath);
        const spaceAHome = NodePath.join(root, ".claude-space-a");
        const spaceBHome = NodePath.join(root, ".claude-space-b");
        const inheritedHome = NodePath.join(root, "ambient-claude");
        NodeFS.mkdirSync(spaceAHome, { recursive: true });
        NodeFS.mkdirSync(inheritedHome, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(spaceAHome, ".credentials.json"),
          JSON.stringify({ email: "space-a@monodrive.invalid" }),
        );

        const ambientEnv: NodeJS.ProcessEnv = {
          PATH: NodePath.dirname(process.execPath),
          HOME: root,
          CLAUDE_CONFIG_DIR: inheritedHome,
          ANTHROPIC_API_KEY: "sk-ant-ambient",
          ANTHROPIC_AUTH_TOKEN: "tok-ambient",
          CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ambient",
          ANTHROPIC_BASE_URL: "https://ambient.invalid",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLAUDE_CODE_USE_VERTEX: "1",
          CLAUDE_CODE_USE_FOUNDRY: "1",
          CLAUDE_CODE_ORGANIZATION_UUID: "00000000-0000-0000-0000-000000000001",
          CLAUDE_CODE_ACCOUNT_UUID: "00000000-0000-0000-0000-000000000002",
          UNBLOCK_THREAD_CREDENTIAL: "secret-thread-token",
        };
        const runWithAmbient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.scoped,
            Effect.provideService(HostProcess.Environment, ambientEnv),
            Effect.provideService(HostProcess.HomeDirectory, root),
            Effect.provideService(HostProcess.Platform, process.platform),
            Effect.provide(ServerConfig.ServerConfig.layerTest(root, root)),
            Effect.provide(NodeServices.layer),
          );

        // 1. Existing configured home (space A) reads its own login, not ambient API key
        const probedA = yield* runWithAmbient(
          probe(settingsFor({ program: spy, launchArguments: "", home: "~/.claude-space-a" })),
        );
        assert.deepStrictEqual(probedA.auth, {
          status: "authenticated",
          label: "Claude Pro",
          email: "space-a@monodrive.invalid",
        });

        // 2. Empty configured home (space B) reports signed out instead of falling through to ambient API key/Bedrock
        const probedB = yield* runWithAmbient(
          probe(settingsFor({ program: spy, launchArguments: "", home: "~/.claude-space-b" })),
        );
        assert.deepStrictEqual(probedB.auth, { status: "unauthenticated" });
        assert.include(probedB.reason ?? "", `CLAUDE_CONFIG_DIR=${spaceBHome}`);

        // 3. Auth login & logout on space B stay isolated from space A and ambient credentials
        yield* runWithAmbient(
          Effect.gen(function* () {
            const authB = yield* makeClaudeAuth({
              instanceId: DEFAULT_IDENTITY.id,
              getSettings: () =>
                settingsFor({ program: spy, launchArguments: "", home: "~/.claude-space-b" }),
              onChanged: Effect.void,
            });
            const authBCanonical = yield* makeClaudeAuth({
              instanceId: DEFAULT_IDENTITY.id,
              getSettings: () =>
                settingsFor({ program: spy, launchArguments: "", home: `${spaceBHome}/` }),
              onChanged: Effect.void,
            });
            assert.strictEqual(authB.credentialBinding?.key, `claude:${spaceBHome}`);
            assert.strictEqual(authB.credentialBinding?.key, authBCanonical.credentialBinding?.key);

            const started = yield* authB.start(
              "local",
              Effect.void,
              "claudeai",
              undefined,
              "client",
            );
            const waiting = yield* Stream.runHead(
              authB
                .subscribe("local")
                .pipe(Stream.filter((s) => s.phase === "waiting" || s.phase === "failed")),
            );
            assert.strictEqual(waiting._tag, "Some");
            if (waiting._tag === "Some") {
              assert.strictEqual(waiting.value.phase, "waiting");
              yield* authB.complete("local", {
                flowId: started.flowId!,
                callbackUrl: "auth-code-space-b",
              });
            }
            const done = yield* Stream.runHead(
              authB
                .subscribe("local")
                .pipe(Stream.filter((s) => s.phase === "succeeded" || s.phase === "failed")),
            );
            assert.strictEqual(done._tag, "Some");
            if (done._tag === "Some") assert.strictEqual(done.value.phase, "succeeded");
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(spaceBHome, ".credentials.json")),
              true,
            );

            yield* authB.logout(Effect.void);
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(spaceBHome, ".credentials.json")),
              false,
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(spaceAHome, ".credentials.json")),
              true,
            );
          }),
        );

        // 4. Text generation for configured home A scrubs ambient credentials
        yield* runWithAmbient(
          Effect.gen(function* () {
            const writer = yield* textGenerationFor(
              settingsFor({ program: spy, launchArguments: "", home: "~/.claude-space-a" }),
            );
            const title = yield* writer.generateThreadTitle({
              cwd: root,
              message: "hello",
            });
            assert.strictEqual(title.title, "Isolated Claude title");
          }),
        );

        const isolatedCalls = NodeFS.readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.isAbove(isolatedCalls.length, 0);
        for (const call of isolatedCalls) {
          assert.oneOf(call.claudeConfigDir, [spaceAHome, spaceBHome]);
          assert.strictEqual(call.anthropicApiKey, null);
          assert.strictEqual(call.anthropicAuthToken, null);
          assert.strictEqual(call.claudeOauthToken, null);
          assert.strictEqual(call.anthropicBaseUrl, null);
          assert.strictEqual(call.useBedrock, null);
          assert.strictEqual(call.useVertex, null);
          assert.strictEqual(call.useFoundry, null);
          assert.strictEqual(call.orgUuid, null);
          assert.strictEqual(call.accountUuid, null);
          assert.strictEqual(call.threadCredential, null);
        }

        // 5. Empty home (default) preserves intentional inherited defaults
        NodeFS.rmSync(logPath, { force: true });
        const probedDefault = yield* runWithAmbient(
          probe(settingsFor({ program: spy, launchArguments: "", home: "" })),
        );
        assert.deepStrictEqual(probedDefault.auth, {
          status: "authenticated",
          label: "Claude API Key",
        });
        const defaultCalls = NodeFS.readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.isAbove(defaultCalls.length, 0);
        assert.strictEqual(defaultCalls[0]!.claudeConfigDir, inheritedHome);
        assert.strictEqual(defaultCalls[0]!.anthropicApiKey, "sk-ant-ambient");
        assert.strictEqual(defaultCalls[0]!.anthropicBaseUrl, "https://ambient.invalid");
        assert.strictEqual(defaultCalls[0]!.useBedrock, "1");
        assert.strictEqual(defaultCalls[0]!.threadCredential, null);
      }),
  );

  it.effect(
    "matches default credentialBinding key to explicit same home for inherited CLAUDE_CONFIG_DIR and ~/.claude",
    () =>
      Effect.gen(function* () {
        const root = fakePath();
        const inheritedHome = NodePath.join(root, "ambient-claude");
        const defaultHome = NodePath.join(root, ".claude");

        const bindWith = (env: NodeJS.ProcessEnv, home: string) =>
          makeClaudeAuth({
            instanceId: DEFAULT_IDENTITY.id,
            getSettings: () => settingsFor({ program: "claude", launchArguments: "", home }),
            onChanged: Effect.void,
          }).pipe(
            Effect.scoped,
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(HostProcess.HomeDirectory, root),
            Effect.provideService(HostProcess.Platform, process.platform),
            Effect.provide(NodeServices.layer),
          );

        const inheritedEnv: NodeJS.ProcessEnv = {
          PATH: NodePath.dirname(process.execPath),
          CLAUDE_CONFIG_DIR: `${inheritedHome}/`,
        };
        const defaultWithInherited = yield* bindWith(inheritedEnv, "");
        const explicitInherited = yield* bindWith(inheritedEnv, inheritedHome);
        assert.strictEqual(defaultWithInherited.credentialBinding?.key, `claude:${inheritedHome}`);
        assert.strictEqual(
          defaultWithInherited.credentialBinding?.key,
          explicitInherited.credentialBinding?.key,
        );

        const plainEnv: NodeJS.ProcessEnv = { PATH: NodePath.dirname(process.execPath) };
        const defaultWithoutInherited = yield* bindWith(plainEnv, "");
        const explicitDefault = yield* bindWith(plainEnv, "~/.claude");
        const explicitDefaultAbs = yield* bindWith(plainEnv, `${defaultHome}/`);
        assert.strictEqual(defaultWithoutInherited.credentialBinding?.key, `claude:${defaultHome}`);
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
