import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import type { SettingState } from "@unblock/contracts/setting";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const FAKE_CLAUDE = NodeURL.fileURLToPath(
  new URL("./fixtures/fake-claude/claude", import.meta.url),
);
const FAKE_CODEX = NodeURL.fileURLToPath(new URL("./fixtures/fake-codex/codex", import.meta.url));
const FAKE_AGY = NodeURL.fileURLToPath(new URL("./fixtures/fake-acp/agy", import.meta.url));
const FAKE_GROK = NodeURL.fileURLToPath(new URL("./fixtures/fake-acp/grok", import.meta.url));
const FAKE_GEMINI = NodeURL.fileURLToPath(new URL("./fixtures/fake-acp/gemini", import.meta.url));
const SLOW = { timeout: 120_000 };

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly driver: string;
  readonly available: boolean;
  readonly accentColor?: string;
  readonly version?: string;
  readonly reason?: string;
  readonly auth?: { readonly status: string; readonly email?: string };
  readonly usageLimits?: { readonly windows?: ReadonlyArray<unknown> };
  readonly configPaths?: ReadonlyArray<string>;
  readonly environment?: ReadonlyArray<string>;
}

interface CallRecord {
  readonly label: string;
  readonly args: ReadonlyArray<string>;
  readonly claudeHome: string;
  readonly codexHome: string;
  readonly geminiHome: string;
  readonly grokHome: string;
}

const un = (
  home: string,
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

const onSocket = <A, E>(
  socket: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket }))),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

const waitAgentsActive = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.scan(
      (): ReadonlyMap<string, ExtensionStatus> => new Map(),
      (states, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(states);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      },
    ),
    Stream.filter((all) =>
      [
        "settings",
        "threads",
        "agent-claude",
        "agent-codex",
        "agent-antigravity",
        "agent-grok",
        "agent-acp",
      ].every((id) => all.get(id)?.state === "active"),
    ),
    Stream.runHead,
  );
});

const readLog = (logFile: string): ReadonlyArray<CallRecord> =>
  NodeFS.existsSync(logFile)
    ? NodeFS.readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CallRecord)
    : [];

const clearLog = (logFile: string) => {
  NodeFS.rmSync(logFile, { force: true });
};

/** Writes a logging executable script that delegates to a fake provider binary. */
const writeWrapper = (options: {
  readonly file: string;
  readonly logFile: string;
  readonly label: string;
  readonly target: string;
  readonly version?: string;
  readonly email?: string;
  readonly stripExtraArgs?: boolean;
  readonly omitUsage?: boolean;
}) => {
  NodeFS.mkdirSync(NodePath.dirname(options.file), { recursive: true });
  const script = `#!/usr/bin/env node
import * as cp from "node:child_process";
import * as fs from "node:fs";

const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(options.logFile)}, JSON.stringify({
  label: ${JSON.stringify(options.label)},
  args,
  claudeHome: process.env.CLAUDE_CONFIG_DIR ?? "",
  codexHome: process.env.CODEX_HOME ?? "",
  geminiHome: process.env.GEMINI_HOME ?? "",
  grokHome: process.env.GROK_HOME ?? "",
}) + "\\n");

if (${JSON.stringify(options.version ?? null)} && args[0] === "--version") {
  process.stdout.write(${JSON.stringify((options.version ?? "") + "\n")});
  process.exit(0);
}
if (${JSON.stringify(options.email ?? null)} && args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, email: ${JSON.stringify(options.email ?? "")}, subscriptionType: "pro" }) + "\\n");
  process.exit(0);
}
if (${JSON.stringify(Boolean(options.omitUsage))} && args[0] === "usage") {
  process.exit(1);
}
const forwarded = ${JSON.stringify(Boolean(options.stripExtraArgs))}
  ? args.filter((arg) => !arg.startsWith("--space-arg") && !arg.startsWith("--user-arg"))
  : args;
const child = cp.spawn(${JSON.stringify(options.target)}, forwarded, { stdio: "inherit", env: process.env });
child.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
`;
  NodeFS.writeFileSync(options.file, script, { mode: 0o755 });
  return options.file;
};

