import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import * as Source from "./source.ts";

const MAX_SESSION_FILES = 2_000;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;

const fail = (message: string) => new Source.SourceError({ message });

const resolveRoot = (from?: string): string => {
  const base =
    from ??
    (process.env.CLAUDE_CONFIG_DIR
      ? NodePath.join(process.env.CLAUDE_CONFIG_DIR, "projects")
      : NodePath.join(NodeOS.homedir(), ".claude", "projects"));
  if (!NodeFS.existsSync(base)) {
    throw new Error(
      `No Claude Code sessions folder found at ${base}. Pass from with the path to ~/.claude or ~/.claude/projects.`,
    );
  }
  const nested = NodePath.join(base, "projects");
  if (
    NodeFS.statSync(base).isDirectory() &&
    NodeFS.existsSync(nested) &&
    NodeFS.statSync(nested).isDirectory()
  ) {
    return nested;
  }
  return base;
};

const collectJsonl = (
  root: string,
  targetIds?: ReadonlySet<string>,
): { readonly files: ReadonlyArray<string>; readonly omittedCount: number } => {
  const candidates: Array<{
    readonly path: string;
    readonly name: string;
    readonly mtimeMs: number;
  }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      b.name.localeCompare(a.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "subagents") continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const mtimeMs = NodeFS.statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? 0;
        candidates.push({ path: full, name: entry.name, mtimeMs });
      }
    }
  };
  if (NodeFS.statSync(root).isFile()) {
    return { files: root.endsWith(".jsonl") ? [root] : [], omittedCount: 0 };
  }
  walk(root, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  const files: Array<string> = [];
  let omittedCount = 0;
  for (const candidate of candidates) {
    const stem = candidate.name.slice(0, -".jsonl".length);
    if (files.length < MAX_SESSION_FILES || targetIds?.has(stem) === true) {
      files.push(candidate.path);
    } else {
      omittedCount += 1;
    }
  }
  return { files, omittedCount };
};

const extractText = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const block of content) {
    if (block !== null && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        const trimmed = record.text.trim();
        if (trimmed.length > 0) parts.push(trimmed);
      }
    }
  }
  return parts.join("\n\n").trim();
};

const titleFrom = (messages: ReadonlyArray<Source.SourceMessage>, fallback: string): string => {
  const firstUser = messages.find((m) => m.role === "user");
  if (firstUser === undefined) return fallback;
  const line = firstUser.text.split("\n")[0]?.trim() ?? "";
  if (line.length === 0) return fallback;
  return line.length <= 80 ? line : `${line.slice(0, 79)}…`;
};

const parseSessionFile = (file: string, oversized: Array<string>) => {
  const stat = NodeFS.statSync(file);
  if (stat.size === 0) return undefined;
  if (stat.size > MAX_SESSION_BYTES) {
    oversized.push(NodePath.basename(file));
    return undefined;
  }
  const raw = NodeFS.readFileSync(file, "utf8");
  const lines = raw.split("\n");
  let sessionId = NodePath.basename(file, ".jsonl");
  let cwd: string | undefined;
  let model: string | undefined;
  let isSidechain = false;
  const messages: Array<Source.SourceMessage> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;
    if (row.isSidechain === true) {
      isSidechain = true;
      continue;
    }
    if (row.isMeta === true) continue;
    if (typeof row.sessionId === "string" && row.sessionId.length > 0) sessionId = row.sessionId;
    if (cwd === undefined && typeof row.cwd === "string" && row.cwd.length > 0) cwd = row.cwd;

    const kind = row.type;
    if (kind !== "user" && kind !== "assistant") continue;
    const message =
      row.message !== null && typeof row.message === "object"
        ? (row.message as Record<string, unknown>)
        : undefined;
    if (message === undefined) continue;
    if (kind === "assistant" && typeof message.model === "string" && message.model.length > 0) {
      model = message.model;
    }
    const text = extractText(message.content);
    if (text.length === 0) continue;
    const createdAt =
      typeof row.timestamp === "string" && row.timestamp.length > 0
        ? row.timestamp
        : stat.mtime.toISOString();
    messages.push({ role: kind, text, createdAt });
  }

  if (isSidechain || cwd === undefined || messages.length === 0) return undefined;
  return {
    sourceId: sessionId,
    cwd,
    model: model ?? "default",
    title: titleFrom(messages, "Claude Code session"),
    messages,
  };
};

