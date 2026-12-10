// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/orchestrationInstructions.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

import { assert, describe, it } from "@effect/vitest";

import {
  UNBLOCK_BROWSER_TOOL_INSTRUCTIONS,
  UNBLOCK_DEVICE_TOOL_INSTRUCTIONS,
  UNBLOCK_ORCHESTRATION_INSTRUCTIONS,
  unblockAcpPromptWithInstructions,
  unblockOrchestrationPrompt,
  unblockOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Unblock device instructions", () => {
  it.each([
    ["device", "## Unblock devices"],
    ["browser", "## Unblock browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        unblockOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasUnblockMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? UNBLOCK_DEVICE_TOOL_INSTRUCTIONS
          : UNBLOCK_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        unblockOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(unblockOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(unblockOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, UNBLOCK_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      unblockOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasUnblockMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), UNBLOCK_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasUnblockMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = unblockAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = unblockAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Unblock browser"), hasBrowserTools);
      assert.equal(
        unblockAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        unblockAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Unblock browser",
      );
    }
    assert.include(withDevices, UNBLOCK_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      unblockAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(unblockAcpPromptWithInstructions({ prompt: "Hi.", state }), "## Unblock devices");
    const withProxy = unblockAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(unblockAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
