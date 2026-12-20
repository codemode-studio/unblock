import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

const filePath = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../views/usage-limits.js",
);
const mod: { exports: Record<string, (...args: unknown[]) => unknown> } = { exports: {} };
NodeVM.runInNewContext(NodeFS.readFileSync(filePath, "utf8"), {
  module: mod,
  exports: mod.exports,
  Date,
  Math,
  Number,
  String,
  Array,
});
const { exhaustedUsageWindow, resolveNewThreadModelSelection, formatResetTime } = mod.exports as {
  exhaustedUsageWindow: (provider: unknown, now?: number, model?: string) => { id: string } | null;
  resolveNewThreadModelSelection: (input: unknown) => {
    selection: unknown;
    fallback: Record<string, unknown> | null;
  };
  formatResetTime: (iso: string, now?: number) => string | null;
};

const NOW = Date.parse("2026-12-17T20:00:00.000Z");
const FUTURE = "2026-12-18T01:00:00.000Z";
const PAST = "2026-12-17T18:00:00.000Z";

describe("threads usage-limits and fallback model resolution", () => {
  it("switches to fallback model when default provider is exhausted", () => {
    const providers = [
      {
        id: "claudeAgent",
        name: "Claude Code",
        driver: "claudeAgent",
        available: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }],
        usageLimits: {
          checkedAt: "2026-12-17T19:59:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: FUTURE,
            },
          ],
        },
      },
      {
        id: "codex",
        name: "Codex",
        driver: "codex",
        available: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
        usageLimits: {
          checkedAt: "2026-12-17T19:59:00.000Z",
          windows: [
            { id: "primary", kind: "session", label: "Session", usedPercent: 25, resetsAt: FUTURE },
          ],
        },
      },
    ];

    const resolved = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      fallbackSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      providers,
      now: NOW,
    });

    expect(resolved.selection).toEqual({ instanceId: "codex", model: "gpt-6.3-astra" });
    expect(resolved.fallback).toMatchObject({
      defaultProviderName: "Claude Code",
      defaultModelName: "Opus 5.5",
      fallbackModelName: "GPT-6.3 Astra",
      resetsAt: FUTURE,
    });
  });

  it("ignores expired reset windows and respects explicit selection", () => {
    const provider = {
      id: "claudeAgent",
      name: "Claude Code",
      driver: "claudeAgent",
      available: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }],
      usageLimits: {
        checkedAt: "2026-12-17T17:00:00.000Z",
        windows: [
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 100, resetsAt: PAST },
        ],
      },
    };
    expect(exhaustedUsageWindow(provider, NOW, "claude-opus-5-5")).toBeNull();
    const exhausted = {
      ...provider,
      usageLimits: {
        checkedAt: "2026-12-17T19:59:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: FUTURE,
          },
        ],
      },
    };
    const codex = {
      id: "codex",
      name: "Codex",
      driver: "codex",
      available: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
    };
    const explicit = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      explicitSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      fallbackSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      providers: [exhausted, codex],
      now: NOW,
    });
    expect(explicit).toEqual({
      selection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      fallback: null,
    });
  });

  it("respects Antigravity separate gemini vs 3p buckets", () => {
    const agy = {
      id: "antigravity",
      name: "Antigravity",
      driver: "antigravity",
      available: true,
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
        { slug: "claude-opus-5-5", name: "Opus 5.5" },
      ],
      usageLimits: {
        checkedAt: "2026-12-17T19:59:00.000Z",
        windows: [
          {
            id: "3p-5h",
            kind: "session",
            label: "3P · 5-hour",
            usedPercent: 100,
            resetsAt: FUTURE,
          },
        ],
      },
    };
    expect(exhaustedUsageWindow(agy, NOW, "gemini-4-neon")).toBeNull();
    expect(exhaustedUsageWindow(agy, NOW, "claude-opus-5-5")?.id).toBe("3p-5h");
  });

  it("formats upcoming reset timestamps concisely", () => {
    expect(formatResetTime(FUTURE, NOW)).toMatch(/\d+:\d{2} (AM|PM)/);
  });

  it("ignores stale usage limits on signed-out or unavailable providers", () => {
    const signedOutClaude = {
      id: "claudeAgent",
      name: "Claude Code",
      driver: "claudeAgent",
      available: false,
      installed: true,
      auth: { status: "unauthenticated" },
      models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }],
      usageLimits: {
        checkedAt: "2026-12-17T19:59:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: FUTURE,
          },
        ],
      },
    };
    const codex = {
      id: "codex",
      name: "Codex",
      driver: "codex",
      available: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
    };

    expect(exhaustedUsageWindow(signedOutClaude, NOW, "claude-opus-5-5")).toBeNull();
    const resolved = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      fallbackSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      providers: [signedOutClaude, codex],
      now: NOW,
    });
    expect(resolved.selection).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-5" });
    expect(resolved.fallback).toBeNull();
  });

  it("treats Codex individual window as exhausted when plan windows have expired", () => {
    const codex = {
      id: "codex",
      name: "Codex",
      driver: "codex",
      available: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
      usageLimits: {
        checkedAt: "2026-12-17T19:59:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 50, resetsAt: PAST },
          {
            id: "individual",
            kind: "other",
            label: "Individual",
            usedPercent: 100,
            resetsAt: FUTURE,
          },
        ],
      },
    };
    expect(exhaustedUsageWindow(codex, NOW, "gpt-6.3-astra")?.id).toBe("individual");
  });
});
