// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/orchestrationInstructions.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import type { ProviderInteractionMode } from "@ade/orchestration-contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";

export const adeOrchestrationSections = (): ReadonlyArray<string> => [
  `## ADE

You are working in a thread of ADE, an app for working with coding agents. The \`ade\` MCP server in this session is this thread's connection to the app: its tools are the app's commands, and each call acts as this thread's agent, within what the thread's access mode allows. A refused call says why. Ordinary coding tasks need none of them.`,
];

export const ADE_ORCHESTRATION_INSTRUCTIONS = `

${adeOrchestrationSections().join("\n\n")}
`;

export const ADE_BROWSER_TOOL_INSTRUCTIONS = `

## ADE browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const ADE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## ADE devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you have the device's \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const ADE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const ADE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${ADE_DEVICE_TOOLS.map((tool) => `mcp__ade__${tool}`).join(",")}\`.`,
);

const ADE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred ADE tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any ADE tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `ade_thread_*`, `ade_project_*`, `ade_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const ADE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the ADE tools are absent and \`ADE_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$ADE_ACP_MCP_NODE" \${ADE_ACP_MCP_ENTRYPOINT:+"$ADE_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`ADE_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`ADE_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:ADE_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const ADE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## ADE interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until ADE supplies a different interaction-mode instruction.`;

const ADE_ACP_PLAN_MODE_INSTRUCTIONS = `## ADE interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until ADE supplies a different interaction-mode instruction.`;

export interface AdeAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasAdeMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function adeAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: AdeAcpInstructionState;
  readonly previousState?: AdeAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasAdeMcp === input.state.hasAdeMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? ADE_ACP_PLAN_MODE_INSTRUCTIONS
      : ADE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasAdeMcp
      ? [
          ...(input.state.hasBrowserTools ? [ADE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(input.state.hasDeviceTools ? [ADE_DEVICE_TOOL_INSTRUCTIONS] : []),
          ADE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(input.state.toolExposure === "deferred-proxy"
            ? [ADE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          ADE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  return `<ade_instructions>\n${instructions.join("\n\n")}\n</ade_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean, hasBrowserTools: boolean) =>
  ADE_ORCHESTRATION_INSTRUCTIONS +
  (hasBrowserTools ? `\n${ADE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "") +
  (hasDeviceTools ? `\n${ADE_DEVICE_TOOL_INSTRUCTIONS}\n` : "");

function prependAdeOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<ade_orchestration_instructions>${instructions.trim()}</ade_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function adeOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasAdeMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasAdeMcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? ADE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? ADE_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasDeviceTools, input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependAdeOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function adeOrchestrationSystemPrompt(
  hasAdeMcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasAdeMcp ? orchestrationInstructions(hasDeviceTools, hasBrowserTools) : undefined;
}