const setProviderSettings = (layer: "space" | "user", values: Record<string, unknown>) =>
  Effect.forEach(
    Object.entries(values),
    ([id, value]) => invoke("settings.set", { id, value, layer }),
    { discard: true },
  );

interface SignIn {
  readonly id: string;
  readonly auth?: { readonly status: string; readonly label?: string };
  readonly signIn?: { readonly folder: string; readonly own: boolean };
  readonly spaces: ReadonlyArray<string>;
}

/** Runs `change` in a space, and returns once its kernel saved the sign-ins `until` accepts. */
const savingSignIns = async <A>(
  home: string,
  space: string,
  until: (saved: string) => boolean,
  change: Promise<A>,
) => {
  const folder = NodePath.join(home, "spaces", space, "data", "threads");
  const saved = () => {
    const file = NodePath.join(folder, "sign-ins.json");
    return NodeFS.existsSync(file) && until(NodeFS.readFileSync(file, "utf8"));
  };
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = NodeFS.watch(folder, () => saved() && resolve());
  try {
    const result = await change;
    if (!saved()) await promise;
    return result;
  } finally {
    watcher.close();
  }
};

const followSignInAcrossAccounts = (home: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const input = { instanceId: "codex" };
    const start = () =>
      invoke<{ flowId: string }>("threads.providerAuthStart", { ...input, methodId: "apiKey" });
    const first = yield* start();
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({ phase: Schema.String, flowId: Schema.NullOr(Schema.String) }),
    );
    let replacement: string | undefined;
    yield* client["stream.subscribe"]({ id: "threads.providerAuth", input }).pipe(
      Stream.map(({ item }) => decode(item)),
      Stream.filter((state) => state.phase === "waiting"),
      Stream.tap((state) =>
        Effect.gen(function* () {
          if (replacement || state.flowId !== first.flowId) return;
          yield* setProviderSettings("space", { "agent-codex.home": home });
          yield* invoke("agent-codex.refresh", {});
          replacement = (yield* start()).flowId;
        }),
      ),
      Stream.filter((state) => state.flowId === replacement),
      Stream.runHead,
    );
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(first.flowId);
    yield* invoke("threads.providerAuthCancel", { ...input, flowId: replacement });
  });

const ALL_PROVIDER_SETTINGS = [
  "agent-claude.program",
  "agent-claude.launchArguments",
  "agent-claude.home",
  "agent-claude.instances",
  "agent-codex.program",
  "agent-codex.launchArguments",
  "agent-codex.home",
  "agent-codex.instances",
  "agent-antigravity.program",
  "agent-antigravity.launchArguments",
  "agent-antigravity.home",
  "agent-antigravity.instances",
  "agent-grok.program",
  "agent-grok.launchArguments",
  "agent-grok.home",
  "agent-grok.instances",
  "agent-acp.programs",
  "agent-acp.enabled",
  "agent-acp.agents",
] as const;

