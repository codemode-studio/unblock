import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AccessLevel,
  type Caller,
  fenced,
  type LinkOrigin,
  linkConnection,
  localPerson,
} from "@unblock/contracts/caller";
import { invokeFailures } from "@unblock/contracts/wire";
import {
  CommandId,
  type EnvironmentId,
  GitRefName,
  isMovedThreadId,
  OrchestrationV2ThreadHandoff,
  OrchestratorMcpThreadImportInput,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
  type WorktreeSubmodules,
} from "@unblock/orchestration-contracts";
import * as ServerConfig from "@unblock/orchestration/config";
import * as ThreadArrivals from "@unblock/orchestration/host/thread-arrivals";
import * as ThreadMoves from "@unblock/orchestration/host/thread-moves";
import * as ThreadWorkspaces from "@unblock/orchestration/host/thread-workspaces";
import * as ProjectionStore from "@unblock/orchestration/orchestration/ProjectionStore";
import { providerRuntimeMode } from "@unblock/orchestration/orchestration/RuntimePolicy";
import * as ProjectStore from "@unblock/orchestration/orchestration/ProjectStore";
import * as ThreadManagementService from "@unblock/orchestration/orchestration/ThreadManagementService";
import * as HandoffGit from "@unblock/orchestration/peer/handoff/HandoffGit";
import * as ProcessRunner from "@unblock/orchestration/processRunner";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import { Command, Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { atLeast, type Drive, realFolder, refuse } from "./commands.ts";
import * as Provider from "./provider.ts";

const hex = (length: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[0-9a-f]{${length}}$`)));

export const HandoffId = hex(32);
export const UploadId = hex(32);
export const Sha256 = hex(64);
const CommitSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const UploadKind = Schema.Literals(["bundle", "history", "attachments"]);
export const CHUNK_BYTES = ThreadArrivals.CHUNK_BYTES;
const MAX_CHUNKS = Math.ceil((50 * 1024 * 1024) / CHUNK_BYTES);
const CHUNK_CHARACTERS = Math.ceil(CHUNK_BYTES / 3) * 4;
const LINK_FOLDER_CHILDREN_MAX = 256;

export const Target = Schema.Struct({
  projectId: ProjectId,
  folder: Schema.String,
  title: Schema.String,
});

export const TargetsInput = Schema.Struct({
  repository: Schema.String.check(Schema.isMaxLength(512)).annotate({
    description: "The repository's canonical key on the machine moving the thread.",
  }),
  folderInRepository: Schema.String.check(Schema.isMaxLength(1024)).annotate({
    description: "The thread's folder inside its repository there, empty at the root.",
  }),
  agent: ProviderInstanceId,
  model: Schema.String,
});

export const TargetsOutput = Schema.Struct({
  targets: Schema.Array(Target),
  /** How many threads have a run in progress there, and its CPUs. A kernel from before it didn't say. */
  load: Schema.optional(Schema.Struct({ runs: Schema.Int, cpus: Schema.Int })),
  agent: Schema.Struct({
    available: Schema.Boolean,
    reason: Schema.optional(Schema.String),
    modelListed: Schema.Boolean,
    /** A kernel from before it didn't say. */
    unattended: Schema.optional(Provider.Unattended),
  }),
});

export const UploadBegin = Schema.Struct({
  handoffId: HandoffId,
  kind: UploadKind,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 * 1024 * 1024 })),
  sha256: Sha256,
});

export const UploadState = Schema.Struct({
  uploadId: UploadId,
  missing: Schema.Array(Schema.Int),
  finished: Schema.Boolean,
});

export const UploadChunk = Schema.Struct({
  uploadId: UploadId,
  index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_CHUNKS - 1 })),
  data: Schema.String.check(Schema.isMaxLength(CHUNK_CHARACTERS)),
});

const Sent = OrchestratorMcpThreadImportInput.fields;

export const ImportInput = Schema.Struct({
  group: Sent.group,
  source: Schema.Struct({
    environmentId: Sent.source.fields.environmentId,
    threadId: ThreadId,
    handoffId: HandoffId,
  }),
  projectId: ProjectId,
  title: Sent.title,
  modelSelection: Sent.modelSelection,
  runtimeMode: Sent.runtimeMode,
  interactionMode: Sent.interactionMode,
  continuationPrompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100_000))),
  repository: TargetsInput.fields.repository,
  folderInRepository: TargetsInput.fields.folderInRepository,
  bundle: Schema.Struct({
    uploadId: UploadId,
    branch: Schema.NullOr(GitRefName),
    tip: CommitSha,
    snapshot: CommitSha,
  }),
  history: Schema.Struct({ uploadId: UploadId }),
  attachments: Schema.optional(Schema.Struct({ uploadId: UploadId })),
  resumesLastMessage: Schema.optional(Schema.Boolean),
});

export const ImportOutput = Schema.Struct({
  threadId: ThreadId,
  created: Schema.Boolean,
  runId: Schema.NullOr(RunId),
  modelReplaced: Schema.optional(Schema.String),
  runError: Schema.optional(Schema.String),
});

const linkOnly = {
  access: "write",
  expose: ["link"],
  acceptsLinks: true,
} as const;

const ImportTargets = Command.make("threads.importTargets", {
  title: "Find where a moved thread can land",
  description:
    "The checkouts of a repository here, by its key, that a thread moved from the calling machine can work in, and whether its agent and model are here.",
  ...linkOnly,
  input: TargetsInput,
  output: TargetsOutput,
});

const UploadBeginCommand = Command.make("threads.uploadBegin", {
  title: "Begin an upload",
  description: `Begins, or resumes, the upload of a move's bundle, conversation or attachments in chunks of ${CHUNK_BYTES} bytes, and says which chunks are missing.`,
  ...linkOnly,
  input: UploadBegin,
  output: UploadState,
});

