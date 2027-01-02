// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/orchestrationInstructions.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

// oxlint-disable-next-line effecttsgo/node-builtin-import -- prompts are wrapped synchronously; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";
import type { ProviderInteractionMode } from "@unblock/orchestration-contracts/providerPolicy";
import type { McpToolExposureMode } from "./mcpSession.ts";
import { AGENT_FEEDBACK_INSTRUCTIONS } from "./runtimeInstructions.ts";

export const unblockOrchestrationSections = (): ReadonlyArray<string> => [
  `## Unblock

You are working in a thread of Unblock, an app for working with coding agents. The \`un\` MCP server in this session is this thread's connection to the app: its tools are the app's commands, for threads and their worktrees, the inbox, schedules and other automations, workflows, bots, the shared browser and devices, settings, themes, shortcuts, extensions and linked machines. When the user asks about one of these or about Unblock, search these tools by what they do before you answer, use a tool of your own or say it can't be done. Ordinary coding tasks need none of them. Each call acts as this thread's agent, within what the thread's access mode allows. A refused call says why.

When you need a key, token or password from the user, ask with \`threads_requestSecret\`, never in chat.`,
  `### Delegating

- Subagents: use your own subagent tool when the child uses your agent and a model it offers. Use \`threads_delegate\` for another agent or model from \`threads_providers\`, a narrower access mode, or a separate checkout (\`isolation:"worktree"\`, read its work with \`threads_diff\` on the task's child thread).
- A delegated task goes on by default: when it ends, this thread is woken with its result, even after your turn ended. Follow its \`next\`; don't poll \`threads_taskStatus\` or wait in a loop. Use \`mode:"wait"\` only when this turn needs the result. Stop a task you no longer need with \`threads_taskCancel\`.
- As a delegated task, do the work yourself. Delegate further only when your task says to.`,
  `### Showing a page

Answer data with a trend or comparison with a chart, and show any visual asked for right here in the thread: check the HTML with \`threads_previewHtml\`, then show it with \`threads_renderHtml\`. It draws live in the user's own theme, with nothing to press. Don't open it in a browser, or give its path or source instead.`,
];

export const UNBLOCK_ORCHESTRATION_INSTRUCTIONS = `

${unblockOrchestrationSections().join("\n\n")}
`;

export const UNBLOCK_BROWSER_TOOL_INSTRUCTIONS = `

## Unblock browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const UNBLOCK_DEVICE_TOOLS = [
  "device_list",
  "device_open",
  "device_snapshot",
  "device_act",
  "device_screenshot",
  "device_close",
];

const deviceToolInstructions = (loadTools: string) => `## Unblock devices

For an Android Emulator, an iOS Simulator or a connected phone, on this machine or a linked one, use the device tools, so the user can watch and take part in the Device panel.${loadTools}
1. \`device_list\` names each device, its machine and why a machine's can't be used.
2. \`device_open\` with its \`deviceId\`, and \`machine\` when it has one, starts it if needed and holds it for your thread.
3. \`device_snapshot\` reads the screen. \`device_act\` opens an app or a link, taps, fills, types, scrolls or goes back or home. Refs change after each, so read the screen again. \`device_screenshot\` is for how it looks.
4. \`device_close\` when you are done. The device stays on.

Don't do those with \`adb\`, \`xcrun simctl\`, ssh or scripts that wrap them, which the user can't see. They stay fine for builds, installs, logs, port forwards and test runners. When a tool says the user is using the device, wait and read the screen again. When it refuses for another reason, say what it said. When you delegate device work, pass the \`deviceId\` and \`machine\`.`;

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

