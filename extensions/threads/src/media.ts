import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { Caller } from "@unblock/contracts/caller";
import * as Folders from "@unblock/extension-git/folders";
import {
  ChatAttachment,
  ChatAttachmentId,
  NonNegativeInt,
  PositiveInt,
  type ProjectId,
  ThreadId,
  TurnItemId,
} from "@unblock/orchestration-contracts";
import {
  absoluteFilePathMatches,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  resolveMarkdownFileLink,
} from "@unblock/orchestration-shared/markdownLinks";
import { mediaKindFromPath } from "@unblock/orchestration-shared/mediaPreview";
import { resolveAttachmentPath } from "@unblock/orchestration/attachmentStore";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import * as VcsProcess from "@unblock/orchestration/vcs/VcsProcess";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

import { type Drive, linkedPerson, refuse, threadOf } from "./commands.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** How many files are looked up at once, with one call of Git for each folder they are in. */
const LOOKED_UP = 500;

const Kind = Schema.Literals(["image", "video", "audio", "html", "model", "file"]);

const Entry = Schema.Struct({
  name: Schema.String,
  kind: Kind,
  path: Schema.String,
  attachmentId: Schema.optionalKey(ChatAttachmentId),
  from: Schema.Literals(["user", "agent"]),
  itemId: TurnItemId.annotate({ description: "The message or tool call that last showed it." }),
  at: Schema.String,
  sizeBytes: Schema.NullOr(NonNegativeInt).annotate({
    description: "Its size now, or null when the file is gone or outside the folders you may read.",
  }),
  modifiedAt: Schema.NullOr(NonNegativeInt),
});
type Entry = typeof Entry.Type;

const Queued = Entry.mapFields(
  Struct.pick(["name", "kind", "path", "attachmentId", "sizeBytes", "modifiedAt"]),
);

const List = Command.make("threads.media", {
  title: "List a thread's media and files",
  description: `The images, videos, pages and documents attached to a thread or shown in it by its agent, newest first, each once with the path it was shown from; at most limit (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}), then page with cursor. A deleted file stays listed with sizeBytes null. Files Git tracks are left out unless they were attached or linked as media.`,
  access: "read",
  expose: ["cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_LIMIT))),
    cursor: Schema.optional(
      Schema.String.annotate({ description: "nextCursor of the last page." }),
    ),
    only: Schema.optional(Schema.Literals(["media", "files"])).annotate({
      description: "files are those of kind file, media all others.",
    }),
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(256))).annotate({
      description: "Part of the name.",
    }),
    attachments: Schema.optional(
      Schema.Array(ChatAttachmentId).check(Schema.isMaxLength(MAX_LIMIT)),
    ),
  }),
  output: Schema.Struct({
    media: Schema.Array(Entry),
    hasMore: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String),
    queued: Schema.optionalKey(Schema.Array(Queued)).annotate({
      description: "What is attached to messages still waiting for their turn.",
    }),
  }),
});

const DOCUMENT =
  /\.(pdf|csv|tsv|xlsx?|docx?|pptx?|od[tsp]|rtf|epub|md|txt|zip|tar|gz|tgz|7z|patch|diff)$/i;

/** What a thread shows the file at `path` as, or null when it shows none like it. */
export const kindOf = (path: string): Entry["kind"] | null => {
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(glb|gltf|stl|obj|blend)$/i.test(path)) return "model";
  return mediaKindFromPath(path) ?? (DOCUMENT.test(path) ? "file" : null);
};

/** Where a thread shows a file: how many forks up, the item, and which of the item's files it is. */
const Position = Schema.Struct({
  depth: Schema.Int,
  ordinal: Schema.Int,
  itemId: Schema.String,
  index: Schema.Int,
});
type Position = typeof Position.Type;

const Cursor = Schema.fromJsonString(Position);
const encodeCursor = (position: Position) =>
  Buffer.from(Schema.encodeSync(Cursor)(position)).toString("base64url");