const UploadChunkCommand = Command.make("threads.uploadChunk", {
  title: "Send a chunk",
  description: "Writes one numbered chunk of an upload, base64; a chunk sent again is kept once.",
  ...linkOnly,
  input: UploadChunk,
  output: Schema.Struct({ missing: Schema.Int }),
});

const UploadFinish = Command.make("threads.uploadFinish", {
  title: "Finish an upload",
  description:
    "Checks an upload whose chunks have all arrived against the sha256 it was begun with.",
  ...linkOnly,
  input: Schema.Struct({ uploadId: UploadId }),
  output: UploadState,
});

const UploadCancel = Command.make("threads.uploadCancel", {
  title: "Cancel a move's uploads",
  description: "Removes the uploads this link began for a move.",
  ...linkOnly,
  input: Schema.Struct({ handoffId: HandoffId }),
  output: Schema.Struct({ removed: Schema.Int }),
});

const Import = Command.make("threads.import", {
  title: "Receive a moved thread",
  description:
    "Makes the thread a move from the calling machine brings, with its conversation and work in a new worktree, and starts its continuation; a repeated import answers with the same thread.",
  ...linkOnly,
  input: ImportInput,
  output: ImportOutput,
});

const ImportCancelOutput = Schema.Union([
  Schema.Struct({ arrived: ThreadId }),
  Schema.Struct({ cancelled: Schema.Literal(true) }),
]);

const ImportCancel = Command.make("threads.importCancel", {
  title: "Settle a move's import",
  description: "Names the thread a move brought here, or makes sure that move is never imported.",
  ...linkOnly,
  input: Schema.Struct({ threadId: ThreadId, handoffId: HandoffId }),
  output: ImportCancelOutput,
});

const Adopt = Command.make("threads.adopt", {
  title: "Adopt a moved thread",
  description:
    "Makes a thread that arrived over a limited link a normal thread of this machine: its agent is no longer held to that link's threads, and it may be moved on.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({ adopted: Schema.Boolean }),
});

