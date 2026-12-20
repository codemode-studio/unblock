import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { grokSignInUrl, makeGrokAuth } from "../src/auth.ts";
import {
  classifyGrokPromptFailure,
  descriptorFor,
  INSTANCE,
  parseGrokModelsOutput,
  parseGrokUsageOutput,
  probe,
} from "../src/grok.ts";

const runProbe = (
  chosen: Parameters<typeof probe>[0],
  folder: string,
  env: Record<string, string>,
) =>
  Effect.runPromise(
    probe(chosen, folder).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.HomeDirectory, folder),
      Effect.provideService(HostProcess.Platform, process.platform),
      Effect.provide(NodeServices.layer),
    ),
  );

describe("agent-grok", () => {
  it("parses grok models output cleanly", () => {
    const models = parseGrokModelsOutput(
      [
        "You are not authenticated.",
        "",
        "Default model: grok-4.6",
        "",
        "Available models:",
        "  * grok-4.6 (default)",
        "  - grok-4.5",
        "  grok-4-fast    Grok 4 Fast",
      ].join("\n"),
    );
    expect(models.map((m) => [m.slug, m.name])).toEqual([
      ["grok-4.6", "Grok 4.6"],
      ["grok-4.5", "Grok 4.5"],
      ["grok-4-fast", "Grok 4 Fast"],
    ]);
  });

  it("parses grok usage --json windows", () => {
    const json = JSON.stringify({
      windows: [
        {
          id: "session",
          label: "Session",
          used_percent: 100,
          resets_at: "2026-12-18T01:00:00Z",
        },
        {
          id: "weekly",
          label: "Weekly",
          used_percent: 42,
          resets_at: "2026-12-22T00:00:00Z",
        },
      ],
    });
    const limits = parseGrokUsageOutput(json, "2026-12-17T20:00:00.000Z");
    expect(limits?.windows).toEqual([
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 100,
        resetsAt: "2026-12-18T01:00:00.000Z",
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        resetsAt: "2026-12-22T00:00:00.000Z",
      },
    ]);
  });

  it("classifies rate limit errors with usage_limit and resetAt", () => {
    const now = Date.parse("2026-12-17T20:00:00.000Z");
    const failure = classifyGrokPromptFailure(
      {
        _tag: "AcpRequestError",
        code: -32603,
        errorMessage: "HTTP 429: Usage limit reached. Resets in 45m",
      },
      now,
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.resetAt).toBe("2026-12-17T20:45:00.000Z");
  });

  it("reports missing grok binary clearly", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-"));
    try {
      const result = await runProbe({ program: "grok", launchArguments: "", home: "" }, folder, {
        PATH: "",
      });
      expect(result.installed).toBe(false);
      expect(result.reason).toContain("Grok Build (`grok`) is not on PATH");
      const descriptor = descriptorFor(result);
      expect(descriptor.available).toBe(false);
      expect(descriptor.driver).toBe("grok");
      expect(descriptor.canAuthenticate).toBe(true);
      expect(descriptor.canLogout).toBe(true);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("captures OAuth URL via BROWSER helper for grok login --oauth and supports logout", async () => {
    expect(grokSignInUrl("https://accounts.x.ai/oauth?state=1")).toBe(
      "https://accounts.x.ai/oauth?state=1",
    );
    expect(grokSignInUrl("javascript:alert(1)")).toBeUndefined();

    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-auth-"));
    const scriptPath = NodePath.join(folder, "fake-grok");
    const markerPath = NodePath.join(folder, "logged-out.txt");
    const releasePath = NodePath.join(folder, "oauth.done");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
if (process.argv[2] === "logout") {
  fs.writeFileSync(${JSON.stringify(markerPath)}, "ok\\n");
  process.exit(0);
}
if (process.env.BROWSER) {
  cp.spawnSync(process.env.BROWSER, ["https://accounts.x.ai/oauth?state=grok-1"]);
}
const gate = ${JSON.stringify(releasePath)};
const leave = () => {
  if (fs.existsSync(gate)) process.exit(0);
};
fs.watch(path.dirname(gate), leave);
leave();
`,
      { mode: 0o755 },
    );
    let refreshed = 0;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const controller = yield* makeGrokAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: "" }),
              onChanged: Effect.sync(() => {
                refreshed++;
              }),
            });
            yield* controller.start("local", Effect.void, "oauth", undefined, "server");
            const waiting = yield* Stream.runHead(
              controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "waiting")),
            );
            expect(waiting._tag).toBe("Some");
            if (waiting._tag === "Some") {
              expect(waiting.value.authorizationUrl).toBe(
                "https://accounts.x.ai/oauth?state=grok-1",
              );
            }
            NodeFS.writeFileSync(releasePath, "ok");
            const done = yield* Stream.runHead(
              controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
            );
            expect(done._tag).toBe("Some");
            const loggedOut = yield* controller.logout(Effect.void);
            expect(loggedOut.phase).toBe("idle");
          }),
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          }),
          Effect.provideService(HostProcess.HomeDirectory, folder),
          Effect.provideService(HostProcess.Platform, process.platform),
          Effect.provide(NodeServices.layer),
        ),
      );
      expect(NodeFS.existsSync(markerPath)).toBe(true);
      expect(refreshed).toBeGreaterThanOrEqual(2);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("expands tilde in program and home and includes GROK_HOME in sign-in hints", async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-tilde-"));
    const bin = NodePath.join(home, "bin");
    const logPath = NodePath.join(home, "probe.log");
    NodeFS.mkdirSync(bin, { recursive: true });
    const scriptPath = NodePath.join(bin, "my-grok");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.env.GROK_HOME ?? ""}|\${process.argv.slice(2).join(" ")}\\n\`);
if (process.argv[2] === "--version") {
  console.log("0.9.1");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "grok", version: "0.9.1" } } }));
  } else if (msg.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }));
    process.exit(0);
  }
});
`,
      { mode: 0o755 },
    );
    try {
      const result = await runProbe(
        { program: "~/bin/my-grok", launchArguments: "--profile work", home: "~/.grok-work" },
        home,
        { PATH: NodePath.dirname(process.execPath) },
      );
      const expectedHome = NodePath.join(home, ".grok-work");
      expect(result.installed).toBe(true);
      expect(result.version).toBe("0.9.1");
      expect(result.auth).toEqual({ status: "unauthenticated" });
      expect(result.reason).toContain(`GROK_HOME=${expectedHome}`);
      expect(result.reason).toContain(`${scriptPath} login`);
      const lines = NodeFS.readFileSync(logPath, "utf8").trim().split("\n");
      expect(lines[0]).toBe(`${expectedHome}|--version`);
      expect(lines.some((line) => line === `${expectedHome}|agent stdio --profile work`)).toBe(
        true,
      );
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("isolates separate GROK_HOME from ambient auth and config while keeping defaults intentional", async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-iso-"));
    const scriptPath = NodePath.join(home, "fake-grok");
    const logPath = NodePath.join(home, "calls.jsonl");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  grokHome: process.env.GROK_HOME ?? null,
  xaiApiKey: process.env.XAI_API_KEY ?? null,
  grokCodeKey: process.env.GROK_CODE_XAI_API_KEY ?? null,
  grokAuth: process.env.GROK_AUTH ?? null,
  grokAuthPath: process.env.GROK_AUTH_PATH ?? null,
  grokConfig: process.env.GROK_CONFIG ?? null,
  grokConfigPath: process.env.GROK_CONFIG_PATH ?? null,
  authProviderCmd: process.env.GROK_AUTH_PROVIDER_COMMAND ?? null,
  oidcIssuer: process.env.GROK_OIDC_ISSUER ?? null,
  oauth2Issuer: process.env.GROK_OAUTH2_ISSUER ?? null,
  deploymentKey: process.env.GROK_DEPLOYMENT_KEY ?? null,
}) + "\\n");
if (args[0] === "--version") {
  console.log("grok 1.0.106 (test)");
  process.exit(0);
}
if (args[0] === "usage") {
  console.log(JSON.stringify({ windows: [{ id: "session", label: "Session", used_percent: 30 }] }));
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "grok", version: "1.0.106" } } }));
  } else if (process.env.XAI_API_KEY || fs.existsSync((process.env.GROK_HOME ?? "") + "/auth.json")) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", models: { currentModelId: "grok-4.6", availableModels: [{ modelId: "grok-4.6", name: "Grok 4.6" }, { modelId: "grok-4.5", name: "Grok 4.5" }] } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } }));
  } else if (msg.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }));
    process.exit(0);
  }
});
`,
      { mode: 0o755 },
    );
    const ambientEnv = {
      PATH: NodePath.dirname(process.execPath),
      HOME: home,
      GROK_HOME: NodePath.join(home, ".ambient-grok"),
      XAI_API_KEY: "xai-ambient-key",
      GROK_CODE_XAI_API_KEY: "xai-code-key",
      GROK_AUTH: '{"access_token":"ambient"}',
      GROK_AUTH_PATH: NodePath.join(home, "ambient-auth.json"),
      GROK_CONFIG: '{"models":{"default":"grok-4.5"}}',
      GROK_CONFIG_PATH: NodePath.join(home, "ambient-config.json"),
      GROK_AUTH_PROVIDER_COMMAND: "/bin/echo fake",
      GROK_OIDC_ISSUER: "https://ambient.idp.invalid",
      GROK_OAUTH2_ISSUER: "https://ambient.oauth.invalid",
      GROK_DEPLOYMENT_KEY: "ambient-dep-key",
    };
    const readCalls = () =>
      NodeFS.readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly args: ReadonlyArray<string>;
              readonly grokHome: string | null;
              readonly xaiApiKey: string | null;
              readonly grokCodeKey: string | null;
              readonly grokAuth: string | null;
              readonly grokAuthPath: string | null;
              readonly grokConfig: string | null;
              readonly grokConfigPath: string | null;
              readonly authProviderCmd: string | null;
              readonly oidcIssuer: string | null;
              readonly oauth2Issuer: string | null;
              readonly deploymentKey: string | null;
            },
        );
    try {
      const workHome = NodePath.join(home, ".grok-work");
      const isolated = await runProbe(
        { program: scriptPath, launchArguments: "", home: "~/.grok-work/" },
        home,
        ambientEnv,
      );
      expect(isolated.auth).toEqual({ status: "unauthenticated" });
      const workCalls = readCalls();
      for (const call of workCalls) {
        expect(call.grokHome).toBe(workHome);
        expect(call.xaiApiKey).toBeNull();
        expect(call.grokCodeKey).toBeNull();
        expect(call.grokAuth).toBeNull();
        expect(call.grokAuthPath).toBeNull();
        expect(call.grokConfig).toBeNull();
        expect(call.grokConfigPath).toBeNull();
        expect(call.authProviderCmd).toBeNull();
        expect(call.oidcIssuer).toBeNull();
        expect(call.oauth2Issuer).toBeNull();
        expect(call.deploymentKey).toBeNull();
      }

      NodeFS.rmSync(logPath, { force: true });
      const inherited = await runProbe(
        { program: scriptPath, launchArguments: "", home: "" },
        home,
        ambientEnv,
      );
      expect(inherited.auth?.status).toBe("authenticated");
      const inheritedAcp = readCalls().find((call) => call.args[0] === "agent");
      expect(inheritedAcp?.grokHome).toBe(ambientEnv.GROK_HOME);
      expect(inheritedAcp?.xaiApiKey).toBe(ambientEnv.XAI_API_KEY);
      expect(inheritedAcp?.grokConfigPath).toBe(ambientEnv.GROK_CONFIG_PATH);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("ignores 'Signing in with <issuer>...' banner, shims xdg-open/open, isolates logout, and normalizes credentialBinding", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-login-"));
    const scriptPath = NodePath.join(folder, "fake-grok");
    const logPath = NodePath.join(folder, "auth.jsonl");
    const oauthDonePath = NodePath.join(folder, "oauth.done");
    const deviceDonePath = NodePath.join(folder, "device.done");
    const authorizeUrl =
      "https://auth.x.ai/authorize?response_type=code&client_id=grok&state=real-state";
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as cp from "node:child_process";
import * as path from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  grokHome: process.env.GROK_HOME ?? null,
  xaiApiKey: process.env.XAI_API_KEY ?? null,
  grokAuthPath: process.env.GROK_AUTH_PATH ?? null,
  grokConfigPath: process.env.GROK_CONFIG_PATH ?? null,
}) + "\\n");
const waitFor = (gate) => {
  const leave = () => {
    if (fs.existsSync(gate)) process.exit(0);
  };
  fs.watch(path.dirname(gate), leave);
  leave();
};
if (args[0] === "logout") {
  process.exit(0);
}
if (args[0] === "login" && args.includes("--oauth")) {
  process.stderr.write("\\nSigning in with https://auth.x.ai...\\n\\nOpen this URL to sign in:\\n  ${authorizeUrl}\\n");
  waitFor(${JSON.stringify(oauthDonePath)});
}
if (args[0] === "login" && args.includes("--device-auth")) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  cp.spawnSync(opener, ["https://accounts.x.ai/activate?user_code=ABCDE-FGHIJ"]);
  process.stderr.write("\\nConfirm this code in your browser:\\n\\n  ABCDE-FGHIJ\\n");
  waitFor(${JSON.stringify(deviceDonePath)});
}
`,
      { mode: 0o755 },
    );
    const expectedWork = NodePath.join(folder, "grok-work");
    const ambientHome = NodePath.join(folder, "ambient-grok");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const workA = yield* makeGrokAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: "~/grok-work/" }),
              onChanged: Effect.void,
            });
            const workB = yield* makeGrokAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: expectedWork }),
              onChanged: Effect.void,
            });
            const defA = yield* makeGrokAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: "" }),
              onChanged: Effect.void,
            });
            const defB = yield* makeGrokAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: ambientHome }),
              onChanged: Effect.void,
            });
            expect(workA.credentialBinding?.key).toBe(workB.credentialBinding?.key);
            expect(defA.credentialBinding?.key).toBe(defB.credentialBinding?.key);
            expect(workA.credentialBinding?.key).not.toBe(defA.credentialBinding?.key);

            yield* workA.start("local", Effect.void, "oauth", undefined, "server");
            const waitingOauth = yield* Stream.runHead(
              workA.subscribe("local").pipe(Stream.filter((s) => s.phase === "waiting")),
            );
            expect(waitingOauth._tag).toBe("Some");
            if (waitingOauth._tag === "Some") {
              expect(waitingOauth.value.authorizationUrl).toBe(authorizeUrl);
            }
            NodeFS.writeFileSync(oauthDonePath, "ok");
            yield* Stream.runHead(
              workA.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
            );

            yield* workA.start("local", Effect.void, "device", undefined, "client");
            const waitingDevice = yield* Stream.runHead(
              workA.subscribe("local").pipe(Stream.filter((s) => s.phase === "waiting")),
            );
            expect(waitingDevice._tag).toBe("Some");
            if (waitingDevice._tag === "Some") {
              expect(waitingDevice.value.interaction).toMatchObject({
                type: "deviceCode",
                url: "https://accounts.x.ai/activate?user_code=ABCDE-FGHIJ",
                userCode: "ABCDE-FGHIJ",
              });
            }
            NodeFS.writeFileSync(deviceDonePath, "ok");
            yield* Stream.runHead(
              workA.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
            );

            yield* workA.logout(Effect.void);
          }),
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
            GROK_HOME: ambientHome,
            XAI_API_KEY: "xai-ambient",
            GROK_AUTH_PATH: NodePath.join(folder, "ambient-auth.json"),
            GROK_CONFIG_PATH: NodePath.join(folder, "ambient-config.json"),
          }),
          Effect.provideService(HostProcess.HomeDirectory, folder),
          Effect.provideService(HostProcess.Platform, process.platform),
          Effect.provide(NodeServices.layer),
        ),
      );
      const calls = NodeFS.readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly args: ReadonlyArray<string>;
              readonly grokHome: string | null;
              readonly xaiApiKey: string | null;
              readonly grokAuthPath: string | null;
              readonly grokConfigPath: string | null;
            },
        );
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.grokHome).toBe(expectedWork);
        expect(call.xaiApiKey).toBeNull();
        expect(call.grokAuthPath).toBeNull();
        expect(call.grokConfigPath).toBeNull();
      }
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});
