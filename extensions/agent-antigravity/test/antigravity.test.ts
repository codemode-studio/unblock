import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyAntigravityPromptFailure,
  descriptorFor,
  parseAntigravityUsageOutput,
  parseResetAtFromText,
  probe,
} from "../src/antigravity.ts";

const runProbe = (
  chosen: Parameters<typeof probe>[0],
  folder: string,
  env: Record<string, string>,
) =>
  Effect.runPromise(
    probe(chosen, folder).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.HomeDirectory, folder),
      Effect.provideService(HostProcess.Platform, process.platform),
      Effect.provide(NodeServices.layer),
    ),
  );

describe("agent-antigravity", () => {
  it("parses agy usage --json output into session and weekly windows", () => {
    const json = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.25,
                  reset_time: "2026-12-18T01:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0,
                  reset_time: "2026-12-20T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const limits = parseAntigravityUsageOutput(json, "2026-12-17T20:00:00.000Z");
    expect(limits).toBeDefined();
    expect(limits?.windows).toHaveLength(2);
    expect(limits?.windows[0]).toMatchObject({
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 75,
      resetsAt: "2026-12-18T01:00:00.000Z",
    });
    expect(limits?.windows[1]).toMatchObject({
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini · Weekly",
      usedPercent: 100,
    });
  });

  it("classifies quota errors with usage_limit and extracts resetAt", () => {
    const now = Date.parse("2026-12-17T20:00:00.000Z");
    expect(parseResetAtFromText("Resets in 1h20m30s", now)).toBe("2026-12-17T21:20:30.000Z");
    const failure = classifyAntigravityPromptFailure(
      {
        _tag: "AcpRequestError",
        code: -32603,
        errorMessage: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h",
      },
      now,
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.retryable).toBe(false);
    expect(failure.resetAt).toBe("2026-12-17T22:00:00.000Z");
    expect(failure.message).toContain("Individual quota reached");
  });

  it("reports missing agy binary clearly", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agy-"));
    try {
      const result = await runProbe({ program: "agy", launchArguments: "", home: "" }, folder, {
        PATH: "",
      });
      expect(result.installed).toBe(false);
      expect(result.reason).toContain("Antigravity (`agy`) is not on PATH");
      const descriptor = descriptorFor(result);
      expect(descriptor.available).toBe(false);
      expect(descriptor.driver).toBe("antigravity");
      expect(descriptor.models?.length).toBeGreaterThan(0);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});