export const HandoffOption = Schema.Struct({
  machine: Schema.String.annotate({ description: "The link's name here." }),
  label: Schema.String,
  level: AccessLevel,
  usable: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  targets: Schema.Array(Target),
  missing: Schema.optional(
    Schema.Struct({
      repository: Schema.String,
      url: Schema.String.annotate({
        description: "Where that machine can clone it from with threads.clone.",
      }),
    }).annotate({ description: "The repository that machine has no checkout of." }),
  ),
  sends: Schema.String,
  stays: Schema.String,
});

const HandoffOptions = Command.make("threads.handoffOptions", {
  title: "Where a thread can move",
  description:
    "The machines this one links to and whether each can take the thread, with what moving sends and what stays. Without machine it asks no other machine; with machine it asks that one which checkouts of the thread's repository it has, which tells it the repository, agent and model.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ threadId: ThreadId, machine: Schema.optional(Schema.String) }),
  output: Schema.Struct({ options: Schema.Array(HandoffOption) }),
});

const HANDOFF_WAIT_DEFAULT = 30;

const Handoff = Command.make("threads.handoff", {
  title: "Move a thread to a linked machine",
  description: `Moves a thread with its conversation and its work, committed or not, to a machine linked as machine, into its checkout of the same repository, and continues it there; the thread here then only reads and points there. Returns once it has departed or failed, or after timeoutSeconds (default ${HANDOFF_WAIT_DEFAULT}, max 300) with done false while it goes on. Read sends first with threads.handoffOptions. Refused while the thread runs a turn, and to the thread's own agent.`,
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    threadId: ThreadId,
    machine: Schema.String,
    project: Schema.optional(ProjectId),
    timeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 })),
    ),
  }),
  output: Schema.Struct({
    handoff: OrchestrationV2ThreadHandoff,
    done: Schema.Boolean,
    next: Schema.String,
    sends: Schema.String,
  }),
});