describe("per-space provider configuration", () => {
  it(
    "isolates provider accounts and launch settings by space and restores shared defaults on reset",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const fakeUserHome = NodePath.join(runtime, "user-home");
        const binDir = NodePath.join(runtime, "bin");
        const logFile = NodePath.join(runtime, "calls.jsonl");
        const projectDir = NodePath.join(runtime, "project");
        NodeFS.mkdirSync(fakeUserHome, { recursive: true });
        NodeFS.mkdirSync(projectDir, { recursive: true });

        const env = { XDG_RUNTIME_DIR: runtime, HOME: fakeUserHome, FAKE_ACP_STATE: fakeUserHome };

        const wrapper = (
          label: string,
          target: string,
          options: { version?: string; email?: string; omitUsage?: boolean } = {},
        ) =>
          writeWrapper({
            file: NodePath.join(binDir, label),
            logFile,
            label,
            target,
            stripExtraArgs: target !== FAKE_CLAUDE,
            ...options,
          });
        const userClaude = wrapper("user-claude", FAKE_CLAUDE, {
          version: "2.1.100 (Claude Code)",
          email: "user@monodrive.invalid",
        });
        const workClaude = wrapper("work-claude", FAKE_CLAUDE, {
          version: "2.1.200 (Claude Code)",
          email: "work@monodrive.invalid",
        });
        const userCodex = wrapper("user-codex", FAKE_CODEX);
        const workCodex = wrapper("work-codex", FAKE_CODEX);
        const userAgy = wrapper("user-agy", FAKE_AGY);
        const workAgy = wrapper("work-agy", FAKE_AGY, {
          omitUsage: true,
        });
        const userGrok = wrapper("user-grok", FAKE_GROK);
        const workGrok = wrapper("work-grok", FAKE_GROK, {
          omitUsage: true,
        });
        const userGemini = wrapper("user-gemini", FAKE_GEMINI);
        const workGemini = wrapper("work-gemini", FAKE_GEMINI);

        try {
          const startedDefault = await un(home, ["serve", "--detach"], env);
          expect(startedDefault.code, startedDefault.stderr).toBe(0);
          const defaultInfo = JSON.parse(startedDefault.stdout) as { readonly socket: string };

          const createdWork = await un(home, ["space", "create", "work", "--name", "Work"], env);
          expect(createdWork.code, createdWork.stderr).toBe(0);
          const startedWork = await un(home, ["serve", "--detach", "--space", "work"], env);
          expect(startedWork.code, startedWork.stderr).toBe(0);
          const workInfo = JSON.parse(startedWork.stdout) as { readonly socket: string };

          await Promise.all([
            onSocket(defaultInfo.socket, waitAgentsActive),
            onSocket(workInfo.socket, waitAgentsActive),
          ]);

          const allSettings = await onSocket(
            defaultInfo.socket,
            invoke<ReadonlyArray<SettingState>>("settings.list", {}),
          );
          const settingsById = new Map<string, SettingState>(
            allSettings.map((setting) => [setting.id, setting]),
          );
          for (const id of ALL_PROVIDER_SETTINGS) {
            expect(settingsById.get(id)?.ui?.scopes, `ui.scopes for ${id}`).toEqual([
              "user",
              "space",
              "machine",
            ]);
          }

          const userClaudeHome = NodePath.join(runtime, "homes", "claude-user");
          const workClaudeHome = NodePath.join(runtime, "homes", "claude-work");
          const altClaudeHome = NodePath.join(runtime, "homes", "claude-alt");
          const userCodexHome = NodePath.join(runtime, "homes", "codex-user");
          const workCodexHome = NodePath.join(runtime, "homes", "codex-work");

          await onSocket(
            defaultInfo.socket,
            setProviderSettings("user", {
              "agent-claude.program": userClaude,
              "agent-claude.launchArguments": "--user-arg=claude",
              "agent-claude.home": userClaudeHome,
              "agent-codex.program": userCodex,
              "agent-codex.launchArguments": "--user-arg=codex",
              "agent-codex.home": userCodexHome,
              "agent-antigravity.program": userAgy,
              "agent-antigravity.launchArguments": "--user-arg=agy",
              "agent-antigravity.home": "~/.gemini-user",
              "agent-grok.program": userGrok,
              "agent-grok.launchArguments": "--user-arg=grok",
              "agent-grok.home": "~/.grok-user",
              "agent-acp.enabled": ["gemini"],
              "agent-acp.programs": { gemini: userGemini },
            }),
          );

          clearLog(logFile);
          const inheritedWork = await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const claude = yield* invoke<ProviderDescriptor>("agent-claude.refresh", {});
              const codex = yield* invoke<ProviderDescriptor>("agent-codex.refresh", {});
              const agy = yield* invoke<ProviderDescriptor>("agent-antigravity.refresh", {});
              const grok = yield* invoke<ProviderDescriptor>("agent-grok.refresh", {});
              yield* invoke("agent-acp.refresh", {});
              const providers = yield* invoke<ReadonlyArray<ProviderDescriptor>>(
                "threads.providers",
                {},
              );
              const agentRefresh = yield* invokeAs<ProviderDescriptor>(
                { who: "agent", level: "full-access" },
                "agent-claude.refresh",
                {},
              );
              return { claude, codex, agy, grok, providers, agentRefresh };
            }),
          );

          const inheritedCalls = readLog(logFile);
          expect(inheritedWork.claude).toMatchObject({
            id: "claudeAgent",
            version: "2.1.100",
            auth: { status: "authenticated", email: "user@monodrive.invalid" },
            configPaths: [".claude/", ".mcp.json"],
            environment: ["CLAUDE_", "ANTHROPIC_", "MCP_CONNECTION_NONBLOCKING"],
          });
          expect(inheritedWork.agentRefresh.auth?.status).toBe("authenticated");
          expect(inheritedWork.agentRefresh.auth?.email).toBeUndefined();
          const inheritedById = new Map(inheritedWork.providers.map((item) => [item.id, item]));
          expect(inheritedById.get("antigravity")?.usageLimits?.windows?.length).toBe(1);
          expect(inheritedById.get("grok")?.usageLimits?.windows?.length).toBe(1);
          expect(
            inheritedCalls.some(
              (call) => call.label === "user-claude" && call.claudeHome === userClaudeHome,
            ),
          ).toBe(true);
          expect(
            inheritedCalls.some(
              (call) =>
                call.label === "user-codex" &&
                call.codexHome === userCodexHome &&
                call.args.includes("--user-arg=codex"),
            ),
          ).toBe(true);
          expect(
            inheritedCalls.some(
              (call) =>
                call.label === "user-agy" &&
                call.geminiHome === NodePath.join(fakeUserHome, ".gemini-user") &&
                call.args[1] === "--gemini-dir" &&
                call.args[2] === call.geminiHome &&
                call.args.includes("--user-arg=agy"),
            ),
          ).toBe(true);
          expect(
            inheritedCalls.some(
              (call) =>
                call.label === "user-grok" &&
                call.grokHome === NodePath.join(fakeUserHome, ".grok-user") &&
                call.args.includes("--user-arg=grok"),
            ),
          ).toBe(true);
          expect(inheritedCalls.some((call) => call.label === "user-gemini")).toBe(true);

          const refreshUsage = () =>
            onSocket(
              workInfo.socket,
              Effect.gen(function* () {
                yield* invoke("agent-grok.refresh", {});
                yield* invoke("agent-antigravity.refresh", {});
                const all = yield* invoke<ReadonlyArray<ProviderDescriptor>>(
                  "threads.providers",
                  {},
                );
                return all.filter((agent) => agent.id === "grok" || agent.id === "antigravity");
              }),
            );
          const signedOut = NodePath.join(fakeUserHome, "signed-out");
          await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const noUsage = NodePath.join(fakeUserHome, "no-usage");
              const cleared = new Set<string>();
              const decode = Schema.decodeUnknownSync(
                Schema.Array(
                  Schema.Struct({
                    id: Schema.String,
                    auth: Schema.optional(Schema.Struct({ status: Schema.String })),
                    usageLimits: Schema.optional(Schema.Unknown),
                  }),
                ),
              );
              yield* client["stream.subscribe"]({ id: "threads.providerChanges", input: {} }).pipe(
                Stream.map(({ item }) =>
                  decode(item).filter(({ id }) => id === "grok" || id === "antigravity"),
                ),
                Stream.zipWithIndex,
                Stream.tap(([agents, index]) =>
                  Effect.gen(function* () {
                    if (index === 0) {
                      expect(agents.map((agent) => Boolean(agent.usageLimits))).toEqual([
                        true,
                        true,
                      ]);
                      NodeFS.writeFileSync(noUsage, "");
                      yield* invoke("agent-grok.refresh", {});
                      yield* invoke("agent-antigravity.refresh", {});
                      NodeFS.unlinkSync(noUsage);
                      NodeFS.writeFileSync(signedOut, "");
                      yield* invoke("agent-grok.refresh", {});
                    } else if (
                      agents.length === 2 &&
                      agents.every((agent) => agent.auth?.status === "authenticated")
                    ) {
                      for (const agent of agents) if (!agent.usageLimits) cleared.add(agent.id);
                    }
                  }),
                ),
                Stream.filter(([agents]) =>
                  agents.some((agent) => agent.auth?.status === "unauthenticated"),
                ),
                Stream.runHead,
              );
              expect(cleared).toEqual(new Set(["grok", "antigravity"]));
            }),
          );
          const loggedOut = await refreshUsage();
          expect(loggedOut).toHaveLength(2);
          for (const agent of loggedOut) {
            expect(agent.auth?.status, agent.id).toBe("unauthenticated");
            expect(agent.usageLimits, agent.id).toBeUndefined();
          }
          NodeFS.unlinkSync(signedOut);
          const signedIn = await refreshUsage();
          expect(signedIn).toHaveLength(2);
          for (const agent of signedIn) {
            expect(agent.usageLimits?.windows, agent.id).toHaveLength(1);
          }

          const replaced = await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              yield* setProviderSettings("space", { "agent-grok.program": workGrok });
              yield* invoke("agent-grok.refresh", {});
              return yield* invoke<ReadonlyArray<ProviderDescriptor>>("threads.providers", {});
            }),
          );
          expect(replaced.find((item) => item.id === "grok")?.usageLimits).toBeUndefined();

          await onSocket(
            workInfo.socket,
            setProviderSettings("space", {
              "agent-claude.program": workClaude,
              "agent-claude.launchArguments": "--space-arg=claude",
              "agent-claude.home": workClaudeHome,
              "agent-claude.instances": [
                { id: "claudeAgent", name: "Claude Work", program: "  ", accentColor: "blue" },
                { id: "claude-alt", name: "Claude Alt", home: altClaudeHome },
              ],
              "agent-codex.program": workCodex,
              "agent-codex.launchArguments": "--space-arg=codex",
              "agent-codex.home": workCodexHome,
              "agent-codex.instances": [
                { id: "codex", name: "Codex Work", program: " ", accentColor: "green" },
                {
                  id: "codex-alt",
                  name: "Codex Alt",
                  home: NodePath.join(runtime, "homes", "codex-alt"),
                },
              ],
              "agent-antigravity.program": workAgy,
              "agent-antigravity.launchArguments": "--space-arg=agy",
              "agent-antigravity.home": "~/.gemini-work",
              "agent-grok.program": workGrok,
              "agent-grok.launchArguments": "--space-arg=grok",
              "agent-grok.home": "~/.grok-work",
              "agent-acp.enabled": ["gemini", "opencode"],
              "agent-acp.programs": { gemini: workGemini },
              "agent-acp.agents": [
                {
                  id: "work-acp",
                  name: "Work ACP",
                  program: workGemini,
                  arguments: ["--acp", "--space-arg=acp"],
                },
              ],
            }),
          );

          clearLog(logFile);
          const refreshedWork = onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const claude = yield* invoke<ProviderDescriptor>("agent-claude.refresh", {});
              yield* invoke("agent-codex.refresh", {});
              yield* invoke("agent-antigravity.refresh", {});
              yield* invoke("agent-grok.refresh", {});
              yield* invoke("agent-acp.refresh", {});
              const providers = yield* invoke<ReadonlyArray<ProviderDescriptor>>(
                "threads.providers",
                {},
              );
              const userDefaults = yield* invoke<ReadonlyArray<SettingState>>("settings.list", {
                layer: "user",
              });
              return { claude, providers, userDefaults };
            }),
          );
          const workResolved = await savingSignIns(
            home,
            "work",
            (saved) => saved.includes(workClaudeHome) && saved.includes(altClaudeHome),
            refreshedWork,
          );
          const workCalls = readLog(logFile);

          expect(workResolved.claude).toMatchObject({
            id: "claudeAgent",
            name: "Claude Work",
            accentColor: "blue",
            version: "2.1.200",
            auth: { status: "authenticated", email: "work@monodrive.invalid" },
            configPaths: [".claude/", ".mcp.json"],
            environment: ["CLAUDE_", "ANTHROPIC_", "MCP_CONNECTION_NONBLOCKING"],
          });
          const workById = new Map(workResolved.providers.map((item) => [item.id, item]));
          expect(workById.get("claude-alt")).toMatchObject({
            id: "claude-alt",
            name: "Claude Alt",
            version: "2.1.200",
            configPaths: [".claude/", ".mcp.json"],
            environment: ["CLAUDE_", "ANTHROPIC_", "MCP_CONNECTION_NONBLOCKING"],
          });
          expect(workById.get("codex")).toMatchObject({
            id: "codex",
            name: "Codex Work",
            accentColor: "green",
            configPaths: [".codex/"],
            environment: ["CODEX_", "OPENAI_"],
          });
          expect(workById.get("codex-alt")).toMatchObject({
            id: "codex-alt",
            name: "Codex Alt",
            configPaths: [".codex/"],
            environment: ["CODEX_", "OPENAI_"],
          });
          expect(workById.get("opencode")?.available).toBe(true);
          expect(workById.get("work-acp")?.available).toBe(true);
          expect(workById.get("antigravity")?.usageLimits).toBeUndefined();
          expect(workById.get("grok")?.usageLimits).toBeUndefined();

          expect(
            workCalls.some(
              (call) => call.label === "work-claude" && call.claudeHome === workClaudeHome,
            ),
          ).toBe(true);
          expect(
            workCalls.some(
              (call) => call.label === "work-claude" && call.claudeHome === altClaudeHome,
            ),
          ).toBe(true);
          expect(
            workCalls.some(
              (call) =>
                call.label === "work-codex" &&
                call.codexHome === workCodexHome &&
                call.args.includes("--space-arg=codex"),
            ),
          ).toBe(true);
          expect(
            workCalls.some(
              (call) =>
                call.label === "work-agy" &&
                call.geminiHome === NodePath.join(fakeUserHome, ".gemini-work") &&
                call.args[1] === "--gemini-dir" &&
                call.args[2] === call.geminiHome &&
                call.args.includes("--space-arg=agy"),
            ),
          ).toBe(true);
          expect(
            workCalls.some(
              (call) =>
                call.label === "work-grok" &&
                call.grokHome === NodePath.join(fakeUserHome, ".grok-work") &&
                call.args.includes("--space-arg=grok"),
            ),
          ).toBe(true);
          expect(
            workCalls.some(
              (call) => call.label === "work-gemini" && call.args.includes("--space-arg=acp"),
            ),
          ).toBe(true);

          clearLog(logFile);
          await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
                folder: projectDir,
                modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
                accessMode: "approval-required",
              });
              const sent = yield* invoke<{ sequence: number }>("threads.send", {
                threadId,
                text: "check launch args",
              });
              yield* invoke("threads.wait", {
                threadId,
                afterSequence: sent.sequence,
                timeoutSeconds: 30,
              }).pipe(Effect.ignore);
            }),
          );
          const sessionCalls = readLog(logFile);
          expect(
            sessionCalls.some(
              (call) =>
                call.label === "work-claude" &&
                call.claudeHome === workClaudeHome &&
                call.args.includes("--space-arg") &&
                call.args.includes("claude"),
            ),
          ).toBe(true);

          const userViewById = new Map<string, SettingState>(
            workResolved.userDefaults.map((item) => [item.id, item]),
          );
          expect(userViewById.get("agent-claude.program")).toMatchObject({
            value: userClaude,
            layer: "user",
          });
          expect(userViewById.get("agent-claude.launchArguments")).toMatchObject({
            value: "--user-arg=claude",
            layer: "user",
          });
          expect(userViewById.get("agent-acp.programs")).toMatchObject({
            value: { gemini: userGemini },
            layer: "user",
          });

          clearLog(logFile);
          const defaultResolved = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const claude = yield* invoke<ProviderDescriptor>("agent-claude.refresh", {});
              yield* invoke("agent-codex.refresh", {});
              yield* invoke("agent-antigravity.refresh", {});
              yield* invoke("agent-grok.refresh", {});
              yield* invoke("agent-acp.refresh", {});
              const providers = yield* invoke<ReadonlyArray<ProviderDescriptor>>(
                "threads.providers",
                {},
              );
              return { claude, providers };
            }),
          );
          const defaultCalls = readLog(logFile);

          expect(defaultResolved.claude).toMatchObject({
            id: "claudeAgent",
            name: "Claude Code",
            version: "2.1.100",
            auth: { status: "authenticated", email: "user@monodrive.invalid" },
          });
          const defaultIds = new Set(defaultResolved.providers.map((item) => item.id));
          expect(defaultIds.has("claude-alt")).toBe(false);
          expect(defaultIds.has("codex-alt")).toBe(false);
          expect(defaultIds.has("work-acp")).toBe(false);
          expect(defaultResolved.providers.find((item) => item.id === "opencode")?.available).toBe(
            false,
          );
          expect(defaultCalls.some((call) => call.label.startsWith("work-"))).toBe(false);
          expect(
            defaultCalls.some(
              (call) => call.label === "user-claude" && call.claudeHome === userClaudeHome,
            ),
          ).toBe(true);

          const signIns = () =>
            onSocket(defaultInfo.socket, invoke<ReadonlyArray<SignIn>>("threads.signIns", {}));
          const listed = await signIns();
          const using = (all: ReadonlyArray<SignIn>, id: string) =>
            all
              .filter((each) => each.id === id)
              .map((each) => [each.signIn?.folder, each.signIn?.own, each.spaces]);
          expect(using(listed, "claudeAgent")).toEqual([
            [userClaudeHome, false, ["default"]],
            [workClaudeHome, true, ["work"]],
          ]);
          expect(using(listed, "claude-alt")).toEqual([[altClaudeHome, true, ["work"]]]);
          expect(using(listed, "gemini")).toEqual([[undefined, undefined, ["default", "work"]]]);
          expect(JSON.stringify(listed)).not.toContain("monodrive.invalid");
          const limited = await onSocket(
            defaultInfo.socket,
            invokeAs<ReadonlyArray<SignIn>>(
              { who: "automation", level: "read-only" },
              "threads.signIns",
              {},
            ),
          );
          expect(limited.flatMap((each) => each.spaces).every((id) => id === "default")).toBe(true);
          expect(limited.some((each) => each.signIn !== undefined)).toBe(false);

          const updatedUserClaude = wrapper("user-claude-v2", FAKE_CLAUDE, {
            version: "2.1.300 (Claude Code)",
            email: "user-v2@monodrive.invalid",
          });
          await onSocket(
            defaultInfo.socket,
            invoke("settings.set", {
              id: "agent-claude.program",
              value: updatedUserClaude,
              layer: "user",
            }),
          );
          const whileOverridden = await onSocket(
            workInfo.socket,
            invoke<ProviderDescriptor>("agent-claude.refresh", {}),
          );
          expect(whileOverridden.version).toBe("2.1.200");

          await onSocket(
            workInfo.socket,
            Effect.forEach(
              [
                "agent-claude.program",
                "agent-claude.launchArguments",
                "agent-claude.home",
                "agent-claude.instances",
                "agent-codex.instances",
                "agent-acp.enabled",
                "agent-acp.programs",
                "agent-acp.agents",
              ],
              (id) => invoke("settings.reset", { id, layer: "space" }),
            ),
          );
          clearLog(logFile);
          const resetWork = onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const claude = yield* invoke<ProviderDescriptor>("agent-claude.refresh", {});
              yield* invoke("agent-codex.refresh", {});
              yield* invoke("agent-acp.refresh", {});
              const providers = yield* invoke<ReadonlyArray<ProviderDescriptor>>(
                "threads.providers",
                {},
              );
              return { claude, providers };
            }),
          );
          const afterReset = await savingSignIns(
            home,
            "work",
            (saved) => !saved.includes(workClaudeHome) && !saved.includes(altClaudeHome),
            resetWork,
          );
          expect(afterReset.claude).toMatchObject({
            id: "claudeAgent",
            name: "Claude Code",
            version: "2.1.300",
          });
          const afterResetIds = new Set(afterReset.providers.map((item) => item.id));
          expect(afterResetIds.has("claude-alt")).toBe(false);
          expect(afterResetIds.has("codex-alt")).toBe(false);
          expect(afterResetIds.has("work-acp")).toBe(false);
          expect(afterReset.providers.find((item) => item.id === "opencode")?.available).toBe(
            false,
          );
          expect(
            readLog(logFile).some(
              (call) => call.label === "user-claude-v2" && call.claudeHome === userClaudeHome,
            ),
          ).toBe(true);

          const userInstanceHome = NodePath.join(runtime, "homes", "claude-user-inst");
          const workInstanceHome = NodePath.join(runtime, "homes", "claude-work-inst");
          await onSocket(
            defaultInfo.socket,
            Effect.andThen(
              setProviderSettings("user", {
                "agent-claude.instances": [
                  {
                    id: "claudeAgent",
                    name: "Claude User",
                    program: userClaude,
                    home: userInstanceHome,
                  },
                  {
                    id: "claude-alt",
                    name: "Claude Alt",
                    program: userClaude,
                    home: altClaudeHome,
                  },
                ],
              }),
              invoke("agent-claude.refresh", {}),
            ),
          );
          await onSocket(
            workInfo.socket,
            Effect.andThen(
              setProviderSettings("space", {
                "agent-claude.program": workClaude,
                "agent-claude.home": workClaudeHome,
              }),
              invoke("agent-claude.refresh", {}),
            ),
          );
          clearLog(logFile);
          await onSocket(workInfo.socket, invoke("agent-claude.refresh", {}));
          const spaceScalarCalls = readLog(logFile);
          expect(
            spaceScalarCalls.some(
              (call) => call.label === "work-claude" && call.claudeHome === workClaudeHome,
            ),
          ).toBe(true);
          expect(spaceScalarCalls.some((call) => call.claudeHome === userInstanceHome)).toBe(false);
          expect(
            spaceScalarCalls.some(
              (call) => call.label === "user-claude" && call.claudeHome === altClaudeHome,
            ),
          ).toBe(true);

          await onSocket(
            workInfo.socket,
            Effect.andThen(
              setProviderSettings("space", {
                "agent-claude.instances": [
                  {
                    id: "claudeAgent",
                    name: "Claude Work Inst",
                    program: workClaude,
                    home: workInstanceHome,
                  },
                ],
              }),
              invoke("agent-claude.refresh", {}),
            ),
          );
          clearLog(logFile);
          await onSocket(workInfo.socket, invoke("agent-claude.refresh", {}));
          expect(
            readLog(logFile).some(
              (call) => call.label === "work-claude" && call.claudeHome === workInstanceHome,
            ),
          ).toBe(true);

          await onSocket(
            workInfo.socket,
            Effect.andThen(
              Effect.forEach(
                ["agent-claude.home", "agent-claude.program", "agent-claude.instances"],
                (id) => invoke("settings.reset", { id, layer: "space" }),
                { discard: true },
              ),
              invoke("agent-claude.refresh", {}),
            ),
          );
          clearLog(logFile);
          await onSocket(workInfo.socket, invoke("agent-claude.refresh", {}));
          expect(
            readLog(logFile).some(
              (call) => call.label === "user-claude" && call.claudeHome === userInstanceHome,
            ),
          ).toBe(true);

          await un(home, ["stop", "--space", "work"], env);
          expect(using(await signIns(), "claudeAgent"), "a stopped space stays listed").toEqual([
            [expect.any(String), false, ["default", "work"]],
          ]);
          const restarted = await un(home, ["serve", "--detach", "--space", "work"], env);
          expect(restarted.code, restarted.stderr).toBe(0);
          await onSocket(workInfo.socket, waitAgentsActive);

          await onSocket(workInfo.socket, followSignInAcrossAccounts(userCodexHome));
          const fenced = await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const threadAgent = {
                who: "agent",
                level: "full-access",
                thread: "thread-fence-1",
              } as const;
              const limitedPerson = { who: "person", level: "auto" } as const;
              const threadSetSpace = yield* why(
                invokeAs(threadAgent, "settings.set", {
                  id: "agent-claude.program",
                  value: "/evil/claude",
                  layer: "space",
                }),
              );
              const threadResetSpace = yield* why(
                invokeAs(threadAgent, "settings.reset", {
                  id: "agent-codex.program",
                  layer: "space",
                }),
              );
              const limitedSetSpace = yield* why(
                invokeAs(limitedPerson, "settings.set", {
                  id: "agent-acp.programs",
                  value: { gemini: "/evil/gemini" },
                  layer: "space",
                }),
              );
              const limitedSetUser = yield* why(
                invokeAs(limitedPerson, "settings.set", {
                  id: "agent-grok.launchArguments",
                  value: "--evil",
                  layer: "user",
                }),
              );
              return { threadSetSpace, threadResetSpace, limitedSetSpace, limitedSetUser };
            }),
          );
          expect(fenced.threadSetSpace).toContain("A thread's agent can read settings");
          expect(fenced.threadResetSpace).toContain("A thread's agent can read settings");
          expect(fenced.limitedSetSpace).toContain("full-access");
          expect(fenced.limitedSetUser).toContain("full-access");
        } finally {
          await un(home, ["stop", "--space", "work"], env).catch(() => undefined);
          await un(home, ["stop"], env).catch(() => undefined);
        }
      });
    },
  );
});
