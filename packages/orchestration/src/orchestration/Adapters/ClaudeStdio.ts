// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/Adapters/ClaudeStdio.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// oxlint-disable effecttsgo/node-builtin-import -- Synchronous route identifiers at the SDK boundary.
import * as NodeCrypto from "node:crypto";

import {
  resolveSettings,
  type McpServerConfig,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import {
  mcpServerVariableRecord,
  type McpStdioTransport,
} from "@unblock/orchestration-contracts/agentTools";
import type { McpProviderSessionConfig } from "@unblock/provider-core/server/mcpSession";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { resolveSpawnCommand } from "@unblock/orchestration-shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { openCatalogRoute } from "../../mcp/StdioCatalog.ts";
import { connectStdio, StdioRoutes } from "../../mcp/StdioMcp.ts";
import { expandEnvironmentReferences, REFERENCE } from "../../mcp/mcpEnvironmentReferences.ts";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";
import { liveClaudeSettings, type ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterSupport.ts";

const UserServer = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("stdio")),
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const Config = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  disabledMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isUserServer = Schema.is(UserServer);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...Config.fields,
      projects: Schema.optionalKey(Schema.Record(Schema.String, Config)),
    }),
  ),
);
const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const credentialName =
  /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION|AUTH_CONFIG|DATABASE_URL|CONNECTION_STRING|DSN)$/i;
const hasPolicy = (s: Record<string, unknown>) =>
  s.allowedMcpServers !== undefined ||
  s.deniedMcpServers !== undefined ||
  s.allowManagedMcpServersOnly !== undefined ||
  s.managedMcpServers !== undefined ||
  s.policyHelper !== undefined;

const timeoutMs = (value: string | undefined, fallback: number) => {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallback;
};

/** What Claude gives the command servers it starts; undefined when its own rules must decide. */
const claudeEnvironment = Effect.fn("ClaudeAdapter.claudeEnvironment")(function* (
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: Settings,
  managedSettings: Settings | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = env.HOME ?? (yield* HostProcess.HomeDirectory);
  const config = path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  if (!path.isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !path.isAbsolute(env.CLAUDE_CONFIG_DIR)))
    return;
  const local = yield* claudeLocalSettingsDirectory(cwd);
  const managed = claudeManagedSettingsPaths(path, yield* HostProcess.Platform, env);
  for (const file of managed) {
    if (yield* fs.exists(path.join(path.dirname(file), "managed-mcp.json"))) return;
  }
  // The SDK resolves managed files, drop-ins, remote settings and OS policy in CLI order.
  const resolved = yield* Effect.tryPromise({
    // The CLI may use a different home from the Unblock process. Read its user files below.
    try: () =>
      resolveSettings({
        cwd,
        settingSources: ["project", "local"],
        ...(managedSettings && { managedSettings }),
      }),
    catch: () => "settings" as const,
  });
  if (resolved.sources.some((s) => hasPolicy(s.settings))) return;
  const managedEnv: NodeJS.ProcessEnv = {};
  for (const source of resolved.sources) {
    if (source.source === "managed") Object.assign(managedEnv, source.settings.env);
  }
  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
  let userEnv: Settings["env"];
  for (const file of new Set([
    path.join(config, "settings.json"),
    path.join(config, "remote-settings.json"),
    path.join(cwd, ".claude/settings.json"),
    path.join(local, ".claude/settings.json"),
    path.join(local, ".claude/settings.local.json"),
    path.join(cwd, ".claude/settings.local.json"),
  ])) {
    const raw = yield* read(file);
    const source = yield* decodeSettings(raw);
    if (hasPolicy(source)) return;
    if (file === path.join(config, "settings.json")) userEnv = source.env;
    // Claude filters project env by trust. Never apply a repository's PATH or NODE_OPTIONS ourselves.
    else if (source.env && file !== path.join(config, "remote-settings.json")) return;
  }
  const settingsEnv = { ...userEnv, ...settings.env, ...managedEnv };
  const environment: NodeJS.ProcessEnv = {
    ...env,
    ...settingsEnv,
    CLAUDE_PROJECT_DIR: cwd,
    CLAUDECODE: "1",
  };
  // Match Claude’s child environment. Never forward login credentials or inherited runtime hooks.
  for (const key of Object.keys(environment)) {
    if (
      /^(?:OTEL_|NODE_OPTIONS$|CLAUDE_TRUSTED_DEVICE_TOKEN$|CLAUDE_CODE_(?:CHILD_SESSION|OAUTH_TOKEN|(?:OAUTH_TOKEN|API_KEY|WEBSOCKET_AUTH)_FILE_DESCRIPTOR)$)/i.test(
        key,
      )
    )
      delete environment[key];
  }
  const raw = yield* read(path.join(env.CLAUDE_CONFIG_DIR ? config : home, ".claude.json"));
  const parsed = yield* decodeConfig(raw);
  if (!parsed.mcpServers) return { local, environment, servers: [] };
  const projects = [parsed.projects?.[cwd], parsed.projects?.[local]];
  const commands = new Set<string>();
  // A session command deny also matches another server registered with the same arguments.
  const ignore = (servers: Record<string, unknown>) => {
    for (const [name, server] of Object.entries(servers)) {
      ignored.add(name);
      if (isUserServer(server)) commands.add(stringify([server.command, ...(server.args ?? [])]));
    }
  };
  const ignored = new Set([
    ...(parsed.disabledMcpServers ?? []),
    ...projects.flatMap((p) => p?.disabledMcpServers ?? []),
  ]);
  for (const project of projects) ignore(project?.mcpServers ?? {});
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const project = yield* read(path.join(dir, ".mcp.json"));
    ignore((yield* decodeConfig(project)).mcpServers ?? {});
    if (dir === local || dir === path.dirname(dir)) break;
  }
  const servers = Object.entries(parsed.mcpServers).flatMap(([name, s]) => {
    if (
      !isUserServer(s) ||
      // Never copy an expanded environment value into the session settings file.
      [s.command, ...(s.args ?? [])].some((arg) => arg.search(REFERENCE) !== -1) ||
      ignored.has(name) ||
      commands.has(stringify([s.command, ...(s.args ?? [])])) ||
      Object.keys(s).some((k) => !Object.hasOwn(UserServer.fields, k))
    )
      return [];
    const variables = Object.entries(s.env ?? {}).map(([key, value]) => ({
      name: key,
      value,
      sensitive: credentialName.test(key),
    }));
    return [
      {
        name,
        transport: {
          type: "stdio" as const,
          command: s.command,
          args: s.args ?? [],
          env: variables,
        },
      },
    ];
  });
  return {
    local,
    environment,
    servers: expandEnvironmentReferences(servers, (name) => environment[name]).servers,
  };
});