const HandoffCancel = Command.make("threads.handoffCancel", {
  title: "Cancel a thread's move",
  description:
    "Stops a thread's move and keeps it here, dismisses a failed one, or learns that it arrived. A move whose import was sent is settled by asking that machine; when it can't answer, force keeps the thread here anyway, at the risk of a second copy there.",
  access: "write",
  expose: ["cli", "agent"],
  input: Schema.Struct({ threadId: ThreadId, force: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({
    outcome: Schema.Literals(["released", "departed", "dismissed"]),
    threadId: Schema.optional(ThreadId),
  }),
});

const kernelCaller: Caller = { level: "full-access", who: "kernel" };

const SAME_VERSION =
  "Linked machines must run the same version of Unblock for now: update both, then try again.";

const callError = (
  error: {
    readonly _tag: string;
    readonly message: string;
    readonly reason?: unknown;
    readonly detail?: unknown;
    readonly machine?: unknown;
  },
  command = "",
): ThreadMoves.CallError => {
  switch (error._tag) {
    case "CallNotSent":
      return new ThreadMoves.NotSent({
        reason: error.message,
        transient: error.reason === "unreachable" || error.reason === "busy",
        busy: error.reason === "busy",
      });
    case "CallRefused":
      return new ThreadMoves.Refused({
        reason:
          typeof error.detail === "string" &&
          (error.detail.startsWith("Input for ") ||
            error.detail === invokeFailures.CommandNotFound({ id: command }))
            ? `${String(error.machine)} could not read the ${command} this machine sent, so it runs another version of Unblock. ${SAME_VERSION}`
            : error.message,
      });
    case "CallFailed":
      return new ThreadMoves.Refused({
        reason: typeof error.detail === "string" ? error.detail : error.message,
      });
    case "CallOutcomeUnknown":
      return new ThreadMoves.Unknown({
        reason: command.startsWith("threads.upload")
          ? `${String(error.machine)}'s answer to ${command} was lost. Parts of an upload are safe to send again, so the move resumes it.`
          : error.message,
      });
    case "AnswerTooLarge":
      return new ThreadMoves.Unknown({ reason: error.message });
    default:
      return new ThreadMoves.NotSent({ reason: error.message, transient: false });
  }
};

/** Calls another machine through its link, as this machine's kernel at full access. */
export const callOver =
  (links: Machine.Links["Service"]) =>
  <A>(machine: string, command: string, input: unknown, output: Schema.Decoder<A>) =>
    links.call(machine, { command, input, caller: kernelCaller }).pipe(
      Effect.mapError((error) => callError(error, command)),
      Effect.flatMap((raw) =>
        Schema.decodeUnknownEffect(output)(raw).pipe(
          Effect.mapError(
            () =>
              new ThreadMoves.Unknown({
                reason: `${machine}'s answer to ${command} is not one this machine reads. ${SAME_VERSION}`,
              }),
          ),
        ),
      ),
    );

const destinationOver = (links: Machine.Links["Service"]): ThreadMoves.Destination => {
  const call = callOver(links);
  return {
    links: links.list.pipe(
      Effect.map((all) =>
        all.map((link) => ({
          name: link.name,
          machine: link.machine,
          label: link.label,
          level: link.level,
          ...(link.status === "expired" || link.ended !== undefined
            ? { problem: link.problem ?? `The link to ${link.name} ended.` }
            : {}),
        })),
      ),
      Effect.mapError((error) => callError(error)),
    ),
    targets: (machine, input) => call(machine, "threads.importTargets", input, TargetsOutput),
    uploadBegin: (machine, input) => call(machine, "threads.uploadBegin", input, UploadState),
    uploadChunk: (machine, input) =>
      call(machine, "threads.uploadChunk", input, Schema.Struct({ missing: Schema.Int })),
    uploadFinish: (machine, input) => call(machine, "threads.uploadFinish", input, UploadState),
    uploadCancel: (machine, input) => call(machine, "threads.uploadCancel", input, Schema.Unknown),
    importThread: (machine, input) => call(machine, "threads.import", input, ImportOutput),
    importCancel: (machine, input) =>
      call(machine, "threads.importCancel", input, ImportCancelOutput),
  };
};

/** Moves of this machine's threads to the machines it links to. */
export const moves = Effect.fnUntraced(function* (options: {
  readonly folder: string;
  readonly environmentId: EnvironmentId;
}) {
  const links = yield* Machine.Links;
  return yield* ThreadMoves.make({
    threads: ThreadMoves.threadsFrom({
      threads: yield* ThreadManagementService.ThreadManagementService,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      workspaces: yield* ThreadWorkspaces.ThreadWorkspaces,
      git: yield* HandoffGit.HandoffGit,
      identities: yield* RepositoryIdentityResolver.RepositoryIdentityResolver,
      runner: yield* ProcessRunner.make(),
      attachmentsDir: (yield* ServerConfig.ServerConfig).attachmentsDir,
    }),
    destination: destinationOver(links),
    outbox: ThreadMoves.diskOutbox(NodePath.join(options.folder, "handoff", "outgoing")),
    environmentId: options.environmentId,
  });
});

/** A thread's own agent, or one of its subagents, never moves it. */
const notFromItsAgents = (caller: Caller, threadId: ThreadId, family: ReadonlyArray<ThreadId>) =>
  caller.thread !== undefined && family.some((member) => member === caller.thread)
    ? refuse(
        `A thread's agent can't move its own thread. Ask the user to move it: \`un run threads.handoff --input '{"threadId":"${threadId}","machine":"<machine>"}'\`.`,
      )
    : caller.origin !== undefined ||
        (caller.device !== undefined && (caller.who !== "person" || caller.level !== "full-access"))
      ? refuse(
          "Moving a thread is done on the machine that holds it or from a person's paired device at full access, not through a link.",
        )
      : Effect.void;

const nextAfterMove = (handoff: ThreadMoves.Handoff) => {
  switch (handoff.state) {
    case "departed":
      return `This thread continues on ${handoff.label} as ${handoff.threadId}: wait there with machines.call threads.wait.`;
    case "departing":
      return handoff.confirmingImport === true
        ? `The move waits for ${handoff.label} to confirm it. Call threads.wait on this thread to learn when it departs, or threads.handoffCancel to settle it.`
        : `The move goes on. Call threads.wait on this thread to learn when it departs.`;
    case "failed":
      return `The move to ${handoff.label} failed: ${handoff.lastError} The thread stays here.`;
    case "pending":
      return "The move waits for the thread's turn to end.";
  }
};

interface Agents {
  readonly list: Effect.Effect<ReadonlyArray<Provider.Descriptor>>;
  readonly reasonFor: (id: string) => string | undefined;
}

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const lower = (a: RuntimeMode, b: RuntimeMode) =>
  RUNTIME_MODES.indexOf(a) <= RUNTIME_MODES.indexOf(b) ? a : b;

const explain = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });

