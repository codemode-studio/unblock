// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/observability/Metrics.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import { dual } from "effect/Function";

import { compactMetricAttributes, outcomeFromExit } from "./Attributes.ts";

export const rpcRequestsTotal = Metric.counter("ade_rpc_requests_total", {
  description: "Total RPC requests handled by the websocket RPC server.",
  incremental: true,
});

export const rpcRequestDuration = Metric.timer("ade_rpc_request_duration", {
  description: "RPC request handling duration.",
});

const orchestrationCommandsTotal = Metric.counter("ade_orchestration_commands_total", {
  description: "Total orchestration commands dispatched, by outcome.",
  incremental: true,
});

const orchestrationCommandDuration = Metric.timer("ade_orchestration_command_duration", {
  description: "Orchestration command handling duration, excluding thread dispatch lock wait.",
});

export const orchestrationEffectClaimsTotal = Metric.counter(
  "ade_orchestration_effect_claims_total",
  {
    description: "Total completed orchestration effect outbox claim attempts by result.",
    incremental: true,
  },
);

export const orchestrationEffectQueueWait = Metric.timer("ade_orchestration_effect_queue_wait", {
  description:
    "Time from an orchestration effect's temporal availability until claim, including same-thread blocking.",
});

// A failed batch (transport errors and 408/429/500/502/503/504 after 3 retries) is dropped with
// every push for the next 60 s, logged only at Debug. Incremental exports it as a monotonic counter.
export const otlpExportAttemptFailuresTotal = Metric.counter(
  "ade_otlp_export_attempt_failures_total",
  {
    description:
      "Failed OTLP export attempts by signal and reason. Retries count too, so a dropped batch counts up to four.",
    incremental: true,
  },
);

export const providerSessionsTotal = Metric.counter("ade_provider_sessions_total", {
  description: "Total provider session lifecycle operations.",
  incremental: true,
});

export const providerTurnsTotal = Metric.counter("ade_provider_turns_total", {
  description: "Total provider turn lifecycle operations.",
  incremental: true,
});

export const providerTurnDuration = Metric.timer("ade_provider_turn_duration", {
  description: "Time for the provider adapter to start a turn, not how long the turn runs.",
});

// OTLP carries the unit, and Prometheus names the series by it: a unitless gauge gains `_ratio`.
export const serverResidentBytes = Metric.gauge("ade_server_resident_bytes", {
  description: "Resident memory of the server process.",
  attributes: { unit: "By" },
});

export const serverHeapUsedBytes = Metric.gauge("ade_server_heap_used_bytes", {
  description: "JavaScript heap in use by the server process.",
  attributes: { unit: "By" },
});

export const serverCpuUtilization = Metric.gauge("ade_server_cpu_utilization", {
  description: "CPU time the server used per second over the last sample; 1 is one full core.",
});

export const serverEventLoopUtilization = Metric.gauge("ade_server_event_loop_utilization", {
  description: "Share of the last sample the server's event loop spent busy.",
});

export const serverEventLoopDelayMax = Metric.gauge("ade_server_event_loop_delay_max", {
  description: "Longest event loop delay over the last sample.",
  attributes: { unit: "ms" },
});

export const runsTotal = Metric.counter("ade_runs_total", {
  description: "Runs that finished, by outcome. A later rollback does not count again.",
  incremental: true,
});

export const runDuration = Metric.timer("ade_run_duration", {
  description: "Wall time of a run, from when it started to its terminal status.",
});

export const runQueueWait = Metric.timer("ade_run_queue_wait", {
  description: "Time a run waited between being requested and starting.",
});

export const gitCommandsTotal = Metric.counter("ade_git_commands_total", {
  description: "Total git commands executed by the server runtime.",
  incremental: true,
});

export const gitCommandDuration = Metric.timer("ade_git_command_duration", {
  description: "Git command execution duration.",
});

export const terminalSessionsTotal = Metric.counter("ade_terminal_sessions_total", {
  description: "Total terminal sessions started.",
  incremental: true,
});

export const webhookDeliveriesTotal = Metric.counter("ade_webhook_deliveries_total", {
  description: "Webhook requests handled, by outcome and source.",
  incremental: true,
});

export const webhookDeliveryDuration = Metric.timer("ade_webhook_delivery_duration", {
  description: "Time to verify, log, and enqueue one webhook request.",
});

export const webhookHeldDelay = Metric.timer("ade_webhook_held_delay", {
  description:
    "Time between the relay receiving a webhook request and the environment handling it.",
});

export const webhookRunsTotal = Metric.counter("ade_webhook_runs_total", {
  description: "Runs started from webhook deliveries, by outcome.",
  incremental: true,
});

export const secretRequestsTotal = Metric.counter("ade_secret_requests_total", {
  description: "Secrets agents asked users for, by how each request ended.",
  incremental: true,
});

export const secretRefsConsumedTotal = Metric.counter("ade_secret_refs_consumed_total", {
  description: "Secret refs tools tried to use, by result.",
  incremental: true,
});

export const metricAttributes = (
  attributes: Readonly<Record<string, unknown>>,
): ReadonlyArray<[string, string]> => Object.entries(compactMetricAttributes(attributes));

export const increment = (
  metric: Metric.Metric<number, unknown>,
  attributes: Readonly<Record<string, unknown>>,
  amount = 1,
) => Metric.update(Metric.withAttributes(metric, metricAttributes(attributes)), amount);

export interface WithMetricsOptions {
  readonly counter?: Metric.Metric<number, unknown>;
  readonly timer?: Metric.Metric<Duration.Duration, unknown>;
  readonly attributes?:
    | Readonly<Record<string, unknown>>
    | (() => Readonly<Record<string, unknown>>);
  readonly outcomeAttributes?: (
    outcome: ReturnType<typeof outcomeFromExit>,
  ) => Readonly<Record<string, unknown>>;
}

const recordMetrics =
  /* Instrumentation must not create its own span for every recorded operation. */
  Effect.fnUntraced(function* (
    options: WithMetricsOptions,
    startedAt: bigint,
    exit: Exit.Exit<unknown, unknown>,
  ) {
    const duration = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt);
    const baseAttributes =
      typeof options.attributes === "function" ? options.attributes() : (options.attributes ?? {});

    if (options.timer) {
      yield* Metric.update(
        Metric.withAttributes(options.timer, metricAttributes(baseAttributes)),
        duration,
      );
    }

    if (options.counter) {
      const outcome = outcomeFromExit(exit);
      yield* Metric.update(
        Metric.withAttributes(
          options.counter,
          metricAttributes({
            ...baseAttributes,
            outcome,
            ...(options.outcomeAttributes ? options.outcomeAttributes(outcome) : {}),
          }),
        ),
        1,
      );
    }
  });

// Monotonic timing ignores clock corrections; exit finalizers count interruptions.
const withMetricsImpl = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: WithMetricsOptions,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Clock.monotonicTimeNanos, (startedAt) =>
    Effect.onExit(effect, (exit) => recordMetrics(options, startedAt, exit)),
  );

export const withMetrics: {
  (
    options: WithMetricsOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, options: WithMetricsOptions): Effect.Effect<A, E, R>;
} = dual(2, withMetricsImpl);

// Shaped as an `Effect.fn` combinator: the command is the instrumented function's argument.
export const withCommandMetrics = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  command: { readonly type: string },
): Effect.Effect<A, E, R> =>
  withMetrics(effect, {
    counter: orchestrationCommandsTotal,
    timer: orchestrationCommandDuration,
    attributes: { commandType: command.type },
  });