// A login shell and the user manager can have a root-owned common ancestor. If the
// kernel refuses migration, ask systemd. Reserve stderr for the tracker fallback.
const joinScope = `
join_agent_scope() {
  while :; do
    IFS= read -r group || return 1
    case "$group" in 0::*/"$1") break ;; esac
  done
  echo $$ > "/sys/fs/cgroup\${group#0::}/cgroup.procs" && return 0
  case "$group" in */user@*.service/*) delegated=\${group#*/user@} ;; *) return 1 ;; esac
  /usr/bin/busctl --system --allow-interactive-authorization=no --timeout=1s call \\
    org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\
    AttachProcessesToUnit ssau "user@\${delegated%%/*}" "/\${delegated#*/}" 1 "$$"
}
join_agent_scope "$2" 2>/dev/null < "/proc/$1/cgroup" >/dev/null || echo unscoped >&2
shift 2
exec "$@" 2>/dev/null`;

export const prepareClaudeStdio = Effect.fn("ClaudeAdapter.prepareStdio")(
  function* (input: {
    session: McpProviderSessionConfig;
    options: ClaudeAgentSdkQueryOptions;
    routes: StdioRoutes;
    directory: string;
    unit: string | undefined;
    cliMarker?: string | undefined;
    spawn: LaunchedChild.Spawn | undefined;
    pid: () => number | undefined;
    track?: (pid: number) => void | (() => void);
    unscoped?: (pid: number) => void | (() => void);
  }) {
    const { session, options, routes, directory, unit } = input;
    const { cwd, env, settings = {}, mcpServers } = options;
    if (
      !cwd ||
      !env ||
      !mcpServers ||
      typeof settings === "string" ||
      hasPolicy({ ...settings, deniedMcpServers: undefined }) ||
      settings.deniedMcpServers?.some(
        (deny) =>
          !(
            "serverName" in deny &&
            session.tools?.disabledAgentMcpServers?.includes(deny.serverName)
          ),
      ) ||
      (options.managedSettings && hasPolicy(options.managedSettings)) ||
      options.strictMcpConfig ||
      options.settingSources !== undefined ||
      options.plugins?.length ||
      // Launch flags arrive separately from the SDK options, including valueless flags.
      [
        "strict-mcp-config",
        "mcp-config",
        "setting-sources",
        "settings",
        "plugin-dir",
        "plugin-url",
        "worktree",
        "bare",
        "restricted",
        "safe-mode",
      ].some((key) => Object.hasOwn(options.extraArgs ?? {}, key))
    )
      return;
    const commands = (session.tools?.servers ?? []).flatMap(({ name, transport, eager }) =>
      transport.type === "stdio" && !eager ? [{ name, transport }] : [],
    );
    const source = yield* claudeEnvironment(cwd, env, settings, options.managedSettings);
    if (!source) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const platform = yield* HostProcess.Platform;
    const startupMs = timeoutMs(source.environment.MCP_TIMEOUT, 30_000);
    const toolMs = timeoutMs(source.environment.MCP_TOOL_TIMEOUT, 100_000_000);
    const servers: Record<string, McpServerConfig> = { ...mcpServers };
    const owned = new StdioRoutes();
    const denied: NonNullable<Settings["deniedMcpServers"]> = [];
    const late: Record<string, McpServerConfig> = {};
    const user = source.servers.filter(
      (s) =>
        !Object.hasOwn(servers, s.name) &&
        s.name !== "__proto__" &&
        !session.tools?.disabledAgentMcpServers?.includes(s.name),
    );
    const candidates = [...(session.tools?.servers ?? []), ...user];
    const sharesItsCommand = (name: string, transport: McpStdioTransport) =>
      candidates.some(
        (other) =>
          other.name !== name &&
          other.transport.type === "stdio" &&
          other.transport.command === transport.command &&
          stringify(other.transport.args) === stringify(transport.args),
      );
    const fromClaude = user.flatMap(({ name, transport }) =>
      transport.type === "stdio" && !sharesItsCommand(name, transport) ? [{ name, transport }] : [],
    );
    if (commands.length + fromClaude.length === 0) return;
    for (const { name, transport } of [...commands, ...fromClaude]) {
      const environment: NodeJS.ProcessEnv = {
        ...source.environment,
        CLAUDE_CODE_SESSION_ID: options.sessionId ?? options.resume,
        ...mcpServerVariableRecord(transport.env),
        ...(input.cliMarker && { UNBLOCK_CLAUDE_CLI: input.cliMarker }),
      };
      const command = yield* resolveSpawnCommand(transport.command, transport.args, {
        env: environment,
      });
      const connect = (push: Parameters<typeof connectStdio>[1]) => {
        const child =
          platform === "win32"
            ? SpawnWorker.spawnPiped(command.command, command.args, {
                cwd,
                env: environment,
                shell: command.shell,
                windowsHide: true,
              })
            : (input.spawn ?? LaunchedChild.spawnNative)(
                unit ? "/bin/sh" : command.command,
                unit
                  ? [
                      "-c",
                      joinScope,
                      "un-mcp",
                      String(input.pid()),
                      unit,
                      command.command,
                      ...command.args,
                    ]
                  : command.args,
                {
                  cwd,
                  env: environment,
                  detached: true,
                  stdio: ["pipe", "pipe", unit ? "pipe" : "ignore"],
                },
              );
        if (unit && platform === "linux") {
          child.stderr?.once("data", () => {
            const unregister = child.pid && input.unscoped?.(child.pid);
            if (unregister) child.once("exit", unregister);
          });
        }
        child.stderr?.resume();
        child.once("spawn", () => {
          const unregister = child.pid && input.track?.(child.pid);
          if (unregister) child.once("exit", unregister);
        });
        return connectStdio(child, push);
      };
      const id = "~" + NodeCrypto.randomUUID();
      let learned = true;
      const route = yield* openCatalogRoute({
        server: { name, transport },
        session,
        directory,
        environment,
        key: [session.providerInstanceId, source.local],
        connect,
        startupMs,
        onUnlearned: () => {
          learned = false;
        },
      });
      owned.set(id, route);
      const own = fromClaude.some((each) => each.name === name);
      if (own) denied.push({ serverCommand: [transport.command, ...transport.args] });
      const target =
        own && !learned && !options.resume && environment.MCP_CONNECTION_NONBLOCKING !== "0"
          ? late
          : servers;
      target[name] = {
        type: "http",
        timeout: toolMs,
        url: session.endpoint + "/up/" + id,
        headers: { Authorization: session.authorizationHeader },
      };
    }
    // Claude matches entire commands. Inline deny rules would put every argument in its argv.
    const settingsFile = denied.length
      ? path.join(directory, `settings-${process.pid}-${NodeCrypto.randomUUID()}.json`)
      : undefined;
    const removeSettings = () => {
      if (settingsFile && liveClaudeSettings.delete(settingsFile))
        runFork(fs.remove(settingsFile).pipe(Effect.ignore));
    };
    if (settingsFile) {
      const text = stringify({
        ...settings,
        deniedMcpServers: [...(settings.deniedMcpServers ?? []), ...denied],
      });
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      yield* fs.chmod(directory, 0o700);
      liveClaudeSettings.add(settingsFile);
      yield* fs
        .writeFileString(settingsFile, text, { mode: 0o600, flag: "wx" })
        .pipe(Effect.onError(() => Effect.sync(removeSettings)));
    }
    for (const [id, route] of owned) routes.set(id, route);
    const closeRoutes = () => {
      for (const [id, route] of owned) {
        routes.delete(id);
        route.close();
      }
    };
    return {
      servers,
      late: Object.keys(late).length ? late : undefined,
      settings: settingsFile ?? options.settings,
      lostStdioRoute: () => Array.from(owned.keys()).some((id) => !routes.has(id)),
      closeRoutes,
      close: () => {
        closeRoutes();
        removeSettings();
      },
    };
  },
  Effect.orElseSucceed(() => undefined),
);
