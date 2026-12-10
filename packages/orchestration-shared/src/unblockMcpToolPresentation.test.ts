// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/t3McpToolPresentation.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import {
  UNBLOCK_MCP_TOOL_NAMES,
  resolveUnblockMcpSummaryAction,
  resolveUnblockMcpToolPresentation,
} from "./unblockMcpToolPresentation.ts";

describe("resolveUnblockMcpToolPresentation", () => {
  it("recognizes every Unblock tool across provider prefixes and completion suffixes", () => {
    for (const tool of UNBLOCK_MCP_TOOL_NAMES) {
      const presentation = resolveUnblockMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__un__",
        "mcp__un__",
        "mcp__unblock__",
        "Unblock.",
        "unblock.",
        "un-direct.",
        "mcp__un_direct__",
        "un/",
        "unblock:",
        "mcp_un_",
        "Unblock ",
        "un · ",
      ]) {
        expect(resolveUnblockMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveUnblockMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveUnblockMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveUnblockMcpSummaryAction("mcp__un__un_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveUnblockMcpSummaryAction("un_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveUnblockMcpSummaryAction("un_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveUnblockMcpSummaryAction("un_thread_configure", {})).toBe("thread-configuration");
    expect(resolveUnblockMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveUnblockMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
