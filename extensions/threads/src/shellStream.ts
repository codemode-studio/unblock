import { type Caller, fenced } from "@unblock/contracts/caller";
import {
  clampedPositiveInt,
  type EnvironmentId,
  isOlderSettledThreadShell,
  OrchestrationV2OlderSettledCursor,
  OrchestrationV2SubscribeShellInput,
  type OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@unblock/orchestration-contracts";
import * as OrchestrationEventStore from "@unblock/orchestration/persistence/OrchestrationEventStore";
import * as ProjectStore from "@unblock/orchestration/orchestration-v2/ProjectStore";
import { shellReplayFromChanges } from "@unblock/orchestration/orchestration-v2/ShellChangeLog";
import {
  applyShellStreamWireOptions,
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  loadSubscriberShellSnapshot,
  planShellResume,
  type ShellApplicationEvent,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
} from "@unblock/orchestration/orchestration-v2/ShellStream";
import * as ThreadManagementService from "@unblock/orchestration/orchestration-v2/ThreadManagementService";
import { Command, Stream as UnblockStream } from "@unblock/sdk";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import * as Fence from "./fence.ts";
import * as Sidebar from "./sidebar.ts";

export const Input = OrchestrationV2SubscribeShellInput.mapFields(
  Struct.pick(["compactShell", "compactIds", "acceptShellDeltas"]),
);
export type Input = typeof Input.Type;

class ShellStreamFailed extends Schema.TaggedError<ShellStreamFailed>()("ShellStreamFailed", {
  message: Schema.String,
}) {}

const SHELL_EVENT_BATCH_SIZE = 512;

const sequenced = (
  item: OrchestrationV2ShellStreamItem,
): ReadonlyArray<UnblockStream.Sequenced<OrchestrationV2ShellStreamItem>> => {
  if (item.kind === "snapshot") return [{ sequence: item.snapshot.snapshotSequence, item }];
  return "sequence" in item ? [{ sequence: item.sequence, item }] : [];
};

/**
 * For work from a link below full access, only the threads it started, the
 * projects they are in, and what keeps the stream going. Whether a thread is
 * the link's is learned once, from its shell.
 */
const onlySeen = (caller: Caller) =>
  Effect.gen(function* () {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const seen = new Map<string, boolean>();
    const projects = new Set<string>();
    const note = (shell: OrchestrationV2ThreadShell) => {
      const sees = Fence.sees(caller, shell);
      seen.set(shell.id, sees);
      if (sees) projects.add(shell.projectId);
      return sees;
    };
    const sees = (threadId: string) => {
      const known = seen.get(threadId);
      return known !== undefined
        ? Effect.succeed(known)
        : threadManagement.getThreadShell(ThreadId.make(threadId)).pipe(
            Effect.map((shell) => shell !== null && note(shell)),
            Effect.orElseSucceed(() => false),
          );
    };
    return (item: OrchestrationV2ShellStreamItem): Effect.Effect<boolean> => {
      switch (item.kind) {
        case "thread.updated":
          return Effect.succeed(note(item.thread));
        case "thread.patched":
        case "thread.removed":
          return sees(item.threadId);
        case "project.updated":
          return Effect.succeed(projects.has(item.project.id));
        case "project.removed":
          return Effect.succeed(projects.has(item.projectId));
        default:
          return Effect.succeed(true);
      }
    };
  });

const seenSnapshot = (caller: Caller, item: OrchestrationV2ShellStreamItem) => {
  if (item.kind !== "snapshot") return item;
  const { olderSettled: _olderSettled, ...snapshot } = item.snapshot;
  const threads = snapshot.threads.filter((shell) => Fence.sees(caller, shell));
  const archivedThreads = snapshot.archivedThreads.filter((shell) => Fence.sees(caller, shell));
  const projectIds = new Set([...threads, ...archivedThreads].map((shell) => shell.projectId));
  return {
    ...item,
    snapshot: {
      ...snapshot,
      threads,
      archivedThreads,
      projects: snapshot.projects.filter((project) => projectIds.has(project.id)),
    },
  };
};

const fencedFor =
  (caller: Caller) =>
  <E, R>(stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>) =>
    fenced(caller)
      ? Stream.unwrap(
          Effect.map(onlySeen(caller), (keep) =>
            stream.pipe(
              Stream.map((item) => seenSnapshot(caller, item)),
              Stream.filterEffect(keep),
            ),
          ),
        )
      : stream;

/** The active threads, the projects, and per project how many older settled threads it leaves out. */
const boundedSnapshot = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  return yield* loadSubscriberShellSnapshot({
    sql: yield* SqlClient.SqlClient,
    listShellIndex: threadManagement.listActiveShellIndex(),
    readThreads: (threadIds) =>
      threadManagement.readShellSnapshot({
        location: "active",
        ...(threadIds === undefined ? {} : { threadIds }),
      }),
    listProjects: (yield* ProjectStore.ProjectStoreV2).listShells(),
    latestSequence: (yield* OrchestrationEventStore.OrchestrationEventStore)
      .latestApplicationSequence,
    options: { omitIdleSubagents: false, omitOlderSettled: true },
  });
});