const readClaudeSessions = (options: {
  readonly from?: string | undefined;
  readonly projectIds?: ReadonlyArray<string> | undefined;
  readonly threadIds?: ReadonlyArray<string> | undefined;
}): Source.Payload => {
  const root = resolveRoot(options.from);
  const projectFilter = options.projectIds ? new Set(options.projectIds) : undefined;
  const threadFilter = options.threadIds ? new Set(options.threadIds) : undefined;
  const { files, omittedCount } = collectJsonl(root, threadFilter);
  const projectsByFolder = new Map<string, Source.SourceProject>();
  const threads: Array<Source.SourceThread> = [];
  const seenSessions = new Set<string>();
  const oversized: Array<string> = [];
  const warnings: Array<string> = [];

  for (const file of files) {
    const parsed = parseSessionFile(file, oversized);
    if (parsed === undefined) continue;
    if (seenSessions.has(parsed.sourceId)) continue;
    seenSessions.add(parsed.sourceId);

    const projectSourceId = parsed.cwd;
    if (projectFilter !== undefined && !projectFilter.has(projectSourceId)) continue;
    if (!projectsByFolder.has(projectSourceId)) {
      projectsByFolder.set(projectSourceId, {
        sourceId: projectSourceId,
        title: NodePath.basename(parsed.cwd) || parsed.cwd,
        folder: parsed.cwd,
        pinned: false,
        exists: NodeFS.existsSync(parsed.cwd),
      });
    }
    if (threadFilter !== undefined && !threadFilter.has(parsed.sourceId)) continue;
    threads.push({
      sourceId: parsed.sourceId,
      projectSourceId,
      title: parsed.title,
      modelSelection: { instanceId: "claude", model: parsed.model },
      accessMode: "approval-required",
      pinned: false,
      settled: false,
      messageCount: parsed.messages.length,
      messages: parsed.messages,
    });
  }

  if (omittedCount > 0) {
    warnings.push(
      `Discovery capped at ${MAX_SESSION_FILES} newest Claude Code session files (${omittedCount} older file(s) omitted). Pass threadIds or a narrower from path to import older sessions.`,
    );
  }
  if (oversized.length > 0) {
    warnings.push(
      `Skipped ${oversized.length} oversized Claude Code session file(s) exceeding ${MAX_SESSION_BYTES / (1024 * 1024)} MiB (${oversized.slice(0, 5).join(", ")}${oversized.length > 5 ? ", …" : ""}).`,
    );
  }

  return {
    from: root,
    projects: [...projectsByFolder.values()].toSorted((a, b) => a.folder.localeCompare(b.folder)),
    threads,
    schedules: [],
    warnings,
  };
};

export const ClaudeCodeSource: {
  readonly descriptor: Source.Descriptor;
  readonly implementation: Source.Implementation;
} = {
  descriptor: {
    id: "claude-code",
    title: "Claude Code",
    description:
      "Reads projects and conversation messages from Claude Code's local JSONL session history without modifying it.",
  },
  implementation: {
    inspect: ({ from }) =>
      Effect.try({
        try: () => {
          const payload = readClaudeSessions({ from });
          return {
            from: payload.from,
            projects: payload.projects,
            threads: payload.threads.map(({ messages: _messages, ...summary }) => summary),
            schedules: payload.schedules,
            warnings: payload.warnings,
          };
        },
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      }),
    read: (input) =>
      Effect.try({
        try: () => readClaudeSessions(input),
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      }),
  },
};
