import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyGrokPromptFailure,
  descriptorFor,
  parseGrokModelsOutput,
  parseGrokUsageOutput,
  probe,
} from "../src/grok.ts";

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

describe("agent-grok", () => {
  it("parses grok models output cleanly", () => {
    const models = parseGrokModelsOutput(
      [
        "You are not authenticated.",
        "",
        "Default model: grok-4.6",
        "",
        "Available models:",
        "  * grok-4.6 (default)",
        "  - grok-4.5",
        "  grok-4-fast    Grok 4 Fast",
      ].join("\n"),
    );
    expect(models.map((m) => [m.slug, m.name])).toEqual([
      ["grok-4.6", "Grok 4.6"],
      ["grok-4.5", "Grok 4.5"],
      ["grok-4-fast", "Grok 4 Fast"],
    ]);
  });

  it("parses grok usage --json windows", () => {
    const json = JSON.stringify({
      windows: [
        {
          id: "session",
          label: "Session",
          used_percent: 100,
          resets_at: "2026-12-18T01:00:00Z",
        },
        {
          id: "weekly",
          label: "Weekly",
          used_percent: 42,
          resets_at: "2026-12-22T00:00:00Z",
        },
      ],
    });
    const limits = parseGrokUsageOutput(json, "2026-12-17T20:00:00.000Z");
    expect(limits?.windows).toEqual([
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 100,
        resetsAt: "2026-12-18T01:00:00.000Z",
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        resetsAt: "2026-12-22T00:00:00.000Z",
      },
    ]);
  });

  it("classifies rate limit errors with usage_limit and resetAt", () => {
    const now = Date.parse("2026-12-17T20:00:00.000Z");
    const failure = classifyGrokPromptFailure(
      {
        _tag: "AcpRequestError",
        code: -32603,
        errorMessage: "HTTP 429: Usage limit reached. Resets in 45m",
      },
      now,
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.resetAt).toBe("2026-12-17T20:45:00.000Z");
  });

  it("reports missing grok binary clearly", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-grok-"));
    try {
      const result = await runProbe({ program: "grok", launchArguments: "", home: "" }, folder, {
        PATH: "",
      });
      expect(result.installed).toBe(false);
      expect(result.reason).toContain("Grok Build (`grok`) is not on PATH");
      const descriptor = descriptorFor(result);
      expect(descriptor.available).toBe(false);
      expect(descriptor.driver).toBe("grok");
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});
