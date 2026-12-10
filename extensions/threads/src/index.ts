import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
  ResponseStreamingMode,
  ServerSettingsError,
} from "@ade/orchestration-contracts";
import * as OrchestrationRuntime from "@ade/orchestration/host/OrchestrationRuntime";
import type { McpThreadInvocationScope } from "@ade/orchestration/mcp/McpInvocationContext";
import * as ProjectStore from "@ade/orchestration/orchestration-v2/ProjectStore";
import * as OrchestrationEventStore from "@ade/orchestration/persistence/OrchestrationEventStore";
import type * as ProviderAdapter from "@ade/provider-core/server/ProviderAdapter";
import { DataDirectory, Extension, Setting, Stream } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { register } from "./commands.ts";
import { keepInSync } from "./providers.ts";
import * as ShellStream from "./shellStream.ts";
import * as ThreadStream from "./threadStream.ts";

const ResponseStreaming = Setting.make("threads.responseStreaming", {
  title: "How an agent's answer streams in",
  description: "By paragraph, or the whole turn at once.",
  schema: ResponseStreamingMode,
  default: DEFAULT_SERVER_SETTINGS.responseStreamingMode,
});

const ContinueAfterRestart = Setting.make("threads.continueAfterRestart", {
  title: "Continue threads after the kernel restarts",
  description: "Runs a restart cut short pick up where they stopped.",
  schema: Schema.Boolean,
  default: DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate,
});

const Shell = Stream.make("threads.shell", {
  title: "Threads",
  description: "The active threads and their status: a snapshot, then each change.",
  input: ShellStream.Input,
  item: OrchestrationV2ShellStreamItem,
  access: "read",
});

const Thread = Stream.make("threads.thread", {
  title: "A thread",
  description:
    "One thread: a snapshot, then its events and text deltas in order. Pass acceptBoundedSnapshot and acceptTextDeltas, as the app does.",
  input: ThreadStream.Input,
  item: OrchestrationV2ThreadStreamItem,
  access: "read",
});

const MACHINE = EnvironmentId.make("machine:local");
const MCP_SERVER_NOT_BUILT = "http://ade-mcp.invalid/mcp";

const mcpCredentials = () => {
  const issued = new Map<string, McpThreadInvocationScope>();
  return {
    issue: ({ threadId, providerInstanceId, subagent }) =>
      Effect.sync(() => {
        const token = NodeCrypto.randomBytes(32).toString("base64url");
        const providerSessionId = `mcp:${threadId}:${NodeCrypto.randomUUID()}`;
        issued.set(token, {
          capabilities: new Set(),
          issuedAt: Date.now(),
          requestNamespace: providerSessionId,
          thread: {
            threadId,
            providerSessionId,
            providerInstanceId,
            ...(subagent === undefined ? {} : { subagent }),
          },
        });
        return {
          config: {
            environmentId: MACHINE,
            threadId,
            providerSessionId,
            providerInstanceId,
            endpoint: MCP_SERVER_NOT_BUILT,
            authorizationHeader: `Bearer ${token}`,
            browserToolsAvailable: false,
          },
        };
      }),
    resolve: (token) => Effect.sync(() => issued.get(token)),
  } satisfies OrchestrationRuntime.OrchestrationRuntimeOptions["mcp"];
};

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(ResponseStreaming);
    yield* Setting.declare(ContinueAfterRestart);
    const settings = yield* Setting.Settings;
    const { path: folder } = yield* DataDirectory;

    const adapters: Array<ProviderAdapter.ProviderAdapterV2["Service"]> = [];
    yield* keepInSync(adapters);

    const runtime = OrchestrationRuntime.layer({
      baseDir: folder,
      cwd: folder,
      environmentId: MACHINE,
      adapters,
      settings: Effect.all({
        responseStreamingMode: Setting.get(ResponseStreaming),
        continueThreadsAfterServerUpdate: Setting.get(ContinueAfterRestart),
      }).pipe(
        Effect.map((chosen) => ({
          ...DEFAULT_SERVER_SETTINGS,
          ...chosen,
          providerInstances: Object.fromEntries(
            adapters.map((adapter) => [
              adapter.instanceId,
              { driver: adapter.driver, enabled: true },
            ]),
          ),
        })),
        Effect.provideService(Setting.Settings, settings),
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({ settingsPath: "threads", operation: "normalize", cause }),
        ),
      ),
      mcp: mcpCredentials(),
    });
    const services = yield* Layer.build(
      Layer.mergeAll(OrchestrationEventStore.layer, ProjectStore.layer).pipe(
        Layer.provideMerge(runtime),
      ),
    );

    yield* register.pipe(Effect.provideContext(services));
    yield* Stream.handle(Shell, (input, { after }) => ShellStream.subscribe(input, after)).pipe(
      Effect.provideContext(services),
    );
    yield* Stream.handle(Thread, (input, { after }) => ThreadStream.subscribe(input, after)).pipe(
      Effect.provideContext(services),
    );
  }),
});
