import * as NodeChildProcess from "node:child_process";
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
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-agent-import-")),
  );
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
    NodeFS.mkdirSync(NodePath.join(projectDir, ".git"), { recursive: true });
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
    NodeFS.mkdirSync(NodePath.join(projectDir, ".git"), { recursive: true });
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

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, stdio: "ignore" },
  );

const repository = (folder: string, origin?: string) => {
  NodeFS.mkdirSync(folder, { recursive: true });
  git(folder, "init");
  if (origin !== undefined) git(folder, "remote", "add", "origin", origin);
  return folder;
};

const claudeHistory = (dir: string, cwds: Readonly<Record<string, string>>) => {
  const sessions = NodePath.join(dir, "history", "projects", "all");
  NodeFS.mkdirSync(sessions, { recursive: true });
  for (const [id, cwd] of Object.entries(cwds)) {
    NodeFS.writeFileSync(
      NodePath.join(sessions, `${id}.jsonl`),
      JSON.stringify({ type: "user", sessionId: id, cwd, message: { content: id } }),
    );
  }
  return NodePath.join(dir, "history");
};

const placed = (payload: {
  readonly threads: ReadonlyArray<{ sourceId: string; projectSourceId: string }>;
}) => Object.fromEntries(payload.threads.map((each) => [each.sourceId, each.projectSourceId]));

describe("sessions from worktrees and deleted folders", () => {
  it("groups Claude Code sessions under their repository and leaves out the ones it cannot place", async () => {
    const dir = makeTempDir();
    const unblock = repository(NodePath.join(dir, "code", "unblock"));
    const twinA = repository(NodePath.join(dir, "a", "twin"));
    const twinB = repository(NodePath.join(dir, "b", "twin"));
    git(unblock, "commit", "--allow-empty", "-m", "start");
    const unopened = repository(NodePath.join(dir, "code", "fsearch"));
    const worktrees = NodePath.join(dir, ".t3", "worktrees");
    const live = NodePath.join(worktrees, "unblock", "live");
    git(unblock, "worktree", "add", live);

    const from = claudeHistory(dir, {
      main: unblock,
      live,
      deletedWorktree: NodePath.join(worktrees, "unblock", "gone"),
      deletedNeighbour: NodePath.join(worktrees, "fsearch", "gone"),
      deletedSubfolder: NodePath.join(unblock, ".scratch", "gone"),
      twinA,
      twinB,
      ambiguous: NodePath.join(worktrees, "twin", "gone"),
      unknown: NodePath.join(worktrees, "elsewhere", "gone"),
    });

    const preview = await Effect.runPromise(ClaudeCodeSource.implementation.inspect({ from }));
    expect(placed(preview)).toEqual({
      main: unblock,
      live: unblock,
      deletedWorktree: unblock,
      deletedNeighbour: unopened,
      deletedSubfolder: unblock,
      twinA,
      twinB,
    });
    expect(preview.projects.map((each) => each.folder).toSorted()).toEqual(
      [unblock, unopened, twinA, twinB].toSorted(),
    );
    expect(preview.warnings).toEqual([expect.stringContaining("Left out 2 thread(s)")]);

    const chosen = await Effect.runPromise(
      ClaudeCodeSource.implementation.read({ from, projectIds: [unblock] }),
    );
    expect(Object.keys(placed(chosen)).toSorted()).toEqual([
      "deletedSubfolder",
      "deletedWorktree",
      "live",
      "main",
    ]);
  });

  it("finds a renamed or moved Codex checkout by the Git remote it recorded", async () => {
    const dir = makeTempDir();
    const code = NodePath.join(dir, "code");
    const unblock = repository(
      NodePath.join(code, "unblock"),
      "git@github.com:example/unblock.git",
    );
    const fsearch = repository(
      NodePath.join(code, "fsearch"),
      "https://github.com/example/fsearch",
    );
    const sessions = NodePath.join(dir, "codex", "sessions");
    NodeFS.mkdirSync(sessions, { recursive: true });
    const session = (id: string, cwd: string, repositoryUrl: string) =>
      NodeFS.writeFileSync(
        NodePath.join(sessions, `${id}.jsonl`),
        [
          { type: "session_meta", payload: { id, cwd, git: { repository_url: repositoryUrl } } },
          { type: "event_msg", payload: { type: "user_message", message: id } },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
    session("current", unblock, "git@github.com:example/unblock.git");
    session("renamed", NodePath.join(code, "old-name"), "https://github.com/example/unblock.git");
    session(
      "neighbour",
      NodePath.join(dir, "worktrees", "fsearch", "gone"),
      "ssh://git@github.com/example/fsearch.git",
    );

    const preview = await Effect.runPromise(
      CodexSource.implementation.inspect({ from: NodePath.join(dir, "codex") }),
    );
    expect(placed(preview)).toEqual({ current: unblock, renamed: unblock, neighbour: fsearch });
    expect(preview.warnings).toEqual([]);
  });
});
