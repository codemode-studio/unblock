import * as NodeOS from "node:os";

import { query as claudeQuery, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@unblock/orchestration-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import {
  type ClaudeScopedLimitNames,
  recordClaudeUsageResponse,
} from "../provider/claudeUsageLimits.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";

const USAGE_PROBE_TIMEOUT = "10 seconds";

const waitForAbort = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

export const probeClaudeUsageLimits = Effect.fn("orchestration.probeClaudeUsageLimits")(function* (
  settings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>,
) {
  const claudeEnv = yield* makeClaudeEnvironment(settings, environment);
  const executablePath = yield* resolveClaudeSdkExecutablePath(settings.binaryPath, claudeEnv);
  const abort = new AbortController();
  const stop = Effect.sync(() => {
    if (!abort.signal.aborted) abort.abort();
  });

  const run = Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        const idlePrompt: AsyncIterable<SDKUserMessage> = {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              await waitForAbort(abort.signal);
              return { done: true, value: undefined };
            },
          }),
        };
        const q = claudeQuery({
          prompt: idlePrompt,
          options: {
            cwd: NodeOS.tmpdir(),
            pathToClaudeCodeExecutable: executablePath,
            env: claudeEnv,
            abortController: abort,
            settingSources: [],
            tools: [],
            strictMcpConfig: true,
            persistSession: false,
            stderr: () => {},
          },
        });
        await q.initializationResult();
        return q;
      },
      catch: () => undefined,
    }),
    (q) =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const response = yield* Effect.tryPromise({
          try: () =>
            q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
              skipBehaviors: true,
            }),
          catch: () => undefined,
        });
        if (!response.rate_limits_available || !response.rate_limits) {
          return undefined;
        }
        return yield* recordClaudeUsageResponse(scopedLimitNames, {
          response: {
            rate_limits_available: response.rate_limits_available,
            rate_limits: response.rate_limits,
          },
          checkedAt,
        });
      }),
    (q) =>
      stop.pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              q.close();
              await q[Symbol.asyncDispose]?.();
            },
            catch: () => undefined,
          }).pipe(Effect.timeout("2 seconds"), Effect.ignore),
        ),
      ),
  );

  return yield* run.pipe(
    Effect.ensuring(stop),
    Effect.timeout(USAGE_PROBE_TIMEOUT),
    Effect.orElseSucceed(() => undefined),
  );
});
