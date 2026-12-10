// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/t3McpToolPresentation.test.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import {
  ADE_MCP_TOOL_NAMES,
  resolveAdeMcpSummaryAction,
  resolveAdeMcpToolPresentation,
} from "./adeMcpToolPresentation.ts";

describe("resolveAdeMcpToolPresentation", () => {
  it("recognizes every ADE tool across provider prefixes and completion suffixes", () => {
    for (const tool of ADE_MCP_TOOL_NAMES) {
      const presentation = resolveAdeMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__ade__",
        "mcp__ade__",
        "mcp__ade__",
        "ADE.",
        "ade.",
        "ade-direct.",
        "mcp__ade_direct__",
        "ade/",
        "ade:",
        "mcp_ade_",
        "ADE ",
        "ade · ",
      ]) {
        expect(resolveAdeMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveAdeMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveAdeMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveAdeMcpSummaryAction("mcp__ade__ade_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveAdeMcpSummaryAction("ade_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveAdeMcpSummaryAction("ade_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveAdeMcpSummaryAction("ade_thread_configure", {})).toBe("thread-configuration");
    expect(resolveAdeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveAdeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
