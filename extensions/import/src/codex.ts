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
    (process.env.CODEX_HOME
      ? NodePath.join(process.env.CODEX_HOME, "sessions")
      : NodePath.join(NodeOS.homedir(), ".codex", "sessions"));
  if (!NodeFS.existsSync(base)) {
    throw new Error(
      `No Codex sessions folder found at ${base}. Pass from with the path to ~/.codex or ~/.codex/sessions.`,
    );
  }
  const nested = NodePath.join(base, "sessions");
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
  const files: Array<string> = [];
  let omittedCount = 0;
  const matchesTarget = (name: string) => {
    if (targetIds === undefined || targetIds.size === 0) return false;
    const stem = name.slice(0, -".jsonl".length);
    for (const id of targetIds) {
      if (stem === id || stem.endsWith(`-${id}`)) return true;
    }
    return false;
  };
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    // Traverse newest-first (YYYY/MM/DD descending) so recent rollouts are discovered before any cap.
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      b.name.localeCompare(a.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (files.length < MAX_SESSION_FILES || matchesTarget(entry.name)) {
          files.push(full);
        } else {
          omittedCount += 1;
        }
      }
    }
  };
  if (NodeFS.statSync(root).isFile()) {
    if (root.endsWith(".jsonl")) files.push(root);
    return { files, omittedCount: 0 };
  }
  walk(root, 0);
  return { files, omittedCount };
};

const extractContentText = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const type = record.type;
      if (
        (type === "input_text" || type === "output_text" || type === "text") &&
        typeof record.text === "string"
      ) {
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

const parseRolloutFile = (file: string, oversized: Array<string>) => {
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
  const responseMessages: Array<Source.SourceMessage> = [];
  const eventMessages: Array<Source.SourceMessage> = [];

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
    const payload =
      row.payload !== null && typeof row.payload === "object"
        ? (row.payload as Record<string, unknown>)
        : undefined;
    const timestamp =
      typeof row.timestamp === "string" && row.timestamp.length > 0
        ? row.timestamp
        : stat.mtime.toISOString();

    if (row.type === "session_meta" && payload !== undefined) {
      if (typeof payload.id === "string" && payload.id.length > 0) sessionId = payload.id;
      if (cwd === undefined && typeof payload.cwd === "string" && payload.cwd.length > 0) {
        cwd = payload.cwd;
      }
    } else if (row.type === "turn_context" && payload !== undefined) {
      if (cwd === undefined && typeof payload.cwd === "string" && payload.cwd.length > 0) {
        cwd = payload.cwd;
      }
      if (typeof payload.model === "string" && payload.model.length > 0) {
        model = payload.model;
      }
    } else if (row.type === "response_item" && payload !== undefined) {
      if (payload.type !== "message") continue;
      if (payload.role !== "user" && payload.role !== "assistant") continue;
      const text = extractContentText(payload.content);
      if (text.length === 0) continue;
      responseMessages.push({ role: payload.role, text, createdAt: timestamp });
    } else if (row.type === "event_msg" && payload !== undefined) {
      if (payload.type === "user_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text.length > 0) eventMessages.push({ role: "user", text, createdAt: timestamp });
      } else if (payload.type === "agent_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text.length > 0) eventMessages.push({ role: "assistant", text, createdAt: timestamp });
      }
    }
  }

  const messages = responseMessages.length > 0 ? responseMessages : eventMessages;
  if (cwd === undefined || messages.length === 0) return undefined;
  return {
    sourceId: sessionId,
    cwd,
    model: model ?? "default",
    title: titleFrom(messages, "Codex session"),
    messages,
  };
};

const readCodexSessions = (options: {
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
    const parsed = parseRolloutFile(file, oversized);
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
      modelSelection: { instanceId: "codex", model: parsed.model },
      accessMode: "approval-required",
      pinned: false,
      settled: false,
      messageCount: parsed.messages.length,
      messages: parsed.messages,
    });
  }

  if (omittedCount > 0) {
    warnings.push(
      `Discovery capped at ${MAX_SESSION_FILES} newest Codex rollout files (${omittedCount} older file(s) omitted). Pass threadIds or a narrower from path to import older sessions.`,
    );
  }
  if (oversized.length > 0) {
    warnings.push(
      `Skipped ${oversized.length} oversized Codex rollout file(s) exceeding ${MAX_SESSION_BYTES / (1024 * 1024)} MiB (${oversized.slice(0, 5).join(", ")}${oversized.length > 5 ? ", …" : ""}).`,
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

export const CodexSource: {
  readonly descriptor: Source.Descriptor;
  readonly implementation: Source.Implementation;
} = {
  descriptor: {
    id: "codex",
    title: "Codex",
    description:
      "Reads projects and conversation messages from Codex CLI's local JSONL rollout history without modifying it.",
  },
  implementation: {
    inspect: ({ from }) =>
      Effect.try({
        try: () => {
          const payload = readCodexSessions({ from });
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
        try: () => readCodexSessions(input),
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      }),
  },
};
