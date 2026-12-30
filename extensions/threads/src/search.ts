import { fenced } from "@unblock/contracts/caller";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchSource,
  OrchestrationV2SearchThreadInput,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@unblock/orchestration-contracts";
import { findPositions } from "@unblock/orchestration/host/find-positions";
import * as ThreadSearch from "@unblock/orchestration/orchestration/ThreadSearch";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, refuse } from "./commands.ts";

const DEFAULT_LIMIT = 20;

const Search = Command.make("threads.search", {
  title: "Search threads",
  description: `Finds threads by title, branch and project, then by the text of their finished messages, best first; settled threads too, subagent threads and threads moved away not. Each match says what matched, in matchedIn, with an excerpt: the field's text, or for a message the words around the hit, its messageId and who wrote it. At most limit matches (default ${DEFAULT_LIMIT}, max 50), without paging: narrow the query or pass projectId for more. threads.find with the messageId's text finds the hit inside the thread.`,
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    query: OrchestrationSearchThreadsInput.fields.query,
    projectId: Schema.optional(ProjectId),
    limit: OrchestrationSearchThreadsInput.fields.limit,
  }),
  output: Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        projectId: ProjectId,
        title: Schema.String,
        matchedIn: Schema.Literals([
          "title",
          "branch",
          "project",
          "pull-request",
          "issue",
          "environment",
          "reference",
          "message",
        ]),
        excerpt: Schema.String,
        messageId: Schema.optional(MessageId),
        author: Schema.optional(OrchestrationThreadSearchSource),
        messageCreatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
      }),
    ),
  }),
});

const Place = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  runId: Schema.NullOr(RunId),
  position: Schema.optional(NonNegativeInt),
  historyCursor: Schema.optional(TrimmedNonEmptyString),
});

const Find = Command.make("threads.find", {
  title: "Find in a thread",
  description:
    "Finds text in a thread's messages and plans as they read. totalMatches counts every hit; index picks the one to show (default 0, the oldest), and match is that hit: its entry (a message id or an item id), its run, which hit inside the entry it is, and where the entry sits. entries lists up to 17 entries with hits around it, each with the index of its first hit and how many it holds. position is the entry's place in the timeline: threads.read with view activity and afterPosition one less starts there; historyCursor is a threads.history cursor whose page ends with it.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    threadId: ThreadId,
    query: OrchestrationV2SearchThreadInput.fields.query,
    index: Schema.optional(NonNegativeInt),
  }),
  output: Schema.Struct({
    snapshotSequence: NonNegativeInt,
    totalMatches: NonNegativeInt,
    activeIndex: NonNegativeInt,
    match: Schema.NullOr(Schema.Struct({ ...Place.fields, occurrence: NonNegativeInt })),
    entries: Schema.Array(
      Schema.Struct({ ...Place.fields, startIndex: NonNegativeInt, count: NonNegativeInt }),
    ),
  }),
});

export const register = Effect.fnUntraced(function* ({ failure }: Drive) {
  const search = yield* ThreadSearch.ThreadSearch;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const placed = yield* Effect.context<Effect.Services<ReturnType<typeof findPositions>>>();

  yield* Command.handle(Search, ({ query, projectId, limit }, caller) =>
    search
      .searchThreads({
        query,
        projectId,
        limit: limit ?? DEFAULT_LIMIT,
        overLimitedLink: fenced(caller),
      })
      .pipe(
        Effect.mapError(failure),
        Effect.map(({ matches }) => ({
          matches: matches.map((match) =>
            match.source === "title"
              ? {
                  threadId: match.threadId,
                  projectId: match.projectId,
                  title: match.title,
                  matchedIn: match.hint?.field ?? "title",
                  excerpt: match.hint?.text ?? match.title,
                }
              : {
                  threadId: match.threadId,
                  projectId: match.projectId,
                  title: match.title,
                  matchedIn: "message" as const,
                  excerpt: match.snippet ?? "",
                  author: match.source,
                  ...(match.messageId === undefined ? {} : { messageId: match.messageId }),
                  ...(match.messageCreatedAt === undefined
                    ? {}
                    : { messageCreatedAt: match.messageCreatedAt }),
                },
          ),
        })),
      ),
  );

  yield* Command.handle(Find, ({ threadId, query, index }) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      const found = yield* threads
        .searchThread({ threadId, query, index: index ?? 0 })
        .pipe(Effect.mapError(failure));
      const navigation = found.navigation ?? [];
      const positions = yield* findPositions({
        threadId,
        snapshotSequence: found.snapshotSequence,
        entryIds: [...new Set(navigation.map((entry) => entry.entryId))],
      }).pipe(Effect.provideContext(placed), Effect.mapError(failure));
      const place = (entryId: string) => positions.get(entryId) ?? {};
      return {
        snapshotSequence: found.snapshotSequence,
        totalMatches: found.totalMatches,
        activeIndex: found.activeIndex,
        match: found.match === null ? null : { ...found.match, ...place(found.match.entryId) },
        entries: navigation.map(({ entryId, runId, startIndex, count }) =>
          Object.assign({ entryId, runId, startIndex, count }, place(entryId)),
        ),
      };
    }),
  );
});
