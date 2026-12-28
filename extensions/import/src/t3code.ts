import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import * as Source from "./source.ts";

const fail = (message: string) => new Source.SourceError({ message });
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const optStr = (value: unknown): string | null => (typeof value === "string" ? value : null);

const LEGACY_PREVIEW_PREFIX = "migration:v1:turn-item:";
const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted"]);

const resolveDbInDir = (dir: string): string => {
  const v2 = NodePath.join(dir, "statev2.sqlite");
  if (NodeFS.existsSync(v2)) return v2;
  const legacy = NodePath.join(dir, "state.sqlite");
  if (NodeFS.existsSync(legacy)) return legacy;
  throw new Error(
    `No T3 Code database found inside ${dir} (expected statev2.sqlite or state.sqlite).`,
  );
};

const resolveDbPath = (from?: string): string => {
  if (from === undefined) {
    const dir = process.env.T3_STATE_DIR ?? NodePath.join(NodeOS.homedir(), ".t3", "userdata");
    if (!NodeFS.existsSync(dir)) {
      throw new Error(
        `No T3 Code database found in ${dir}. Pass from with the path to statev2.sqlite (or legacy state.sqlite).`,
      );
    }
    return resolveDbInDir(dir);
  }
  if (!NodeFS.existsSync(from)) {
    throw new Error(
      `No T3 Code database found at ${from}. Pass from with the path to statev2.sqlite (or legacy state.sqlite).`,
    );
  }
  const stat = NodeFS.statSync(from);
  if (stat.isDirectory()) return resolveDbInDir(from);
  return from;
};

/** T3 Code's own folder for threads without a project, which it lists as a project named after the machine. */
const scratchFolders = (dbPath: string) =>
  new Set([
    NodePath.join(NodePath.dirname(NodePath.dirname(NodePath.resolve(dbPath))), "scratch"),
    NodePath.join(NodeOS.homedir(), ".t3", "scratch"),
  ]);