const fromLink = (caller: Caller) =>
  linkConnection(caller) && caller.level !== "read-only"
    ? Effect.succeed({ origin: caller.origin, level: caller.level })
    : refuse("Only a linked machine moving a thread here does this.");

const childFolders = (folder: string) =>
  Effect.promise(async () => {
    const found: Array<string> = [];
    try {
      for await (const entry of await NodeFS.promises.opendir(folder)) {
        if (entry.isDirectory()) found.push(NodePath.join(folder, entry.name));
        if (found.length >= LINK_FOLDER_CHILDREN_MAX) break;
      }
    } catch {
      return found;
    }
    return found;
  });

export const register = Effect.fnUntraced(function* (options: {
  readonly drive: Drive;
  readonly agents: Agents;
  readonly linkFolders: Effect.Effect<ReadonlyArray<string>>;
  readonly submodules: Effect.Effect<WorktreeSubmodules>;
  readonly folder: string;
}) {
  const { drive, agents, linkFolders } = options;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const arrivals = yield* ThreadArrivals.make({ folder: NodePath.join(options.folder, "handoff") });

  /** Every folder a moved thread might land in: the listed folders, their subfolders, and projects. */
  const candidates = Effect.gen(function* () {
    const listed = (yield* linkFolders).filter((entry) => NodePath.isAbsolute(entry));
    const children = yield* Effect.forEach(listed, childFolders);
    const known = (yield* projects.list().pipe(Effect.orElseSucceed(() => []))).map(
      (project) => project.workspaceRoot,
    );
    return [...new Set([...listed, ...children.flat(), ...known])];
  });

  const allowFor = (caller: Caller) => (folder: string) =>
    (fenced(caller) ? drive.linkRepository(folder) : realFolder(folder)).pipe(
      Effect.map((real): string | null => real),
      Effect.orElseSucceed(() => null),
    );

  const targetsFor = (
    caller: Caller,
    input: { readonly repository: string; readonly folderInRepository: string },
  ) =>
    Effect.flatMap(candidates, (folders) =>
      arrivals.targets({ ...input, folders, allow: allowFor(caller) }),
    );

  yield* Command.handle(ImportTargets, (input, caller) =>
    Effect.gen(function* () {
      yield* fromLink(caller);
      const found = yield* targetsFor(caller, input);
      const agent = (yield* agents.list).find(
        (descriptor) => descriptor.id === input.agent && descriptor.available,
      );
      const runs = yield* drive.runningCount.pipe(Effect.orElseSucceed(() => 0));
      return {
        load: { runs, cpus: NodeOS.availableParallelism() },
        targets: found.map(({ folder, projectId }) => ({
          projectId,
          folder,
          title: NodePath.basename(folder) || folder,
        })),
        agent:
          agent === undefined
            ? {
                available: false,
                reason:
                  agents.reasonFor(input.agent) ??
                  `No agent named ${input.agent} is available on this machine.`,
                modelListed: false,
              }
            : {
                available: true,
                ...(agent.unattended === undefined ? {} : { unattended: agent.unattended }),
                modelListed:
                  agent.models === undefined ||
                  agent.models.some((model) => model.slug === input.model),
              },
      };
    }),
  );

  yield* Command.handle(UploadBeginCommand, (input, caller) =>
    Effect.gen(function* () {
      const { origin } = yield* fromLink(caller);
      return yield* arrivals.uploads
        .begin({ link: origin.link, ...input })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(UploadChunkCommand, (input, caller) =>
    Effect.gen(function* () {
      const { origin } = yield* fromLink(caller);
      return yield* arrivals.uploads
        .chunk({ link: origin.link, ...input })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(UploadFinish, (input, caller) =>
    Effect.gen(function* () {
      const { origin } = yield* fromLink(caller);
      return yield* arrivals.uploads
        .finish({ link: origin.link, ...input })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(UploadCancel, (input, caller) =>
    Effect.gen(function* () {
      const { origin } = yield* fromLink(caller);
      return yield* arrivals.uploads.cancel({ link: origin.link, ...input });
    }),
  );

  /** What a new import needs here: the caps, a target folder, the agent and its model. */
  const admit = (
    input: typeof ImportInput.Type,
    caller: Caller,
    origin: LinkOrigin,
    level: RuntimeMode,
    replaced: { model?: string },
  ) =>
    Effect.gen(function* () {
      yield* drive.underLinkCaps(caller, { starting: true });
      const found = yield* targetsFor(caller, input);
      const target = found.find((each) => each.projectId === input.projectId);
      if (target === undefined) {
        return yield* refuse(
          `${input.projectId} is not a checkout of ${input.repository} that work from this link can land in here.`,
        );
      }
      const listed = yield* agents.list;
      const agent = listed.find(
        (descriptor) => descriptor.id === input.modelSelection.instanceId && descriptor.available,
      );
      if (agent === undefined) {
        return yield* refuse(
          agents.reasonFor(input.modelSelection.instanceId) ??
            `No agent named ${input.modelSelection.instanceId} is available on this machine, so the thread stays where it is.`,
        );
      }
      const fallback = agent.models?.[0];
      const keeps =
        agent.models === undefined ||
        agent.models.some((model) => model.slug === input.modelSelection.model);
      if (!keeps && fallback === undefined) {
        return yield* refuse(`${agent.name} offers no model here.`);
      }
      if (!keeps && fallback !== undefined) replaced.model = input.modelSelection.model;
      return {
        folder: target.folder,
        modelSelection:
          keeps || fallback === undefined
            ? input.modelSelection
            : { instanceId: input.modelSelection.instanceId, model: fallback.slug },
        runtimeMode: providerRuntimeMode(
          lower(input.runtimeMode ?? level, level),
          agent.supportedRuntimeModes,
        ),
        protectedPaths: [...new Set(listed.flatMap((descriptor) => descriptor.configPaths ?? []))],
        submodules: yield* options.submodules,
      } satisfies ThreadArrivals.Admitted;
    }).pipe(
      Effect.mapError((error) => new ThreadArrivals.ArrivalRefused({ reason: error.message })),
    );

  yield* Command.handle(Import, (input, caller) =>
    Effect.gen(function* () {
      const { origin, level } = yield* fromLink(caller);
      const replaced: { model?: string } = {};
      const arrived = yield* arrivals
        .importThread({
          link: origin.link,
          label: origin.label,
          level,
          fenced: fenced(caller),
          request: input,
          admit: admit(input, caller, origin, level, replaced),
        })
        .pipe(Effect.mapError(explain));
      return {
        threadId: arrived.threadId,
        created: arrived.created,
        runId: arrived.runId,
        ...(replaced.model === undefined ? {} : { modelReplaced: replaced.model }),
        ...(arrived.runError === undefined ? {} : { runError: arrived.runError }),
      };
    }),
  );

  yield* Command.handle(ImportCancel, (input, caller) =>
    Effect.gen(function* () {
      const { origin } = yield* fromLink(caller);
      return yield* arrivals
        .cancelImport({ link: origin.link, ...input })
        .pipe(Effect.mapError(explain));
    }),
  );

  yield* Command.handle(Adopt, ({ threadId }, caller) =>
    Effect.gen(function* () {
      if (!localPerson(caller)) {
        return yield* refuse(
          "Only the person using Unblock on this machine adopts a thread that arrived from another.",
        );
      }
      const notArrived = `Thread ${threadId} didn't arrive from another machine, so there is nothing to adopt.`;
      if (!isMovedThreadId(threadId)) return yield* refuse(notArrived);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(drive.failure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* refuse(`There is no thread ${threadId}.`);
      }
      if (shell.linkOrigin === undefined) return yield* refuse(notArrived);
      if (shell.linkOrigin.adopted === true) return { adopted: false };
      yield* drive.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
        threadId,
      });
      return { adopted: true };
    }),
  );

  const { moves: moving } = drive;

  yield* Command.handle(HandoffOptions, ({ threadId, machine }, caller) =>
    Effect.gen(function* () {
      const { device: _, ...asHere } = caller;
      // A person's paired device at full access moves threads as they do here.
      const refusal = yield* Machine.refusalOf(
        (caller.who ?? "person") === "person" ? asHere : caller,
      );
      if (refusal === undefined) {
        return {
          options: yield* moving.handoffOptions({
            threadId,
            ...(machine === undefined ? {} : { machine }),
          }),
        };
      }
      const all = yield* moving.handoffOptions({ threadId });
      return {
        options: all
          .filter((option) => machine === undefined || option.machine === machine)
          .map((option) => ({ ...option, usable: false, reason: refusal.message })),
      };
    }).pipe(Effect.mapError(explain)),
  );

  yield* Command.handle(Handoff, ({ threadId, machine, project, timeoutSeconds }, caller) =>
    Effect.gen(function* () {
      yield* notFromItsAgents(caller, threadId, yield* moving.family(threadId));
      const thread = yield* drive.mayDrive(caller, threadId, "moving it");
      if (thread.lineage.sideChat === true) {
        return yield* refuse(
          "A side chat works in its thread's folder, so it can't move without it. Move the thread, or fork the side chat and move the fork.",
        );
      }
      const busy = (yield* drive.sideChatsOf(threadId)).find(
        (chat) =>
          chat.activeRunId !== null ||
          chat.handoffBlocked === true ||
          (chat.pendingBackgroundTasks ?? []).length > 0,
      );
      if (busy !== undefined) {
        return yield* refuse(
          `Its side chat "${busy.title}" is still working in the thread's folder. Stop it or wait for it, then move the thread.`,
        );
      }
      const { handoffId, sends } = yield* moving
        .start({ threadId, machine, project })
        .pipe(Effect.mapError(explain));
      const handoff = yield* moving
        .settled(threadId, handoffId, timeoutSeconds ?? HANDOFF_WAIT_DEFAULT)
        .pipe(Effect.mapError(explain));
      if (handoff === null || handoff.handoffId !== handoffId) {
        return yield* refuse("The move was cancelled.");
      }
      if (handoff.state === "failed") return yield* refuse(handoff.lastError);
      return { handoff, done: handoff.state !== "departing", next: nextAfterMove(handoff), sends };
    }),
  );

  yield* Command.handle(HandoffCancel, ({ threadId, force }, caller) =>
    Effect.gen(function* () {
      yield* notFromItsAgents(caller, threadId, yield* moving.family(threadId));
      const thread = yield* drive.mayDrive(caller, threadId, "cancelling its move");
      if (thread.handoff?.state === "departing") {
        yield* atLeast(caller, "full-access", "Cancelling a move in flight");
      }
      return yield* moving.cancel({ threadId, force }).pipe(Effect.mapError(explain));
    }),
  );
});