export function unblockAcpInstructions(state: UnblockAcpInstructionState): string {
  return [
    state.interactionMode === "plan"
      ? UNBLOCK_ACP_PLAN_MODE_INSTRUCTIONS
      : UNBLOCK_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(state.hasUnblockMcp
      ? [
          ...(state.hasBrowserTools ? [UNBLOCK_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(state.hasDeviceTools ? [UNBLOCK_DEVICE_TOOL_INSTRUCTIONS] : []),
          UNBLOCK_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(state.toolExposure === undefined
            ? []
            : [UNBLOCK_ACP_DEFERRED_PROXY_INSTRUCTIONS, UNBLOCK_ACP_MCP_FALLBACK_INSTRUCTIONS]),
        ]
      : []),
  ].join("\n\n");
}

const UNBLOCK_REQUEST_OPEN = "<user_request>\n";
const UNBLOCK_REQUEST_CLOSE = "\n</user_request>\n\n<un_instructions>\n";
const UNBLOCK_INSTRUCTIONS_CLOSE = "\n</un_instructions>";

/**
 * Ends the guidance with its digest. Replay can then tell Unblock's block from one a user pasted and
 * edited, also after an update changes the guidance.
 */
const signed = (guidance: string) =>
  `${guidance}\n\n[Unblock ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;

/**
 * ACP lacks system/developer fields; inject context on first prompt and tool/mode changes.
 * The request goes first: Antigravity's compaction keeps only the start of each user message.
 */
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
  return `${UNBLOCK_REQUEST_OPEN}${input.prompt}${UNBLOCK_REQUEST_CLOSE}${signed(unblockAcpInstructions(input.state))}${UNBLOCK_INSTRUCTIONS_CLOSE}`;
}

const UNBLOCK_PROMPT_START = /^<(?:user_request|un(?:_orchestration)?_instructions)>/;
// Instructions-first: Cursor's envelope, and ACP conversations from before the request went first.
const UNBLOCK_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<un(?:_orchestration)?_instructions>[\s\S]*?<\/un(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/d;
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
  if (!text.startsWith(UNBLOCK_RUNTIME_START)) return false;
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

/** The request in Unblock's request-first envelope; the last close wins because a request can quote an envelope. */
function requestFirstRange(text: string): readonly [start: number, end: number] | undefined {
  if (!text.startsWith(UNBLOCK_REQUEST_OPEN)) return undefined;
  const end = text.lastIndexOf(UNBLOCK_REQUEST_CLOSE);
  if (end < UNBLOCK_REQUEST_OPEN.length) return undefined;
  const block = text.slice(end + UNBLOCK_REQUEST_CLOSE.length);
  const blockEnd = block.indexOf(UNBLOCK_INSTRUCTIONS_CLOSE);
  if (blockEnd === -1) return undefined;
  const guidanceEnd = block.lastIndexOf("\n\n[Unblock ", blockEnd);
  if (guidanceEnd === -1 || block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd))) {
    return undefined;
  }
  const rest = block.slice(blockEnd + UNBLOCK_INSTRUCTIONS_CLOSE.length).trimStart();
  return rest === "" || isUnblockRuntimeBlock(rest) ? [UNBLOCK_REQUEST_OPEN.length, end] : undefined;
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainUnblockPromptInstructions(text: string): boolean {
  return UNBLOCK_PROMPT_START.test(text) || text.includes(UNBLOCK_RUNTIME_START);
}

/** Where the user's own text sits in an echoed or replayed prompt; all of `text` when Unblock added nothing. */
export function unblockUserTextRange(text: string): readonly [start: number, end: number] {
  const requestFirst = requestFirstRange(text);
  if (requestFirst !== undefined) return requestFirst;
  const instructionsFirst = UNBLOCK_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text)?.indices;
  const instructionsFirstRequest = instructionsFirst?.[1] ?? instructionsFirst?.[2];
  if (instructionsFirstRequest !== undefined) return instructionsFirstRequest;
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const start = text.lastIndexOf(UNBLOCK_RUNTIME_START);
  if (start === -1 || !isUnblockRuntimeBlock(text.slice(start))) return [0, text.length];
  return [0, text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length];
}

/** Unwraps Unblock's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripUnblockPromptInstructions(text: string): string {
  return text.slice(...unblockUserTextRange(text));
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
