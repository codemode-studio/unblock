// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/provider/CodexDeveloperInstructions.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import type { AgentFeedbackMode } from "@unblock/orchestration-contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "@unblock/effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@unblock/provider-core/server/runtimeInstructions";

import {
  UNBLOCK_BROWSER_TOOL_INSTRUCTIONS,
  UNBLOCK_DEVICE_TOOL_INSTRUCTIONS,
  unblockOrchestrationSections,
} from "@unblock/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface UnblockToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | UnblockToolAvailability,
): UnblockToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: UnblockToolAvailability): string =>
  [
    tools.browser ? UNBLOCK_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? UNBLOCK_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | UnblockToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      unblockOrchestrationSections().map((section, index) => [
        `un_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    un_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { un_tools: { kind: "application", value: tools } } : {}),
  };
}
