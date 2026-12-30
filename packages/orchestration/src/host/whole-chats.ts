import * as NodeFS from "node:fs";

import {
  ChatAttachment,
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import { OrchestrationMessageContext } from "@unblock/orchestration-contracts/composerContext";
import { questionAnswerEntries } from "@unblock/orchestration-shared/questionAnswers";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration/EventSink.ts";
import * as ImportedHistory from "../orchestration/importedHistory.ts";
import * as ThreadCommandExecutor from "../orchestration/ThreadCommandExecutor.ts";
import * as ThreadImportService from "../orchestration/ThreadImportService.ts";
import * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import * as Parcel from "./parcel.ts";
import { withAttachmentNames } from "./thread-moves.ts";
import { importedThreadId } from "./thread-arrivals.ts";
import * as ThreadWorkspaces from "./thread-workspaces.ts";

const READ_PAGE = 200;
const WRITE_PAGE = 250;
export const CHAT = "chat.jsonl";
const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const Line = Schema.Struct({
  position: Schema.Int,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: IsoDateTime,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  context: Schema.optional(OrchestrationMessageContext),
});
type Line = typeof Line.Type;
const LineJson = Schema.fromJsonString(Line);
const encodeLine = Schema.encodeSync(LineJson);
const decodeLine = Schema.decodeUnknownEffect(LineJson);

export class ChatRefused extends Schema.TaggedError<ChatRefused>()("ChatRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const refuse = (reason: string) => Effect.fail(new ChatRefused({ reason }));
const toRefusal = (error: { readonly message: string }) =>
  new ChatRefused({ reason: error.message });

/** Which chat a move makes here: the same for every carrier and every repeat. */
export interface Origin {
  readonly machine: string;
  readonly extension: string;
  readonly reference: string;
  readonly moveId: string;
}

const sourceOf = (origin: Origin) => ({
  environmentId: EnvironmentId.make(origin.machine),
  threadId: ThreadId.make(`chat:${origin.extension}:${origin.reference}`),
  handoffId: TrimmedNonEmptyString.make(origin.moveId),
});

const threadIdOf = (origin: Origin) => {
  const source = sourceOf(origin);
  return importedThreadId(source.environmentId, source.threadId, source.handoffId);
};

/** The words of an item that is part of a conversation, when it has any or carries files. */
const said = (
  item: OrchestrationV2TurnItem,
): Pick<Line, "role" | "text" | "attachments" | "context"> | undefined => {
  switch (item.type) {
    case "user_message":
      return {
        role: "user",
        text: item.text,
        attachments: item.attachments,
        ...(item.context === undefined ? {} : { context: item.context }),
      };
    case "assistant_message":
      return { role: "assistant", text: item.text, attachments: item.attachments ?? [] };
    case "proposed_plan":
      return { role: "assistant", text: item.markdown, attachments: [] };
    case "user_input_request": {
      if (item.questionAnswer === undefined) return undefined;
      const answered = questionAnswerEntries(item.questionAnswer, item.questions).flatMap(
        ({ question, text, noneSelected, attachments }) => {
          const answer = noneSelected ? "None selected" : text;
          return answer === "" && attachments.length === 0
            ? []
            : [{ text: [question, answer].filter(Boolean).join("\n"), attachments }];
        },
      );
      return {
        role: "user",
        text: answered.map(({ text }) => text).join("\n\n"),
        attachments: answered.flatMap(({ attachments }) => attachments),
      };
    }
    default:
      return undefined;
  }
};

/** Sends whole chats to another machine and takes them in, without starting anything in them. */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const imports = yield* ThreadImportService.ThreadImportService;
  const sink = yield* EventSink.EventSinkV2;
  const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const workspaces = yield* ThreadWorkspaces.ThreadWorkspaces;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;

  const fileOf = (attachment: ChatAttachment) => {
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    const stat = path === null ? undefined : NodeFS.statSync(path, { throwIfNoEntry: false });
    return path !== null && stat?.isFile() === true ? { path, size: stat.size } : undefined;
  };

  const pagesOf = <A>(
    threadId: ThreadId,
    view: "messages" | "activity",
    each: (position: number, item: OrchestrationV2TurnItem) => A | undefined,
  ) =>
    Effect.gen(function* () {
      const found: Array<A> = [];
      for (let after = -1; ;) {
        const page = yield* threads
          .getTimelinePage(threadId, { afterPosition: after, limit: READ_PAGE, view })
          .pipe(Effect.mapError(() => new ChatRefused({ reason: "The chat could not be read." })));
        for (const { position, item } of page.items) {
          const kept = each(position, item);
          if (kept !== undefined) found.push(kept);
          after = position;
        }
        if (!page.hasMore || page.items.length === 0) return found;
      }
    });

  /** Taken under the chat's own lock, so a run that was being written is seen. */
  const idle = (threadId: ThreadId) =>
    locks.withLock(
      threadId,
      Effect.gen(function* () {
        const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(toRefusal));
        if (shell === null || shell.deletedAt !== null) {
          return yield* refuse(`There is no thread ${threadId}.`);
        }
        const { runs } = yield* threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.mapError(toRefusal));
        if (
          runs.some((run) => ACTIVE.has(run.status)) ||
          shell.pendingRuntimeRequest !== null ||
          (shell.pendingBackgroundTasks ?? []).length > 0
        ) {
          return yield* refuse("Its chat is still working. Stop it or wait for it, then move it.");
        }
      }),
    );

  /** The whole chat as what goes into a parcel, refused while anything still works in it. */
  const pack = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* idle(threadId);
      const files: Array<Parcel.Item> = [];
      const sentAnswers = new Set<string>();
      const messages = yield* pagesOf(threadId, "activity", (position, item) => {
        if (item.type === "user_message") sentAnswers.add(item.messageId);
        const message = said(item);
        if (message === undefined) return undefined;
        const at =
          (item.type === "user_input_request" ? item.completedAt : item.startedAt) ??
          item.updatedAt;
        return {
          position,
          message,
          at,
          sentAs: item.type === "user_input_request" ? `async-answer:${item.requestId}` : undefined,
        };
      });
      const lines = messages.flatMap(({ position, message, at, sentAs }) => {
        if (sentAs !== undefined && sentAnswers.has(sentAs)) return [];
        const gone: Array<ChatAttachment> = [];
        const sent: Array<ChatAttachment> = [];
        for (const attachment of message.attachments ?? []) {
          const file = fileOf(attachment);
          if (file === undefined) {
            gone.push(attachment);
            continue;
          }
          files.push({ path: `files/${files.length}`, file: file.path });
          sent.push({ ...attachment, sizeBytes: file.size });
        }
        const text = withAttachmentNames(message.text, gone);
        if (text.trim() === "" && sent.length === 0) return [];
        return encodeLine({
          position,
          role: message.role,
          text,
          createdAt: IsoDateTime.make(DateTime.formatIso(at)),
          ...(sent.length === 0 ? {} : { attachments: sent }),
          ...(message.context === undefined ? {} : { context: message.context }),
        });
      });
      const chat = new TextEncoder().encode(lines.map((line) => `${line}\n`).join(""));
      return [{ path: CHAT, bytes: chat }, ...files] satisfies ReadonlyArray<Parcel.Item>;
    });

  /** Makes the chat a parcel holds, or goes on with one an interrupted import left. */
  const unpack = (input: {
    readonly origin: Origin;
    readonly parcel: Parcel.Parcel;
    readonly environmentId: EnvironmentId;
    /** What the chat belongs to here. */
    readonly reference: string;
    readonly folder: string;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
  }) =>
    Effect.gen(function* () {
      const { origin, parcel } = input;
      const lines = yield* parcel.text(CHAT).pipe(
        Effect.flatMap((text) =>
          Effect.forEach(
            text.split("\n").filter((line) => line !== ""),
            (line) => decodeLine(line),
          ),
        ),
        Effect.mapError(() => new ChatRefused({ reason: "The chat sent was not valid." })),
      );
      const projectId = yield* workspaces
        .ensureProject(input.folder)
        .pipe(Effect.mapError(toRefusal));
      const owner = TrimmedNonEmptyString.make(input.reference);
      const { threadId } = yield* imports
        .importThread({
          source: sourceOf(origin),
          projectId,
          title: TrimmedNonEmptyString.make(input.title),
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: "default",
          linkOrigin: undefined,
          workflowRun: {
            environmentId: input.environmentId,
            workflow: TrimmedNonEmptyString.make(origin.extension),
            runId: owner,
            step: owner,
          },
          messages: [],
        })
        .pipe(Effect.mapError(toRefusal));

      let sent = 0;
      for (let start = 0; start < lines.length; start += WRITE_PAGE) {
        const page = lines.slice(start, start + WRITE_PAGE);
        const files = page.map((line) =>
          (line.attachments ?? []).map((attachment) => {
            const index = sent++;
            const extension = parseAttachmentFileExtension(attachment.id) ?? "bin";
            const base = createDeterministicAttachmentId(threadId, `${origin.moveId}:${index}`);
            const here = { ...attachment, id: ChatAttachmentId.make(`${base}-${extension}`) };
            return {
              index,
              here,
              path: resolveAttachmentPath({ attachmentsDir, attachment: here }),
            };
          }),
        );
        const last = ImportedHistory.importedMessageId(threadId, start + page.length - 1);
        const written = yield* threads
          .getMessagesById(threadId, [last])
          .pipe(Effect.mapError(toRefusal));
        if (written.has(last)) continue;
        for (const { index, here, path } of files.flat()) {
          if (path === null)
            return yield* refuse(`The attachment ${here.name} can't be kept here.`);
          yield* parcel.file(`files/${index}`, path);
        }
        yield* sink
          .write({
            events: page.flatMap((line, offset) =>
              ImportedHistory.importedMessageEvents({
                prefix: ThreadImportService.IMPORT_EVENT_PREFIX,
                threadId,
                index: start + offset,
                message: {
                  role: line.role,
                  text: line.text,
                  createdAt: line.createdAt,
                  context: line.context,
                  attachments: files[offset]!.map(({ here }) => here),
                },
              }),
            ),
          })
          .pipe(
            Effect.mapError(
              () => new ChatRefused({ reason: "The chat sent could not be written here." }),
            ),
          );
      }

      const here = yield* pagesOf(threadId, "messages", (position) => position);
      if (here.length !== lines.length) {
        return yield* refuse(
          `Only ${here.length} of the chat's ${lines.length} messages could be kept, so it was not taken in.`,
        );
      }
      return {
        threadId,
        projectId,
        positionOf: (old: number) => {
          const index = lines.findLastIndex(({ position }) => position <= old);
          return here[index] ?? null;
        },
      };
    });

  /** Deletes the chat an import made, or began to make, when there is one. */
  const discard = (origin: Origin) =>
    Effect.gen(function* () {
      const threadId = threadIdOf(origin);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null) return;
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`command:chat-move:${origin.moveId}:discard`),
        threadId,
      });
    }).pipe(Effect.mapError(toRefusal));

  return { pack, unpack, discard };
});

export type WholeChats = Effect.Success<typeof make>;
