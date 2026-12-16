import { describe, expect, it } from "vite-plus/test";

import {
  extractProviderStderrSummary,
  makeProviderFailure,
  providerProcessExitGuidance,
} from "./failure.ts";

describe("provider failure stderr surfacing", () => {
  it("extracts actionable stderr lines and strips ANSI codes and stack frames", () => {
    const raw = [
      "\x1b[31mError: OAuth token expired. Run claude auth login and try again.\x1b[0m",
      "    at Object.<anonymous> (/usr/lib/cli.js:12:4)",
      "(node:12345) ExperimentalWarning: SQLite is experimental",
    ].join("\n");
    expect(extractProviderStderrSummary(raw)).toBe(
      "Error: OAuth token expired. Run claude auth login and try again.",
    );
    expect(providerProcessExitGuidance(raw)).toBe(
      "Error: OAuth token expired. Run claude auth login and try again.",
    );
  });

  it("redacts secrets and query params in stderr excerpts", () => {
    const raw =
      "Error: 401 Unauthorized Bearer secret_abc123 sk-ant-api03-1234567890abcdef12345 https://api.example.com/v1?token=xyz";
    const summary = extractProviderStderrSummary(raw);
    expect(summary).toContain("Bearer [REDACTED]");
    expect(summary).toContain("[REDACTED]");
    expect(summary).not.toContain("secret_abc123");
    expect(summary).not.toContain("sk-ant-api03");
    expect(summary).not.toContain("token=xyz");
  });

  it("preserves macOS EPERM guidance over raw stderr", () => {
    expect(providerProcessExitGuidance("Error: EPERM: operation not permitted")).toContain(
      "System Settings > Privacy & Security",
    );
  });

  it("falls back to log guidance when stderr is empty", () => {
    expect(providerProcessExitGuidance("")).toContain("Check the server logs");
    expect(providerProcessExitGuidance("   \n  ")).toContain("Check the server logs");
  });

  it("surfaces redacted stderr on AcpProcessExitedError and CodexAppServerProcessExitedError", () => {
    const failure = makeProviderFailure({
      cause: {
        _tag: "AcpProcessExitedError",
        code: 1,
        stderr: "Error: Not signed in. Run grok login to continue.",
      },
    });
    expect(failure.message).toBe(
      "The provider process exited with code 1: Error: Not signed in. Run grok login to continue.",
    );

    const codex = makeProviderFailure({
      cause: {
        _tag: "CodexAppServerProcessExitedError",
        code: 1,
        stderr: "authentication failed: refresh token revoked",
      },
    });
    expect(codex.message).toBe(
      "The provider process exited with code 1: authentication failed: refresh token revoked",
    );
  });

  it("surfaces actionable AcpRequestError and CodexAppServerRequestError messages", () => {
    const acp = makeProviderFailure({
      cause: {
        _tag: "AcpRequestError",
        code: -32603,
        errorMessage: "Model quota exhausted for gemini-2.5-pro",
      },
    });
    expect(acp.message).toBe("Model quota exhausted for gemini-2.5-pro");

    const codex = makeProviderFailure({
      cause: {
        _tag: "CodexAppServerRequestError",
        method: "turn/start",
        message: "Rate limit exceeded for gpt-6.3-astra",
      },
    });
    expect(codex.message).toBe("Rate limit exceeded for gpt-6.3-astra");
  });
});
