import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import {
  antigravityNeedsPastedCode,
  antigravitySignInUrl,
  makeAntigravityAuth,
  normalizeAntigravityCodeResponse,
} from "../src/auth.ts";
import {
  classifyAntigravityPromptFailure,
  descriptorFor,
  INSTANCE,
  parseAntigravityUsageOutput,
  parseResetAtFromText,
  probe,
} from "../src/antigravity.ts";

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

describe("agent-antigravity", () => {
  it("parses agy usage --json output into session and weekly windows", () => {
    const json = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.25,
                  reset_time: "2026-12-18T01:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0,
                  reset_time: "2026-12-20T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const limits = parseAntigravityUsageOutput(json, "2026-12-17T20:00:00.000Z");
    expect(limits).toBeDefined();
    expect(limits?.windows).toHaveLength(2);
    expect(limits?.windows[0]).toMatchObject({
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 75,
      resetsAt: "2026-12-18T01:00:00.000Z",
    });
    expect(limits?.windows[1]).toMatchObject({
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini · Weekly",
      usedPercent: 100,
    });
  });

  it("classifies quota errors with usage_limit and extracts resetAt", () => {
    const now = Date.parse("2026-12-17T20:00:00.000Z");
    expect(parseResetAtFromText("Resets in 1h20m30s", now)).toBe("2026-12-17T21:20:30.000Z");
    const failure = classifyAntigravityPromptFailure(
      {
        _tag: "AcpRequestError",
        code: -32603,
        errorMessage: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h",
      },
      now,
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.retryable).toBe(false);
    expect(failure.resetAt).toBe("2026-12-17T22:00:00.000Z");
    expect(failure.message).toContain("Individual quota reached");
  });

  it("reports missing agy binary clearly", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agy-"));
    try {
      const result = await runProbe({ program: "agy", launchArguments: "", home: "" }, folder, {
        PATH: "",
      });
      expect(result.installed).toBe(false);
      expect(result.reason).toContain("Antigravity (`agy`) is not on PATH");
      const descriptor = descriptorFor(result);
      expect(descriptor.available).toBe(false);
      expect(descriptor.driver).toBe("antigravity");
      expect(descriptor.canAuthenticate).toBe(true);
      expect(descriptor.canLogout).toBe(true);
      expect(descriptor.models?.length).toBeGreaterThan(0);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("validates Google OAuth URLs and drives agy login loopback + manual code fallback", async () => {
    const codeUrl =
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1";
    const loopbackUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A45123%2F&state=s2";
    expect(antigravitySignInUrl(codeUrl)).toBe(codeUrl);
    expect(antigravitySignInUrl("https://evil.invalid/oauth")).toBeUndefined();
    expect(antigravityNeedsPastedCode(codeUrl)).toBe(true);
    expect(antigravityNeedsPastedCode(loopbackUrl)).toBe(false);
    expect(
      normalizeAntigravityCodeResponse("https://antigravity.google/oauth-callback?code=abc123"),
    ).toBe("abc123");
    expect(normalizeAntigravityCodeResponse("raw-code")).toBe("raw-code");

    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agy-auth-"));
    const scriptPath = NodePath.join(folder, "fake-agy");
    const receivedPath = NodePath.join(folder, "received.txt");
    const gatePath = NodePath.join(folder, "loopback.done");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/bin/sh
if [ "$1" = "acp" ] && [ "$2" = "--login" ]; then
  printf '%s' "$GEMINI_HOME|$AGY_ACP_FORCE_FILE_STORAGE|$SSH_CONNECTION" > '${folder}/login-env'
fi
if [ "$2" = "--no-browser" ] || [ "$2" = "--login" ]; then
  echo '${codeUrl}'
  read line
  printf '%s' "$line" > '${receivedPath}'
  exit 0
fi
if [ "$1" = "login" ]; then
  echo '${loopbackUrl}'
  while [ ! -f '${gatePath}' ]; do sleep 0.02; done
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    let refreshed = 0;
    let profile = "";
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const controller = yield* makeAntigravityAuth({
              instanceId: INSTANCE,
              getChosen: () => ({ program: scriptPath, launchArguments: "", home: profile }),
              onChanged: Effect.sync(() => {
                refreshed++;
              }),
            });

            // 1. Default local loopback OAuth (`agy login`): zero code pasting.
            const loopStarted = yield* controller.start(
              "local",
              Effect.void,
              "oauth-personal",
              undefined,
              "server",
            );
            expect(loopStarted.phase).toBe("starting");
            const loopWait = yield* Stream.runHead(
              controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "waiting")),
            );
            expect(loopWait._tag).toBe("Some");
            if (loopWait._tag === "Some") {
              expect(loopWait.value.authorizationUrl).toBe(loopbackUrl);
              expect(loopWait.value.interaction?.type).toBe("browser");
              if (loopWait.value.interaction?.type === "browser") {
                expect(loopWait.value.interaction.acceptsCallback).toBe(false);
              }
              NodeFS.writeFileSync(gatePath, "ok");
              const loopDone = yield* Stream.runHead(
                controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
              );
              expect(loopDone._tag).toBe("Some");
            }

            profile = "~/work";
            const started = yield* controller.start(
              "local",
              Effect.void,
              "oauth-personal",
              undefined,
              "client",
            );
            expect(started.phase).toBe("starting");
            const waitState = yield* Stream.runHead(
              controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "waiting")),
            );
            expect(waitState._tag).toBe("Some");
            if (waitState._tag === "Some") {
              expect(waitState.value.authorizationUrl).toBe(codeUrl);
              expect(waitState.value.interaction?.type).toBe("browser");
              if (waitState.value.interaction?.type === "browser") {
                expect(waitState.value.interaction.acceptsCallback).toBe(true);
              }
              yield* controller.complete("local", {
                flowId: waitState.value.flowId!,
                callbackUrl: "https://antigravity.google/oauth-callback?code=hello-code",
              });
              const done = yield* Stream.runHead(
                controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
              );
              expect(done._tag).toBe("Some");
            }
          }),
        ).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: process.env.PATH ?? "" }),
          Effect.provideService(HostProcess.HomeDirectory, folder),
          Effect.provideService(HostProcess.Platform, process.platform),
          Effect.provide(NodeServices.layer),
        ),
      );
      expect(NodeFS.readFileSync(receivedPath, "utf8")).toBe("hello-code");
      expect(NodeFS.readFileSync(NodePath.join(folder, "login-env"), "utf8").split("|")).toEqual([
        NodePath.join(folder, "work"),
        "1",
        expect.stringMatching(/.+/u),
      ]);
      expect(refreshed).toBeGreaterThanOrEqual(2);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("uses the selected profile for Antigravity sessions, sign-in hints and quota", async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agy-tilde-"));
    const bin = NodePath.join(home, "bin");
    const logPath = NodePath.join(home, "probe.log");
    NodeFS.mkdirSync(bin, { recursive: true });
    const scriptPath = NodePath.join(bin, "my-agy");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.env.GEMINI_HOME ?? ""}|\${process.argv.slice(2).join(" ")}\\n\`);
if (process.argv[2] === "usage") {
  const token = fs.readFileSync(process.env.HOME + "/.gemini/antigravity-cli/antigravity-oauth-token", "utf8");
  fs.writeFileSync(${JSON.stringify(logPath)} + ".quota", token);
  process.exit(0);
}
if (process.argv[2] === "--version") {
  console.log("1.4.2");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "agy", version: "1.4.2" } } }));
  } else if (fs.existsSync(process.env.GEMINI_HOME + "/antigravity-acp/antigravity-oauth-token")) {
    const models = { currentModelId: "test", availableModels: [{modelId:"test", name:"Test"}, {modelId:"fast", name:"Fast"}] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "test", models } }));
    const update = { sessionUpdate: "available_commands_update", availableCommands: [] };
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "test", update } }));
  } else if (msg.id !== undefined) {
    fs.writeFileSync(${JSON.stringify(logPath)} + ".storage", JSON.stringify([process.env.AGY_ACP_FORCE_FILE_STORAGE, !!process.env.SSH_CONNECTION, !!process.env.GEMINI_API_KEY]));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }));
    process.exit(0);
  }
});
`,
      { mode: 0o755 },
    );
    try {
      const check = () =>
        runProbe(
          { program: "~/bin/my-agy", launchArguments: "--flag alpha", home: "~/.gemini-work" },
          home,
          { PATH: NodePath.dirname(process.execPath), HOME: home, GEMINI_API_KEY: "wrong-account" },
        );
      const result = await check();
      const expectedHome = NodePath.join(home, ".gemini-work");
      expect(result.installed).toBe(true);
      expect(result.version).toBe("1.4.2");
      expect(result.auth).toEqual({ status: "unauthenticated" });
      expect(result.reason).toContain(`GEMINI_HOME=${expectedHome}`);
      const lines = NodeFS.readFileSync(logPath, "utf8").trim().split("\n");
      expect(lines[0]).toBe(`${expectedHome}|--version`);
      expect(lines.some((line) => line === `${expectedHome}|acp --flag alpha`)).toBe(true);
      for (const [folder, value] of [
        [NodePath.join(home, ".gemini", "antigravity-cli"), "personal"],
        [NodePath.join(expectedHome, "antigravity-acp"), "work"],
      ] as const) {
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(folder, "antigravity-oauth-token"), value);
      }
      expect((await check()).auth?.status).toBe("authenticated");
      expect(NodeFS.readFileSync(logPath + ".quota", "utf8")).toBe("work");
      expect(JSON.parse(NodeFS.readFileSync(logPath + ".storage", "utf8"))).toEqual([
        "1",
        true,
        false,
      ]);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
