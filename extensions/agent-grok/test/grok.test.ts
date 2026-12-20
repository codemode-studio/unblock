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
    NodeFS.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "logout" ]; then',
        `  echo ok > '${markerPath}'`,
        "  exit 0",
        "fi",
        'if [ -n "$BROWSER" ]; then',
        '  "$BROWSER" "https://accounts.x.ai/oauth?state=grok-1"',
        "fi",
        "sleep 0.1",
        "exit 0",
      ].join("\n"),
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
            const done = yield* Stream.runHead(
              controller.subscribe("local").pipe(Stream.filter((s) => s.phase === "succeeded")),
            );
            expect(done._tag).toBe("Some");
            const loggedOut = yield* controller.logout(Effect.void);
            expect(loggedOut.phase).toBe("idle");
          }),
        ).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: process.env.PATH ?? "" }),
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
});