const unfencedItems = (after: number | undefined) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projects = yield* ProjectStore.ProjectStoreV2;
      let subagentThreadIds = new Set<string>();

      const loadSnapshot = Effect.map(boundedSnapshot, (loaded) => {
        subagentThreadIds = loaded.subagentThreadIds;
        return loaded.snapshot;
      });

      const projectItem = (
        stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
      ) =>
        stored.type === "project.deleted"
          ? Effect.succeed({
              kind: "project.removed" as const,
              sequence: stored.sequence,
              projectId: stored.aggregateId,
            })
          : Effect.map(projects.getShell(stored.aggregateId), (project) =>
              Option.match(project, {
                onNone: () => ({
                  kind: "project.removed" as const,
                  sequence: stored.sequence,
                  projectId: stored.aggregateId,
                }),
                onSome: (value) => ({
                  kind: "project.updated" as const,
                  sequence: stored.sequence,
                  project: value,
                }),
              }),
            );

      const projectShellItems = Effect.fnUntraced(function* (
        events: ReadonlyArray<ShellApplicationEvent>,
      ) {
        const coalesced = coalesceShellApplicationEvents(events);
        const threadIds = coalesced.flatMap((stored) =>
          "aggregateKind" in stored ? [] : [stored.event.threadId],
        );
        const batch =
          threadIds.length > 1
            ? yield* threadManagement
                .getShellSnapshot({ threadIds })
                .pipe(Effect.orElseSucceed(() => null))
            : null;
        const batchedShells =
          batch === null
            ? null
            : new Map(
                [...batch.threads, ...batch.archivedThreads].map(
                  (shell) => [shell.id, shell] as const,
                ),
              );
        return yield* Effect.forEach(
          coalesced,
          (stored) =>
            Effect.gen(function* () {
              if ("aggregateKind" in stored) return yield* projectItem(stored);
              const threadId = stored.event.threadId;
              const shell =
                batchedShells === null
                  ? yield* threadManagement.getThreadShell(threadId)
                  : (batchedShells.get(threadId) ?? null);
              return shellStreamItemFromThreadShell({ stored, shell });
            }),
          { concurrency: 8 },
        );
      });

      const toShellStream = <E, R>(stream: Stream.Stream<ShellApplicationEvent, E, R>) =>
        stream.pipe(
          Stream.groupedWithin(SHELL_EVENT_BATCH_SIZE, Duration.millis(50)),
          Stream.mapEffect((events) => projectShellItems(Array.from(events))),
          Stream.flatMap(Stream.fromIterable),
        );

      const liveFrom = (afterSequence: number) =>
        bufferShellLiveStream(
          toShellStream(
            applicationEvents.streamProjectedApplicationEvents({
              afterSequence,
              project: toShellApplicationEvent,
              filter: (stored) => shouldPublishShellApplicationEvent(stored, subagentThreadIds),
            }),
          ),
        );

      const snapshotThenLive = Effect.map(loadSnapshot, (snapshot) =>
        Stream.concat(
          Stream.fromIterable(
            shellStreamItemsFromInitialSnapshot({ snapshot, resolvedRepositoryIdentityRoots: [] }),
          ),
          liveFrom(snapshot.snapshotSequence),
        ),
      );

      if (after === undefined) return yield* snapshotThenLive;

      const resume = yield* planShellResume(
        applicationEvents,
        after,
        yield* applicationEvents.latestApplicationSequence,
      );
      if (resume.kind === "snapshot") return yield* snapshotThenLive;

      const highWater = resume.throughSequence;
      subagentThreadIds = new Set(yield* threadManagement.listActiveSubagentThreadIds());
      let replayed: ReadonlyArray<ShellApplicationEvent> = [];
      if (after < highWater) {
        if (resume.kind === "changes") {
          replayed = shellReplayFromChanges(resume.changes, after, subagentThreadIds);
        } else {
          const events = yield* applicationEvents
            .readApplicationEvents({
              afterSequence: after,
              throughSequence: highWater,
              skipUnknownEventTypes: true,
            })
            .pipe(
              Stream.filter((stored) =>
                shouldPublishShellApplicationEvent(stored, subagentThreadIds),
              ),
              Stream.runCollect,
            );
          if (after < (yield* applicationEvents.prunedThroughSequence)) {
            return yield* snapshotThenLive;
          }
          replayed = events.map(toShellApplicationEvent);
        }
      }
      return Stream.concat(toShellStream(Stream.fromIterable(replayed)), liveFrom(highWater));
    }).pipe(
      Effect.mapError(
        () => new ShellStreamFailed({ message: "Failed to prepare the list of threads." }),
      ),
    ),
  ).pipe(
    Stream.mapError(
      () => new ShellStreamFailed({ message: "Failed while streaming the list of threads." }),
    ),
  );