const columnsOf = (db: DatabaseSync, tableName: string): Set<string> =>
  new Set(
    db
      .prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`)
      .all()
      .map((row) => str(row.name)),
  );

const parseJson = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const normalizeAccessMode = (raw: unknown): Source.AccessMode => {
  switch (raw) {
    case "approval-required":
    case "auto-accept-edits":
    case "auto":
    case "full-access":
      return raw;
    case "full-access-auto":
      return "full-access";
    default:
      return "approval-required";
  }
};

const normalizeModel = (
  payload: Record<string, unknown> | undefined,
  fallbackProvider: string,
): Source.ModelSelection => {
  const selection =
    payload && typeof payload.modelSelection === "object" && payload.modelSelection !== null
      ? (payload.modelSelection as Record<string, unknown>)
      : payload;
  const instanceId =
    (typeof selection?.instanceId === "string" && selection.instanceId) ||
    (typeof selection?.providerInstanceId === "string" && selection.providerInstanceId) ||
    (typeof selection?.provider === "string" && selection.provider) ||
    fallbackProvider ||
    "claude";
  const model =
    (typeof selection?.model === "string" && selection.model) ||
    (typeof selection?.slug === "string" && selection.slug) ||
    "default";
  return { instanceId, model };
};

const isBackgroundCompactionPayload = (
  payload: Record<string, unknown> | undefined,
  text: string,
): boolean => {
  if (text.trim().toLowerCase() !== "/compact") return false;
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments : [];
  if (attachments.length > 0) return false;
  if (payload?.idleCompaction != null) return true;
  return payload?.createdBy === "agent" && payload?.creationSource === "server";
};

const translateSchedule = (
  raw: Record<string, unknown>,
): Readonly<Record<string, Schema.Json>> | undefined => {
  const type = raw.type;
  const timezone =
    typeof raw.timezone === "string" && raw.timezone.length > 0 ? raw.timezone : undefined;
  if (type === "interval" && typeof raw.everyMs === "number" && raw.everyMs > 0) {
    return {
      kind: "schedule",
      everyMinutes: Math.max(1, Math.round(raw.everyMs / 60_000)),
      ...(timezone === undefined ? {} : { timezone }),
    };
  }
  if (type === "fixed_time" && typeof raw.timeOfDay === "string") {
    const weekdays = Array.isArray(raw.weekdays)
      ? raw.weekdays.filter(
          (day): day is number => typeof day === "number" && Number.isInteger(day),
        )
      : undefined;
    return {
      kind: "schedule",
      timeOfDay: raw.timeOfDay,
      ...(weekdays === undefined || weekdays.length === 0 ? {} : { weekdays }),
      ...(timezone === undefined ? {} : { timezone }),
    };
  }
  if (type === "cron" && typeof raw.expression === "string" && raw.expression.length > 0) {
    return {
      kind: "schedule",
      cron: raw.expression,
      ...(timezone === undefined ? {} : { timezone }),
    };
  }
  if (type === "once" && typeof raw.runAt === "string" && raw.runAt.length > 0) {
    return { kind: "schedule", once: raw.runAt };
  }
  return undefined;
};

const readDatabase = (options: {
  readonly from?: string | undefined;
  readonly projectIds?: ReadonlyArray<string> | undefined;
  readonly threadIds?: ReadonlyArray<string> | undefined;
  readonly includeSchedules?: boolean | undefined;
}): Source.Payload => {
  const dbPath = resolveDbPath(options.from);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => str(row.name)),
    );
    const warnings: Array<string> = [];
    const projectFilter = options.projectIds ? new Set(options.projectIds) : undefined;
    const threadFilter = options.threadIds ? new Set(options.threadIds) : undefined;

    const scratch = scratchFolders(dbPath);
    const projects: Array<Source.SourceProject> = [];
    if (tables.has("projection_projects")) {
      const projectCols = columnsOf(db, "projection_projects");
      const hasPinnedAt = projectCols.has("pinned_at");
      const hasDeletedAt = projectCols.has("deleted_at");
      const hasCreatedAt = projectCols.has("created_at");
      const rows = db
        .prepare(
          `SELECT project_id, title, workspace_root${hasPinnedAt ? ", pinned_at" : ""} FROM projection_projects${hasDeletedAt ? " WHERE deleted_at IS NULL" : ""} ORDER BY ${hasCreatedAt ? "created_at ASC, " : ""}project_id ASC`,
        )
        .all();
      for (const row of rows) {
        const projectId = str(row.project_id);
        const title = str(row.title);
        const workspaceRoot = str(row.workspace_root);
        if (projectId.length === 0 || workspaceRoot.length === 0) continue;
        if (projectFilter !== undefined && !projectFilter.has(projectId)) continue;
        const noProject = scratch.has(NodePath.resolve(workspaceRoot));
        projects.push({
          sourceId: projectId,
          title: noProject ? "No project" : title,
          folder: workspaceRoot,
          pinned: hasPinnedAt && optStr(row.pinned_at) !== null,
          exists: NodeFS.existsSync(workspaceRoot),
          ...(noProject ? { noProject } : {}),
        });
      }
    }
    const allowedProjects = new Set(projects.map((project) => project.sourceId));

    const threads: Array<Source.SourceThread> = [];
    if (tables.has("orchestration_v2_projection_threads")) {
      const hasPositions = tables.has("orchestration_v2_turn_item_positions");
      const unhydratedLegacy = new Set<string>(
        tables.has("orchestration_v2_legacy_imports")
          ? db
              .prepare(
                "SELECT thread_id FROM orchestration_v2_legacy_imports WHERE transcript_imported_at IS NULL",
              )
              .all()
              .map((row) => str(row.thread_id))
          : [],
      );
      const legacyMsgStmt = tables.has("projection_thread_messages")
        ? db.prepare(
            "SELECT role, text, created_at FROM projection_thread_messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY created_at ASC, message_id ASC",
          )
        : undefined;
      const threadRows = db
        .prepare(
          "SELECT thread_id, project_id, title, default_provider, runtime_mode, archived_at, payload_json FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL ORDER BY created_at ASC, thread_id ASC",
        )
        .all();

      const msgPayloadStmt = tables.has("orchestration_v2_projection_messages")
        ? db.prepare(
            "SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ?",
          )
        : undefined;
      const itemStatus = columnsOf(db, "orchestration_v2_projection_turn_items").has("status");
      const itemsStmt = hasPositions
        ? db.prepare(`
            SELECT i.turn_item_id, i.type, i.updated_at, i.payload_json${itemStatus ? ", i.status" : ""}
            FROM orchestration_v2_projection_turn_items AS i
            LEFT JOIN orchestration_v2_turn_item_positions AS p
              ON p.thread_id = i.thread_id AND p.turn_item_id = i.turn_item_id
            WHERE i.thread_id = ? AND i.type IN ('user_message', 'assistant_message')
            ORDER BY COALESCE(p.ordinal, i.ordinal) ASC, i.turn_item_id ASC
          `)
        : db.prepare(`
            SELECT turn_item_id, type, updated_at, payload_json${itemStatus ? ", status" : ""}
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ? AND type IN ('user_message', 'assistant_message')
            ORDER BY ordinal ASC, turn_item_id ASC
          `);

      for (const row of threadRows) {
        const threadId = str(row.thread_id);
        const projectId = str(row.project_id);
        const title = str(row.title);
        if (threadId.length === 0 || projectId.length === 0) continue;
        if (allowedProjects.size > 0 && !allowedProjects.has(projectId)) continue;
        if (threadFilter !== undefined && !threadFilter.has(threadId)) continue;
        const payload = parseJson(row.payload_json);
        const lineage =
          payload && typeof payload.lineage === "object" && payload.lineage !== null
            ? (payload.lineage as Record<string, unknown>)
            : undefined;
        if (
          lineage?.relationshipToParent === "subagent" ||
          lineage?.workflowStep === true ||
          payload?.workflowRun != null
        ) {
          continue;
        }
        const isUnhydrated = unhydratedLegacy.has(threadId);
        if (isUnhydrated && legacyMsgStmt === undefined) {
          warnings.push(
            `Skipped thread "${title || threadId}" (${threadId}): its migrated V1 transcript is not hydrated yet and legacy message tables are absent in ${dbPath}. Open it in T3 Code once before importing.`,
          );
          continue;
        }
        const itemRows = tables.has("orchestration_v2_projection_turn_items")
          ? itemsStmt.all(threadId)
          : [];
        const messages: Array<Source.SourceMessage> = [];
        if (isUnhydrated && legacyMsgStmt !== undefined) {
          for (const msg of legacyMsgStmt.all(threadId)) {
            const text = str(msg.text);
            if (text.length === 0) continue;
            messages.push({
              role: msg.role === "user" ? "user" : "assistant",
              text,
              createdAt: str(msg.created_at),
            });
          }
        }
        for (const item of itemRows) {
          if (itemStatus && !FINISHED.has(str(item.status))) break;
          if (isUnhydrated && str(item.turn_item_id).startsWith(LEGACY_PREVIEW_PREFIX)) continue;
          const itemPayload = parseJson(item.payload_json);
          const text = typeof itemPayload?.text === "string" ? itemPayload.text : "";
          if (text.length === 0) continue;
          if (item.type === "user_message") {
            if (isBackgroundCompactionPayload(itemPayload, text)) continue;
            const messageId =
              typeof itemPayload?.messageId === "string" ? itemPayload.messageId : "";
            if (
              messageId.length > 0 &&
              msgPayloadStmt !== undefined &&
              text.trim().toLowerCase() === "/compact"
            ) {
              const msgRow = msgPayloadStmt.get(threadId, messageId) as
                | Record<string, unknown>
                | undefined;
              if (isBackgroundCompactionPayload(parseJson(msgRow?.payload_json), text)) continue;
            }
          }
          const createdAt =
            (typeof itemPayload?.completedAt === "string" && itemPayload.completedAt) ||
            (typeof itemPayload?.startedAt === "string" && itemPayload.startedAt) ||
            str(item.updated_at);
          messages.push({
            role: item.type === "user_message" ? "user" : "assistant",
            text,
            createdAt,
          });
        }
        const settled =
          optStr(row.archived_at) !== null ||
          payload?.archivedAt != null ||
          payload?.settledOverride === "settled";
        threads.push({
          sourceId: threadId,
          projectSourceId: projectId,
          title,
          modelSelection: normalizeModel(payload, str(row.default_provider)),
          accessMode: normalizeAccessMode(row.runtime_mode),
          pinned: payload?.pinnedAt != null,
          settled,
          messageCount: messages.length,
          messages,
        });
      }
    } else if (tables.has("projection_threads")) {
      const threadCols = columnsOf(db, "projection_threads");
      const hasModelSelectionJson = threadCols.has("model_selection_json");
      const hasLegacyModel = threadCols.has("model");
      const hasDeletedAt = threadCols.has("deleted_at");
      const hasCreatedAt = threadCols.has("created_at");
      const hasPinnedAt = threadCols.has("pinned_at");
      const hasArchivedAt = threadCols.has("archived_at");
      const extraCols = [
        hasModelSelectionJson ? "model_selection_json" : undefined,
        hasLegacyModel ? "model" : undefined,
        hasPinnedAt ? "pinned_at" : undefined,
        hasArchivedAt ? "archived_at" : undefined,
      ]
        .filter((col): col is string => col !== undefined)
        .map((col) => `, ${col}`)
        .join("");
      const threadRows = db
        .prepare(
          `SELECT thread_id, project_id, title, runtime_mode${extraCols} FROM projection_threads${hasDeletedAt ? " WHERE deleted_at IS NULL" : ""} ORDER BY ${hasCreatedAt ? "created_at ASC, " : ""}thread_id ASC`,
        )
        .all();
      const msgStmt = tables.has("projection_thread_messages")
        ? db.prepare(
            "SELECT role, text, created_at FROM projection_thread_messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY created_at ASC, message_id ASC",
          )
        : undefined;
      for (const row of threadRows) {
        const threadId = str(row.thread_id);
        const projectId = str(row.project_id);
        if (threadId.length === 0 || projectId.length === 0) continue;
        if (allowedProjects.size > 0 && !allowedProjects.has(projectId)) continue;
        if (threadFilter !== undefined && !threadFilter.has(threadId)) continue;
        const msgRows = msgStmt ? msgStmt.all(threadId) : [];
        const messages: Array<Source.SourceMessage> = [];
        for (const msg of msgRows) {
          const text = str(msg.text);
          if (text.length === 0) continue;
          messages.push({
            role: msg.role === "user" ? "user" : "assistant",
            text,
            createdAt: str(msg.created_at),
          });
        }
        const modelSelection =
          hasModelSelectionJson && parseJson(row.model_selection_json) !== undefined
            ? normalizeModel(parseJson(row.model_selection_json), "claude")
            : { instanceId: "claude", model: (hasLegacyModel ? str(row.model) : "") || "default" };
        threads.push({
          sourceId: threadId,
          projectSourceId: projectId,
          title: str(row.title),
          modelSelection,
          accessMode: normalizeAccessMode(row.runtime_mode),
          pinned: hasPinnedAt && optStr(row.pinned_at) !== null,
          settled: hasArchivedAt && optStr(row.archived_at) !== null,
          messageCount: messages.length,
          messages,
        });
      }
    }

    const schedules: Array<Source.SourceSchedule> = [];
    if (options.includeSchedules !== false && tables.has("scheduled_tasks")) {
      const taskRows = db
        .prepare(
          "SELECT task_id, title, prompt, schedule_json, project_id, workspace_strategy_json, model_selection_json, runtime_mode FROM scheduled_tasks ORDER BY created_at ASC, task_id ASC",
        )
        .all();
      for (const row of taskRows) {
        const taskId = str(row.task_id);
        const projectId = str(row.project_id);
        const title = str(row.title);
        const prompt = str(row.prompt);
        if (taskId.length === 0 || projectId.length === 0) continue;
        if (allowedProjects.size > 0 && !allowedProjects.has(projectId)) continue;
        const scheduleObj = parseJson(row.schedule_json);
        const trigger = scheduleObj === undefined ? undefined : translateSchedule(scheduleObj);
        if (trigger === undefined) {
          warnings.push(`Skipped scheduled task ${title}: unsupported schedule format.`);
          continue;
        }
        const wsObj = parseJson(row.workspace_strategy_json);
        const workspace =
          wsObj?.type === "root" || wsObj?.type === "folder" ? "folder" : "worktree";
        const modelObj = parseJson(row.model_selection_json);
        schedules.push({
          sourceId: taskId,
          projectSourceId: projectId,
          title,
          prompt,
          trigger,
          modelSelection: normalizeModel(modelObj, "claude"),
          accessMode: normalizeAccessMode(row.runtime_mode),
          workspace,
        });
      }
    }

    return { from: dbPath, projects, threads, schedules, warnings };
  } finally {
    db.close();
  }
};

export const T3CodeSource: {
  readonly descriptor: Source.Descriptor;
  readonly implementation: Source.Implementation;
} = {
  descriptor: {
    id: "t3code",
    title: "T3 Code",
    description:
      "Reads projects, threads, conversation messages (archived as settled) and scheduled tasks (imported disabled) from a T3 Code statev2.sqlite (or legacy state.sqlite) database without modifying it.",
  },
  implementation: {
    inspect: ({ from }) =>
      Effect.try({
        try: () => {
          const payload = readDatabase({ from });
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
        try: () => readDatabase(input),
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      }),
  },
};
