import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ClaudeCodeSource } from "../src/claude-code.ts";
import { CodexSource } from "../src/codex.ts";

const tempDirs: Array<string> = [];

const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agent-import-"));
  tempDirs.push(dir);
  return dir;
};

const sha256 = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("claude-code import source", () => {
  it("reads plain conversation messages from JSONL sessions, skipping sidechains, meta and tool blocks", async () => {
    const dir = makeTempDir();
    const projectDir = NodePath.join(dir, "monodrive");
    NodeFS.mkdirSync(projectDir, { recursive: true });
    const sessionsDir = NodePath.join(dir, "claude-home", "projects", "-home-user-monodrive");
    NodeFS.mkdirSync(sessionsDir, { recursive: true });

    const sessionFile = NodePath.join(sessionsDir, "sess-1.jsonl");
    NodeFS.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "user",
          sessionId: "sess-1",
          cwd: projectDir,
          timestamp: "2026-12-10T09:00:00Z",
          isMeta: true,
          message: { role: "user", content: "meta warmup" },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "sess-1",
          cwd: projectDir,
          timestamp: "2026-12-10T09:01:00Z",
          message: { role: "user", content: "Explain the queue semantics\nSecond line." },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "sess-1",
          cwd: projectDir,
          timestamp: "2026-12-10T09:02:00Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "thinking", thinking: "internal" },
              { type: "tool_use", name: "Bash", input: { command: "ls" } },
              { type: "text", text: "Queued runs wait in order." },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const sidechainFile = NodePath.join(sessionsDir, "sidechain.jsonl");
    NodeFS.writeFileSync(
      sidechainFile,
      JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "side-1",
        cwd: projectDir,
        timestamp: "2026-12-10T09:05:00Z",
        message: { role: "user", content: "Subagent work" },
      }) + "\n",
      "utf8",
    );

    const beforeHash = sha256(sessionFile);
    const preview = await Effect.runPromise(
      ClaudeCodeSource.implementation.inspect({ from: NodePath.join(dir, "claude-home") }),
    );
    const payload = await Effect.runPromise(
      ClaudeCodeSource.implementation.read({ from: NodePath.join(dir, "claude-home") }),
    );
    expect(sha256(sessionFile)).toBe(beforeHash);

    expect(preview.projects).toEqual([
      {
        sourceId: projectDir,
        title: "monodrive",
        folder: projectDir,
        pinned: false,
        exists: true,
      },
    ]);
    expect(preview.threads).toEqual([
      {
        sourceId: "sess-1",
        projectSourceId: projectDir,
        title: "Explain the queue semantics",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" },
        accessMode: "approval-required",
        pinned: false,
        settled: false,
        messageCount: 2,
      },
    ]);
    expect(payload.threads[0]?.messages).toEqual([
      {
        role: "user",
        text: "Explain the queue semantics\nSecond line.",
        createdAt: "2026-12-10T09:01:00Z",
      },
      {
        role: "assistant",
        text: "Queued runs wait in order.",
        createdAt: "2026-12-10T09:02:00Z",
      },
    ]);
  });
});

describe("codex import source", () => {
  it("reads rollout JSONL sessions, skipping developer/system messages and tool calls", async () => {
    const dir = makeTempDir();
    const projectDir = NodePath.join(dir, "fsearch");
    NodeFS.mkdirSync(projectDir, { recursive: true });
    const dayDir = NodePath.join(dir, "codex-home", "sessions", "2026", "12", "10");
    NodeFS.mkdirSync(dayDir, { recursive: true });

    const rollout = NodePath.join(dayDir, "rollout-2026-12-10-abc.jsonl");
    NodeFS.writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: "2026-12-10T10:00:00Z",
          type: "session_meta",
          payload: { id: "codex-sess-1", cwd: projectDir },
        }),
        JSON.stringify({
          timestamp: "2026-12-10T10:00:01Z",
          type: "turn_context",
          payload: { cwd: projectDir, model: "gpt-5.4" },
        }),
        JSON.stringify({
          timestamp: "2026-12-10T10:00:02Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "System prompt" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-10T10:01:00Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Optimize index scans" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-10T10:01:30Z",
          type: "response_item",
          payload: { type: "function_call", name: "shell", arguments: "{}" },
        }),
        JSON.stringify({
          timestamp: "2026-12-10T10:02:00Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Added partial index for active rows." }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const beforeHash = sha256(rollout);
    const preview = await Effect.runPromise(
      CodexSource.implementation.inspect({ from: NodePath.join(dir, "codex-home") }),
    );
    const payload = await Effect.runPromise(
      CodexSource.implementation.read({ from: NodePath.join(dir, "codex-home") }),
    );
    expect(sha256(rollout)).toBe(beforeHash);

    expect(preview.projects).toEqual([
      {
        sourceId: projectDir,
        title: "fsearch",
        folder: projectDir,
        pinned: false,
        exists: true,
      },
    ]);
    expect(preview.threads).toEqual([
      {
        sourceId: "codex-sess-1",
        projectSourceId: projectDir,
        title: "Optimize index scans",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        accessMode: "approval-required",
        pinned: false,
        settled: false,
        messageCount: 2,
      },
    ]);
    expect(payload.threads[0]?.messages).toEqual([
      { role: "user", text: "Optimize index scans", createdAt: "2026-12-10T10:01:00Z" },
      {
        role: "assistant",
        text: "Added partial index for active rows.",
        createdAt: "2026-12-10T10:02:00Z",
      },
    ]);
  });
});