export const subscribe = (input: Input, after: number | undefined, caller: Caller) =>
  unfencedItems(after).pipe(
    fencedFor(caller),
    (stream) =>
      applyShellStreamWireOptions(
        input.acceptShellDeltas === true ? stream : skipUnchangedThreadShells(stream),
        {
          compactShell: input.compactShell === true,
          compactIds: input.compactIds === true,
          acceptShellDeltas: input.acceptShellDeltas === true,
        },
      ),
    Stream.mapError(
      () => new ShellStreamFailed({ message: "Failed while streaming the list of threads." }),
    ),
    Stream.flatMap((item) => Stream.fromIterable(sequenced(item))),
  );

const countOlderSettled = (caller: Caller) =>
  Effect.fnUntraced(function* (before: string) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    if (!fenced(caller)) {
      return (yield* threadManagement.listOlderSettledThreads({
        before: { settledAt: before },
        limit: 0,
      })).counts;
    }
    const beforeMs = Date.parse(before);
    const counts = new Map<ProjectId, number>();
    for (const shell of (yield* threadManagement.getShellSnapshot({ location: "active" }))
      .threads) {
      if (Fence.sees(caller, shell) && isOlderSettledThreadShell(shell, beforeMs)) {
        counts.set(shell.projectId, (counts.get(shell.projectId) ?? 0) + 1);
      }
    }
    return Array.from(counts, ([projectId, count]) => ({ projectId, count }));
  });

export const sidebar = (environmentId: EnvironmentId, caller: Caller) =>
  Stream.unwrap(
    Effect.map(Effect.context<ThreadManagementService.ThreadManagementService>(), (services) =>
      Sidebar.fromShell(unfencedItems(undefined), {
        environmentId,
        sees: (shell) => Fence.sees(caller, shell),
        countOlderSettled: (before) =>
          countOlderSettled(caller)(before).pipe(
            Effect.provideContext(services),
            Effect.mapError(
              () => new ShellStreamFailed({ message: "Failed to count older settled threads." }),
            ),
          ),
      }),
    ),
  );

