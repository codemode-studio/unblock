import type { OrchestrationV2DomainEvent } from "@unblock/orchestration-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "../orchestration/Orchestrator.ts";
import * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration/ThreadManagementService.ts";
import { limitRecoveryCommand } from "../orchestration/usageLimitRecovery.ts";

const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const MAX_SLEEP_MS = 60 * 60 * 1000;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const wake = yield* Queue.sliding<void>(1);

    const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

    yield* Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? signal : Effect.void,
    ).pipe(
      Effect.catchCause(() => Effect.void),
      Effect.forkScoped,
    );

    yield* Stream.runForEach(settings.streamChanges, () => signal).pipe(
      Effect.catchCause(() => Effect.void),
      Effect.forkScoped,
    );

    const sweep = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const preferences = yield* settings.getSettings;
      const candidates = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume: preferences.autoResumeLimitedThreads,
        snooze: preferences.snoozeLimitedThreads,
      });
      let acted = false;
      for (const thread of candidates) {
        const command = limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
        );
        if (command === null) continue;
        acted = true;
        yield* Effect.gen(function* () {
          if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
            yield* orchestrator.autoArmLimitRecovery({
              commandId: command.commandId,
              threadId: command.threadId,
              limitRecovery: command.limitRecovery,
            });
          } else {
            yield* threads.dispatch(command);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      }
      if (acted) return 1_000;
      const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
      if (wakeAt === null || !Number.isFinite(wakeAt)) return null;
      const currentMs = yield* Clock.currentTimeMillis;
      return Math.max(250, Math.min(MAX_SLEEP_MS, wakeAt - currentMs));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.limit-recovery.sweep-failed", { cause }).pipe(
          Effect.as(5_000 as number | null),
        ),
      ),
    );

    yield* Effect.forever(
      Effect.gen(function* () {
        const delayMs = yield* sweep;
        if (delayMs === null) {
          yield* Queue.take(wake);
        } else {
          yield* Queue.take(wake).pipe(Effect.timeoutOption(Duration.millis(delayMs)));
        }
      }),
    ).pipe(Effect.forkScoped);
  }),
);