const decodeCursor = (cursor: string) =>
  Schema.decodeUnknownEffect(Cursor)(Buffer.from(cursor, "base64url").toString("utf8")).pipe(
    Effect.catch(() => refuse("That cursor is not one threads.media gave.")),
  );

const isAfter = (a: Position, b: Position) =>
  a.depth !== b.depth
    ? a.depth > b.depth
    : a.ordinal !== b.ordinal
      ? a.ordinal < b.ordinal
      : a.itemId !== b.itemId
        ? a.itemId > b.itemId
        : a.index > b.index;

const folded = (text: string) => text.normalize("NFC").toLowerCase();

interface Row {
  readonly depth: number;
  readonly ordinal: number;
  readonly itemId: string;
  readonly type: "user_message" | "assistant_message" | "dynamic_tool";
  readonly createdBy: string | null;
  readonly text: string | null;
  readonly attachments: string | null;
  readonly viewed: string | null;
  readonly at: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
}

/**
 * The items that can show a file, newest first, with where their thread works: the thread's own,
 * then those up to the run each thread it was forked from was forked at. Rolled-back runs and
 * messages that never ran are out.
 */
const rowsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<Row>`
    WITH RECURSIVE sources(thread_id, depth, through) AS (
      SELECT ${threadId}, 0, NULL
      UNION ALL
      SELECT fork.thread_id, sources.depth + 1, fork.ordinal
      FROM sources
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = sources.thread_id
      JOIN orchestration_v2_projection_runs AS fork
        ON fork.run_id = json_extract(thread.payload_json, '$.forkedFrom.runId')
      WHERE json_extract(thread.payload_json, '$.forkedFrom.type') = 'run' AND sources.depth < 64
    )
    SELECT
      sources.depth AS depth,
      item.ordinal AS ordinal,
      item.turn_item_id AS "itemId",
      item.type AS type,
      json_extract(item.payload_json, '$.createdBy') AS "createdBy",
      CASE WHEN item.type = 'assistant_message'
        THEN json_extract(item.payload_json, '$.text') END AS text,
      json_extract(item.payload_json, '$.attachments') AS attachments,
      json_extract(item.payload_json, '$.viewedImagePath') AS viewed,
      COALESCE(json_extract(item.payload_json, '$.startedAt'), item.updated_at) AS at,
      sources.thread_id AS "threadId",
      source.project_id AS "projectId",
      json_extract(source.payload_json, '$.worktreePath') AS "worktreePath"
    FROM sources
    JOIN orchestration_v2_projection_threads AS source ON source.thread_id = sources.thread_id
    JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = sources.thread_id
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
    WHERE (
        item.type IN ('user_message', 'assistant_message')
        OR (item.type = 'dynamic_tool' AND item.payload_json LIKE '%"viewedImagePath"%')
      )
      AND (sources.through IS NULL OR run.ordinal <= sources.through)
      AND COALESCE(run.status, '') <> 'rolled_back'
      AND NOT (
        item.type = 'user_message'
        AND COALESCE(run.status, '') IN ('queued', 'cancelled')
        AND json_extract(run.payload_json, '$.startedAt') IS NULL
      )
      AND COALESCE(json_extract(item.payload_json, '$.streaming'), 0) = 0
    ORDER BY sources.depth, item.ordinal DESC, item.turn_item_id
  `;
});

/** The attachments of the messages in the thread's queue, which have no item until they run. */
const queuedOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly attachments: string | null }>`
    SELECT json_extract(message.payload_json, '$.attachments') AS attachments
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.thread_id = ${threadId} AND run.status = 'queued'
    ORDER BY run.ordinal
  `;
});

const decodeAttachments = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);

/** How a file came up, the most deliberate first. */
const HOW = ["attached", "linked", "viewed", "mentioned"] as const;
type How = (typeof HOW)[number];

interface Shown extends Pick<Entry, "name" | "kind" | "path" | "attachmentId"> {
  readonly how: How;
}

interface Found extends Shown, Pick<Entry, "from" | "itemId" | "at"> {
  readonly position: Position;
}

const named = (path: string | null, how: How): ReadonlyArray<Shown> => {
  const kind = path === null ? null : kindOf(path);
  return path === null || kind === null ? [] : [{ path, name: NodePath.basename(path), kind, how }];
};