const OLDER_SETTLED_DEFAULT_LIMIT = 25;
const OLDER_SETTLED_BATCH = 50;

const OlderSettledCursor = Schema.fromJsonString(OrchestrationV2OlderSettledCursor);

const encodeOlderSettledCursor = (shell: OrchestrationV2ThreadShell) =>
  shell.settledAt === null
    ? null
    : Buffer.from(
        Schema.encodeSync(OlderSettledCursor)({
          settledAt: DateTime.formatIso(shell.settledAt),
          threadId: shell.id,
        }),
      ).toString("base64url");

const decodeOlderSettledCursor = (cursor: string) =>
  Schema.decodeUnknownOption(OlderSettledCursor)(Buffer.from(cursor, "base64url").toString("utf8"));

export const OlderSettled = Command.make("threads.olderSettled", {
  title: "List older settled threads",
  description:
    "The settled threads the threads.shell snapshot leaves out and counts under olderSettled, most recently settled first, in one project or all. Page with cursor; threads.list with settled true lists every settled thread.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  acceptsLinks: true,
  input: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    cursor: Schema.optional(
      Schema.String.annotate({ description: "nextCursor of the last page." }),
    ),
    limit: Schema.optional(clampedPositiveInt(OLDER_SETTLED_BATCH)).annotate({
      description: `Default ${OLDER_SETTLED_DEFAULT_LIMIT}, max ${OLDER_SETTLED_BATCH}.`,
    }),
  }),
  output: Schema.Struct({
    threads: Schema.Array(OrchestrationV2ThreadShell),
    nextCursor: Schema.NullOr(Schema.String),
  }),
});

export const register = Command.handle(
  OlderSettled,
  ({ projectId, cursor, limit = OLDER_SETTLED_DEFAULT_LIMIT }, caller) =>
    Effect.gen(function* () {
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const start =
        cursor === undefined
          ? Option.map(
              Option.fromNullishOr((yield* boundedSnapshot).snapshot.olderSettled),
              (older) => ({ settledAt: older.before }),
            )
          : decodeOlderSettledCursor(cursor);
      if (cursor !== undefined && Option.isNone(start)) {
        return yield* new Command.Failure({
          reason: "That cursor is not one threads.olderSettled gave.",
        });
      }
      const found: Array<OrchestrationV2ThreadShell> = [];
      let before: OrchestrationV2OlderSettledCursor | null = Option.getOrNull(start);
      while (before !== null && found.length <= limit) {
        const { threadIds } = yield* threadManagement.listOlderSettledThreads({
          before,
          ...(projectId === undefined ? {} : { projectIds: [projectId] }),
          limit: OLDER_SETTLED_BATCH,
        });
        const shells = new Map(
          (yield* Effect.flatten(
            threadManagement.readShellSnapshot({ location: "active", threadIds }),
          )).threads.map((shell) => [shell.id, shell] as const),
        );
        const settled = threadIds.flatMap((threadId) => {
          const shell = shells.get(threadId);
          return shell?.settledAt == null ? [] : [{ shell, settledAt: shell.settledAt }];
        });
        found.push(...settled.flatMap(({ shell }) => (Fence.sees(caller, shell) ? [shell] : [])));
        const last = settled.at(-1);
        before =
          threadIds.length < OLDER_SETTLED_BATCH || last === undefined
            ? null
            : { settledAt: DateTime.formatIso(last.settledAt), threadId: last.shell.id };
      }
      const page = found.slice(0, limit);
      const last = page.at(-1);
      return {
        threads: page,
        nextCursor:
          found.length > limit && last !== undefined ? encodeOlderSettledCursor(last) : null,
      };
    }).pipe(
      Effect.mapError((error) =>
        error instanceof Command.Failure
          ? error
          : new Command.Failure({ reason: "Failed to list older settled threads." }),
      ),
    ),
);
