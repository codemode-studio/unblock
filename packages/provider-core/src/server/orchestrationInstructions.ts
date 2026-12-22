// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/orchestrationInstructions.ts
// at commit 2623dbd0db00159e7a35cfc05083456140dd3a5b.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import type { ProviderInteractionMode } from "@unblock/orchestration-contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";
import { AGENT_FEEDBACK_INSTRUCTIONS } from "./runtimeInstructions.ts";

export const unblockOrchestrationSections = (): ReadonlyArray<string> => [
  `## Unblock

You are working in a thread of Unblock, an app for working with coding agents. The \`un\` MCP server in this session is this thread's connection to the app: its tools are the app's commands, and each call acts as this thread's agent, within what the thread's access mode allows. A refused call says why. Ordinary coding tasks need none of them.`,
  `### Delegating

- Subagents: use your own subagent tool when the child uses your agent and a model it offers. Use \`threads_delegate\` for another agent or model from \`threads_providers\`, a narrower access mode, or a separate checkout (\`isolation:"worktree"\`, read its work with \`threads_diff\` on the task's child thread).
- A delegated task goes on by default: when it ends, this thread is woken with its result, even after your turn ended. Follow its \`next\`; don't poll \`threads_taskStatus\` or wait in a loop. Use \`mode:"wait"\` only when this turn needs the result. Stop a task you no longer need with \`threads_taskCancel\`.
- As a delegated task, do the work yourself. Delegate further only when your task says to.`,
];

export const UNBLOCK_ORCHESTRATION_INSTRUCTIONS = `

${unblockOrchestrationSections().join("\n\n")}
`;

export const UNBLOCK_BROWSER_TOOL_INSTRUCTIONS = `

## Unblock browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const UNBLOCK_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## Unblock devices

For an iOS Simulator or Android Emulator (local or SSH host like a remote Mac), use device tools so the user can watch in the Device panel.${loadTools}
1. Call \`device_list\` unless you have \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both; it returns a bound \`agent-device\` command (call again if lost). Run it for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; snapshots, screenshots and input need \`open <app>\` first (\`help <command>\` lists options).
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, project test runners, and what agent-device cannot do (e.g. \`simctl addmedia\`, \`simctl keychain add-root-cert\`). These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. On rejected or stale selectors/inputs, recheck and try another bound approach without asking; if two delivered inputs have no effect, report it and move on to other checks. On other failures, quote the error and try its advice once, never reusing or closing another session unless the user explicitly asked; if it still fails, report and stop unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const UNBLOCK_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const UNBLOCK_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${UNBLOCK_DEVICE_TOOLS.map((tool) => `mcp__un__${tool}`).join(",")}\`.`,
);

const UNBLOCK_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred Unblock tools: only the thread tools, `searchTools` and `callTool` are listed. Find any other Unblock tool with `searchTools` (such as `{\"query\":\"list projects\"}`), which gives its schema, and run it with `callTool({ name, arguments })`.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const UNBLOCK_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the Unblock tools are absent and \`UNBLOCK_ACP_MCP_NODE\` is present, call them through the terminal. Find a tool with \`ELECTRON_RUN_AS_NODE=1 "$UNBLOCK_ACP_MCP_NODE" \${UNBLOCK_ACP_MCP_ENTRYPOINT:+"$UNBLOCK_ACP_MCP_ENTRYPOINT"} acp-mcp-call searchTools '{"query":"list threads"}'\` (\`UNBLOCK_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable), then run it the same way with \`acp-mcp-call <tool> '<json>'\`, such as \`acp-mcp-call threads_list '{}'\`. On Windows, run \`UNBLOCK_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{"query":"list threads"}' | & $env:UNBLOCK_ACP_MCP_CALL searchTools -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const UNBLOCK_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Unblock interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Unblock supplies a different interaction-mode instruction.`;

const UNBLOCK_ACP_PLAN_MODE_INSTRUCTIONS = `## Unblock interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Unblock supplies a different interaction-mode instruction.`;

export interface UnblockAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasUnblockMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function unblockAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: UnblockAcpInstructionState;
  readonly previousState?: UnblockAcpInstructionState;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasUnblockMcp === input.state.hasUnblockMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? UNBLOCK_ACP_PLAN_MODE_INSTRUCTIONS
      : UNBLOCK_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasUnblockMcp
      ? [
          ...(input.state.hasBrowserTools ? [UNBLOCK_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(input.state.hasDeviceTools ? [UNBLOCK_DEVICE_TOOL_INSTRUCTIONS] : []),
          UNBLOCK_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(input.state.toolExposure === undefined
            ? []
            : [UNBLOCK_ACP_DEFERRED_PROXY_INSTRUCTIONS]),
          UNBLOCK_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  return `<un_instructions>\n${instructions.join("\n\n")}\n</un_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const UNBLOCK_PROMPT_START = /^<un(?:_orchestration)?_instructions>/;
const UNBLOCK_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<un(?:_orchestration)?_instructions>[\s\S]*?<\/un(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
const UNBLOCK_RUNTIME_START = "<runtime_info>In case you're asked: you are running in Unblock";
const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS).filter((line) => line !== "");

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isUnblockRuntimeBlock(text: string): boolean {
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  const rest = skipSection(
    text.slice(infoEnd + "</runtime_info>".length).trimStart(),
    "<pull_request_linking>",
    "</pull_request_linking>",
  );
  if (rest === null) return false;
  const feedback = FEEDBACK_LINES.find((line) => rest.startsWith(line)) ?? "";
  return (
    skipSection(
      rest.slice(feedback.length).trimStart(),
      "<workspace_folders>",
      "</workspace_folders>",
    ) === ""
  );
}

/** Whether text opens like Unblock's prompt envelope, before its end has been seen. */
export function startsWithUnblockPromptInstructions(text: string): boolean {
  return UNBLOCK_PROMPT_START.test(text);
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainUnblockPromptInstructions(text: string): boolean {
  return UNBLOCK_PROMPT_START.test(text) || text.includes(UNBLOCK_RUNTIME_START);
}

/** Where the user's text ends before a trailing runtime block, or -1 when the text ends otherwise. */
export function unblockRuntimeSuffixStart(text: string): number {
  const start = text.lastIndexOf(UNBLOCK_RUNTIME_START);
  if (start === -1 || !isUnblockRuntimeBlock(text.slice(start))) return -1;
  return text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length;
}

/** Unwraps Unblock's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripUnblockPromptInstructions(text: string): string {
  if (UNBLOCK_PROMPT_START.test(text)) {
    const match = UNBLOCK_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text);
    return match?.[1] ?? match?.[2] ?? text;
  }
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const end = unblockRuntimeSuffixStart(text);
  return end === -1 ? text : text.slice(0, end);
}

const orchestrationInstructions = (hasDeviceTools: boolean, hasBrowserTools: boolean) =>
  UNBLOCK_ORCHESTRATION_INSTRUCTIONS +
  (hasBrowserTools ? `\n${UNBLOCK_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "") +
  (hasDeviceTools ? `\n${UNBLOCK_DEVICE_TOOL_INSTRUCTIONS}\n` : "");

function prependUnblockOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<un_orchestration_instructions>${instructions.trim()}</un_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function unblockOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasUnblockMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasUnblockMcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? UNBLOCK_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? UNBLOCK_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasDeviceTools, input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependUnblockOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function unblockOrchestrationSystemPrompt(
  hasUnblockMcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasUnblockMcp ? orchestrationInstructions(hasDeviceTools, hasBrowserTools) : undefined;
}