const NOT_A_PATH = /^(?:[a-z][a-z\d+.-]*:|\/\/|[#?])/i;

/** The file a Markdown destination names, from `folder` when it is relative. */
export const pathIn = (target: string, folder: string) => {
  const resolved = (path: string) =>
    resolveMarkdownFileLink(path, folder, folder, NodeOS.homedir());
  const found = resolved(target) ?? (NOT_A_PATH.test(target) ? null : resolved("./" + target));
  return found === null ? null : NodePath.resolve(folder, found.position.path);
};

const viewedPath = (viewed: string, folder: string) => {
  if (!viewed.startsWith("file:")) return NodePath.resolve(folder, viewed);
  try {
    return NodeURL.fileURLToPath(viewed);
  } catch {
    return null;
  }
};

const attachedIn = Effect.fnUntraced(function* (attachments: string | null, folder: string) {
  const files =
    attachments === null
      ? []
      : yield* decodeAttachments(attachments).pipe(Effect.orElseSucceed(() => []));
  return files.flatMap((attachment): ReadonlyArray<Shown> => {
    const path = resolveAttachmentPath({ attachmentsDir: folder, attachment });
    const kind = attachment.type === "image" ? "image" : (kindOf(attachment.name) ?? "file");
    return path === null
      ? []
      : [{ path, name: attachment.name, kind, attachmentId: attachment.id, how: "attached" }];
  });
});

const shownBy = Effect.fnUntraced(function* (row: Row, folder: string, attachmentsDir: string) {
  if (row.viewed !== null) return named(viewedPath(row.viewed, folder), "viewed");
  const text = row.text ?? "";
  return [
    ...(yield* attachedIn(row.attachments, attachmentsDir)),
    ...extractMarkdownLinkHrefs(text).flatMap((href) => named(pathIn(href, folder), "linked")),
    ...extractInlineCodeSpans(text).flatMap((code) => named(pathIn(code, folder), "mentioned")),
    ...absoluteFilePathMatches(text, false).flatMap(({ path }) =>
      named(pathIn(path, folder), "mentioned"),
    ),
  ];
});

/** Where `caller` may see files a thread shows: over a link, the person sees them wherever they are. */
export const reachedBy = (caller: Caller, folders: Folders.Implementation) =>
  linkedPerson(caller)
    ? Effect.succeed("any" as const)
    : Folders.reachable(caller, [folders], "read");

/** The file at `path`, or null when there is none or its real path is outside `reached`. */
const statIn = (path: string, reached: "any" | ReadonlyArray<string>) =>
  Effect.promise(async () => {
    try {
      const real = await NodeFS.promises.realpath(path);
      return reached === "any" || reached.some((folder) => Folders.isWithin(real, folder))
        ? await NodeFS.promises.stat(real)
        : null;
    } catch {
      return null;
    }
  });

const sizeOf = (stat: NodeFS.Stats | null) =>
  stat?.isFile() === true
    ? { sizeBytes: stat.size, modifiedAt: Math.trunc(stat.mtimeMs) }
    : { sizeBytes: null, modifiedAt: null };

export const register = Effect.fnUntraced(function* (
  { failure }: Drive,
  folders: Folders.Implementation,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const vcs = yield* VcsProcess.VcsProcess;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;

  /** Which of `paths` Git tracks in the checkout at `folder`; none when it is not one. */
  const trackedIn = (folder: string, paths: ReadonlyArray<string>) => {
    const inside = paths.filter((path) => path.startsWith(folder + NodePath.sep));
    return inside.length === 0
      ? Effect.succeed([])
      : vcs
          .run({
            operation: "threads.media",
            command: "git",
            cwd: folder,
            args: ["--literal-pathspecs", "ls-files", "-z", "--", ...inside],
          })
          .pipe(
            Effect.map(({ stdout }) =>
              stdout
                .split("\0")
                .filter((path) => path !== "")
                .map((path) => NodePath.join(folder, path)),
            ),
            Effect.orElseSucceed(() => []),
          );
  };

  yield* Command.handle(List, (input, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOf(caller, input.threadId);
      const after = input.cursor === undefined ? undefined : yield* decodeCursor(input.cursor);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const folder = yield* workspaces.agentFolder(shell).pipe(Effect.mapError(failure));
      const waiting = yield* queuedOf(threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(failure),
      );
      const rows = yield* rowsOf(threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(failure),
      );
      const worksIn = new Map([[threadId, folder]]);
      for (const row of rows) {
        if (worksIn.has(row.threadId)) continue;
        const itsOwn = yield* workspaces.agentFolder(row).pipe(Effect.orElseSucceed(() => folder));
        worksIn.set(row.threadId, NodeFS.existsSync(itsOwn) ? itsOwn : folder);
      }
      const found = new Map<string, Found>();
      for (const row of rows) {
        const base = worksIn.get(row.threadId) ?? folder;
        for (const [index, shown] of (yield* shownBy(row, base, attachmentsDir)).entries()) {
          const newer = found.get(shown.path);
          if (newer === undefined) {
            found.set(shown.path, {
              ...shown,
              from: row.createdBy === "user" ? "user" : "agent",
              itemId: TurnItemId.make(row.itemId),
              at: row.at,
              position: { depth: row.depth, ordinal: row.ordinal, itemId: row.itemId, index },
            });
          } else if (HOW.indexOf(shown.how) < HOW.indexOf(newer.how)) {
            found.set(shown.path, { ...newer, how: shown.how });
          }
        }
      }
      const { only, attachments } = input;
      const query = folded(input.query?.trim() ?? "");
      const isAsked = (id: ChatAttachmentId | undefined) =>
        attachments === undefined || (id !== undefined && attachments.includes(id));
      const wanted = [...found.values()].filter(
        ({ kind, name, attachmentId, position }) =>
          (only === undefined || (kind === "file") === (only === "files")) &&
          folded(name).includes(query) &&
          isAsked(attachmentId) &&
          (after === undefined || isAfter(position, after)),
      );
      const reached = yield* reachedBy(caller, folders);
      const limit = input.limit ?? DEFAULT_LIMIT;
      const listed: Array<{ readonly entry: Entry; readonly position: Position }> = [];
      for (let next = 0; next < wanted.length && listed.length <= limit; next += LOOKED_UP) {
        const files = wanted.slice(next, next + LOOKED_UP);
        const droppable = files
          .filter(({ how, kind }) => how !== "attached" && (how !== "linked" || kind === "file"))
          .map(({ path }) => path);
        const tracked = new Set(
          (yield* Effect.forEach(new Set(worksIn.values()), (each) =>
            trackedIn(each, droppable),
          )).flat(),
        );
        const there = yield* Effect.forEach(
          files.filter(({ path }) => !tracked.has(path)),
          ({ how, position, ...shown }) =>
            Effect.map(statIn(shown.path, how === "attached" ? "any" : reached), (stat) =>
              stat?.isFile() !== true && (how === "mentioned" || stat !== null)
                ? []
                : [{ entry: { ...shown, ...sizeOf(stat) }, position }],
            ),
          { concurrency: 16 },
        );
        listed.push(...there.flat());
      }
      const page = listed.slice(0, limit);
      const last = page.at(-1);
      const attached = yield* Effect.forEach(waiting, ({ attachments }) =>
        attachedIn(attachments, attachmentsDir),
      );
      const queued = yield* Effect.forEach(
        attached.flat().filter(({ attachmentId }) => isAsked(attachmentId)),
        ({ how: _, ...file }) =>
          Effect.map(statIn(file.path, "any"), (stat) => ({ ...file, ...sizeOf(stat) })),
        { concurrency: 16 },
      );
      const hasMore = listed.length > limit;
      return {
        media: page.map(({ entry }) => entry),
        hasMore,
        nextCursor: hasMore && last !== undefined ? encodeCursor(last.position) : null,
        ...(queued.length > 0 ? { queued } : {}),
      };
    }),
  );
});
