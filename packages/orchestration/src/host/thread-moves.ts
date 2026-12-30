// Follows the order of T3 Code's apps/server/src/peer/handoff/ThreadHandoff.ts at
// commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169 (https://github.com/pingdotgg/t3code): its step
// order and state names, its command ids, the continuation and LFS lines, its conversation rule,
// confirming an import before sending it, and each thread settling on its own fiber. The upload,
// the destination and the cancel are Unblock's.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream/promises";

import {
  type ChatAttachment,
  CommandId,
  EnvironmentId,
  linkOriginIsFenced,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2TurnItem,
  OrchestratorMcpImportedMessage,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
  type RepositoryIdentity,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@unblock/orchestration-contracts";
import { isSshRemoteUrl } from "@unblock/orchestration-shared/sourceControl";
import { parseGitRemoteHost } from "@unblock/source-control-core/shared/definition";
import * as KeyedLock from "@unblock/orchestration-shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as ProjectionStore from "../orchestration/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration/ThreadManagementService.ts";
import type * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import type * as ProcessRunner from "../processRunner.ts";
import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { answerMessageId, answerTo } from "./answered-questions.ts";
import { attachmentRecord, MOVE_ATTACHMENTS_MAX } from "./attachment-record.ts";
import type * as ThreadWorkspaces from "./thread-workspaces.ts";

export const CHUNK_BYTES = 160 * 1024;
export const CHUNKS_IN_FLIGHT_PER_LINK = 4;
export const HISTORY_MESSAGES_MAX = 2_000;
export const HISTORY_BYTES_MAX = 4 * 1024 * 1024;
/** The most a move carries of work and attachments together, as the receiving side takes. */
export const MOVE_BYTES_MAX = 50 * 1024 * 1024;
const MESSAGE_CHARACTERS_MAX = 200_000;
const RETRY_DELAYS = ["1 second", "4 seconds", "16 seconds"] as const;
const RECOVERY_TICK = "30 seconds";
const BUSY_WAIT = "2 seconds";
const PATIENCE_MS = 5 * 60 * 1000;

export const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

const LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];
const levelRank = (level: string) => LEVELS.indexOf(level);
const lowerMode = (mode: RuntimeMode, level: Link["level"]): RuntimeMode =>
  level !== "read-only" && levelRank(level) < levelRank(mode) ? level : mode;

export type Handoff = OrchestrationV2ThreadHandoff;
type HandoffState = Handoff["state"];
type Departing = Extract<Handoff, { readonly state: "departing" }>;

/** What a move refuses or fails with, said for the person moving the thread. */
export class MoveRefused extends Schema.TaggedError<MoveRefused>()("MoveRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** Nothing reached the other machine's commands, so nothing ran there. */
export class NotSent extends Schema.TaggedError<NotSent>()("NotSent", {
  reason: Schema.String,
  transient: Schema.Boolean,
  busy: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    return this.reason;
  }
}

/** The other machine ran the call, or refused it, and said so. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** The call was sent and its answer lost: it may have run there. */
export class Unknown extends Schema.TaggedError<Unknown>()("Unknown", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export type CallError = NotSent | Refused | Unknown;

const refuse = (reason: string) => Effect.fail(new MoveRefused({ reason }));

/** A machine this one links to, as the picker shows it. */
export interface Link {
  readonly name: string;
  /** Its kernel's key, which the move records as the destination. */
  readonly machine: string;
  readonly label: string;
  readonly level: "read-only" | RuntimeMode;
  /** Why it can't be used now, such as an expired link. */
  readonly problem?: string;
}

export interface Target {
  readonly projectId: ProjectId;
  readonly folder: string;
  readonly title: string;
}

export interface TargetsAnswer {
  readonly targets: ReadonlyArray<Target>;
  readonly agent: {
    readonly available: boolean;
    readonly reason?: string | undefined;
    readonly modelListed: boolean;
  };
}

export type UploadKind = "bundle" | "history" | "attachments";

export interface UploadAnswer {
  readonly uploadId: string;
  readonly missing: ReadonlyArray<number>;
  readonly finished: boolean;
}

export type ImportRequest = Pick<
  OrchestratorMcpThreadImportInput,
  "projectId" | "title" | "modelSelection" | "runtimeMode" | "interactionMode" | "group"
> & {
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly handoffId: string;
  };
  readonly continuationPrompt: string;
  readonly repository: string;
  readonly folderInRepository: string;
  readonly bundle: {
    readonly uploadId: string;
    readonly branch: string | null;
    readonly tip: string;
    readonly snapshot: string;
  };
  readonly history: { readonly uploadId: string };
  /** The bytes of the history's attachments, one after another in its order. */
  readonly attachments?: { readonly uploadId: string };
  /** The run the last user message started was unfinished, so the continuation carries its attachments. */
  readonly resumesLastMessage?: boolean;
};

export interface ImportAnswer {
  readonly threadId: ThreadId;
  readonly created: boolean;
  readonly runId: RunId | null;
  readonly modelReplaced?: string | undefined;
  readonly runError?: string | undefined;
}

export type CancelAnswer = { readonly arrived: ThreadId } | { readonly cancelled: true };

/** The other machine, one call per method, each the `threads.*` command of the same name there. */
export interface Destination {
  readonly links: Effect.Effect<ReadonlyArray<Link>, CallError>;
  readonly targets: (
    machine: string,
    input: {
      readonly repository: string;
      readonly folderInRepository: string;
      readonly agent: string;
      readonly model: string;
    },
  ) => Effect.Effect<TargetsAnswer, CallError>;
  readonly uploadBegin: (
    machine: string,
    input: {
      readonly handoffId: string;
      readonly kind: UploadKind;
      readonly size: number;
      readonly sha256: string;
    },
  ) => Effect.Effect<UploadAnswer, CallError>;
  readonly uploadChunk: (
    machine: string,
    input: { readonly uploadId: string; readonly index: number; readonly data: string },
  ) => Effect.Effect<{ readonly missing: number }, CallError>;
  readonly uploadFinish: (
    machine: string,
    input: { readonly uploadId: string },
  ) => Effect.Effect<UploadAnswer, CallError>;
  readonly uploadCancel: (
    machine: string,
    input: { readonly handoffId: string },
  ) => Effect.Effect<unknown, CallError>;
  readonly importThread: (
    machine: string,
    input: ImportRequest,
  ) => Effect.Effect<ImportAnswer, CallError>;
  readonly importCancel: (
    machine: string,
    input: { readonly threadId: ThreadId; readonly handoffId: string },
  ) => Effect.Effect<CancelAnswer, CallError>;
}

/** The thread as a move reads it. */
export interface Subject {
  readonly handoff: Handoff | null;
  /** It arrived over a limited link and was not adopted. */
  readonly fenced: boolean;
  /** Why it can't move now: a run, a queued message, a request or subagents at work. */
  readonly busy: string | null;
  readonly title: ImportRequest["title"];
  readonly modelSelection: ImportRequest["modelSelection"];
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ImportRequest["interactionMode"];
  readonly group: ImportRequest["group"] | null;
}

/** Where the thread works: a Git checkout with a commit. */
export interface Place {
  readonly cwd: string;
  /** The repository's key there, or null without a remote. */
  readonly repository: string | null;
  /** The remote another machine clones it from, without credentials or an SSH host alias; null without a remote. */
  readonly url: string | null;
  readonly folderInRepository: string;
  readonly name: string;
}

/** What a move would send of the work, counted. */
export interface Disclosure {
  readonly commits: number;
  /** The remote the commits are counted against, as the bundle leaves out what it has; null for every remote. */
  readonly base: string | null;
  readonly remotes: number;
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly ignoredTracked: number;
}

export interface AttachedFile {
  readonly path: string;
  readonly size: number;
}

export interface Conversation {
  /** The messages, each with the attachments whose files are here. */
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
  readonly cut: boolean;
  /** The files of the messages' attachments, in their order. */
  readonly files: ReadonlyArray<AttachedFile>;
  /** The run the last user message started was unfinished, so the continuation resumes it. */
  readonly resumesLastMessage: boolean;
}

/** What a move carries of a conversation's attachments, and the names of those it leaves here. */
export interface Carried {
  readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
  readonly files: ReadonlyArray<AttachedFile>;
  readonly left: ReadonlyArray<string>;
}

/** The threads and their Git work, as a move reads and changes them. */
export interface Threads {
  readonly subject: (threadId: ThreadId) => Effect.Effect<Subject, MoveRefused>;
  readonly handoff: (threadId: ThreadId) => Effect.Effect<Handoff | null, MoveRefused>;
  /** Moves the thread's handoff from `expected` to `next`, refused when it is not `expected`. */
  readonly update: (input: {
    readonly threadId: ThreadId;
    readonly handoffId: string;
    readonly expected: HandoffState | null;
    readonly next: Handoff | null;
    readonly step: string;
  }) => Effect.Effect<void, MoveRefused>;
  readonly departing: Effect.Effect<ReadonlyArray<ThreadId>>;
  /** The thread and every thread under it, which deleting or settling it takes along. */
  readonly family: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly place: (threadId: ThreadId) => Effect.Effect<Place | null>;
  readonly disclose: (place: Place) => Effect.Effect<Disclosure>;
  readonly conversation: (threadId: ThreadId) => Effect.Effect<Conversation, MoveRefused>;
  /** Packs the work at `cwd` into a bundle in `folder`, and says which file it is. */
  readonly pack: (input: {
    readonly handoffId: string;
    readonly cwd: string;
    readonly folder: string;
  }) => Effect.Effect<
    {
      readonly file: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
      readonly lfs: boolean;
    },
    MoveRefused
  >;
}

/** A move's record on this machine, kept with its packed files until the move ends. */
export const Outgoing = Schema.Struct({
  version: Schema.Literal(1),
  threadId: ThreadId,
  handoffId: Schema.String,
  machine: Schema.String,
  repository: Schema.String,
  folderInRepository: Schema.String,
  bundle: Schema.Struct({
    file: Schema.String,
    size: Schema.Int,
    sha256: Schema.String,
    branch: Schema.NullOr(Schema.String),
    tip: Schema.String,
    snapshot: Schema.String,
    lfs: Schema.Boolean,
  }),
  history: Schema.Struct({ size: Schema.Int, sha256: Schema.String, messages: Schema.Int }),
  resumesLastMessage: Schema.optional(Schema.Boolean),
  attachments: Schema.optional(
    Schema.Struct({ size: Schema.Int, sha256: Schema.String, count: Schema.Int }),
  ),
  sent: Schema.optional(
    Schema.Struct({
      bundle: Schema.String,
      history: Schema.String,
      attachments: Schema.optional(Schema.String),
    }),
  ),
});
export type Outgoing = typeof Outgoing.Type;

export const HISTORY_FILE = "history.json";
export const ATTACHMENTS_FILE = "attachments.bin";

const encodeHistory = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(OrchestratorMcpImportedMessage)),
);

/** The files of moves in flight, by handoff id. */
export interface Outbox {
  /** An empty folder for the move, made anew. */
  readonly fresh: (handoffId: string) => Effect.Effect<string, MoveRefused>;
  readonly write: (
    handoffId: string,
    file: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, MoveRefused>;
  /** Writes the files at `paths`, one after another, as `file`. */
  readonly gather: (
    handoffId: string,
    file: string,
    paths: ReadonlyArray<string>,
  ) => Effect.Effect<void, MoveRefused>;
  readonly digest: (
    handoffId: string,
    file: string,
  ) => Effect.Effect<{ readonly size: number; readonly sha256: string }, MoveRefused>;
  readonly slice: (
    handoffId: string,
    file: string,
    start: number,
    end: number,
  ) => Effect.Effect<Uint8Array, MoveRefused>;
  /** The move's record, or null when it was never written or can't be read. */
  readonly state: (handoffId: string) => Effect.Effect<Outgoing | null>;
  readonly save: (outgoing: Outgoing) => Effect.Effect<void, MoveRefused>;
  readonly remove: (handoffId: string) => Effect.Effect<void>;
  /** The handoff ids that have files kept. */
  readonly kept: Effect.Effect<ReadonlyArray<string>>;
}

const noSpace = (error: unknown) =>
  new MoveRefused({
    reason:
      error instanceof Error && "code" in error && error.code === "ENOSPC"
        ? "No space here to pack the move."
        : "This machine could not keep the move's files.",
  });

const io = <A>(run: () => A) => Effect.try({ try: run, catch: noSpace });

const reading = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: () =>
      new MoveRefused({
        reason: "This machine could not read the move's packed files here, so the move stopped.",
      }),
  });

const decodeOutgoing = Schema.decodeUnknownOption(Schema.fromJsonString(Outgoing));

/** Each move's files in `<folder>/<handoffId>/`, its record in `state.json` written last. */
export const diskOutbox = (folder: string): Outbox => {
  const of = (handoffId: string) => NodePath.join(folder, handoffId);
  return {
    fresh: (handoffId) =>
      io(() => {
        NodeFS.rmSync(of(handoffId), { recursive: true, force: true });
        NodeFS.mkdirSync(of(handoffId), { recursive: true, mode: 0o700 });
        return of(handoffId);
      }),
    write: (handoffId, file, bytes) =>
      io(() => NodeFS.writeFileSync(NodePath.join(of(handoffId), file), bytes, { mode: 0o600 })),
    gather: (handoffId, file, paths) =>
      Effect.tryPromise({
        try: async () => {
          const target = NodePath.join(of(handoffId), file);
          await NodeFS.promises.writeFile(target, "", { mode: 0o600 });
          for (const path of paths) {
            await NodeStream.pipeline(
              NodeFS.createReadStream(path),
              NodeFS.createWriteStream(target, { flags: "a" }),
            );
          }
        },
        catch: noSpace,
      }),
    digest: (handoffId, file) =>
      Effect.tryPromise({
        try: async () => {
          const hash = NodeCrypto.createHash("sha256");
          const handle = await NodeFS.promises.open(NodePath.join(of(handoffId), file), "r");
          const buffer = Buffer.alloc(1024 * 1024);
          let size = 0;
          try {
            for (;;) {
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
              if (bytesRead === 0) break;
              hash.update(buffer.subarray(0, bytesRead));
              size += bytesRead;
            }
          } finally {
            await handle.close();
          }
          return { size, sha256: hash.digest("hex") };
        },
        catch: () =>
          new MoveRefused({
            reason:
              "This machine could not read the move's packed files here, so the move stopped.",
          }),
      }),
    slice: (handoffId, file, start, end) =>
      reading(() => {
        const handle = NodeFS.openSync(NodePath.join(of(handoffId), file), "r");
        try {
          const buffer = Buffer.alloc(end - start);
          const read = NodeFS.readSync(handle, buffer, 0, buffer.length, start);
          return buffer.subarray(0, read);
        } finally {
          NodeFS.closeSync(handle);
        }
      }),
    state: (handoffId) =>
      Effect.sync(() => {
        const file = NodePath.join(of(handoffId), "state.json");
        if (!NodeFS.existsSync(file)) return null;
        const decoded = decodeOutgoing(NodeFS.readFileSync(file, "utf8"));
        return decoded._tag === "Some" ? decoded.value : null;
      }),
    save: (outgoing) =>
      io(() => {
        const file = NodePath.join(of(outgoing.handoffId), "state.json");
        NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(outgoing), { mode: 0o600 });
        NodeFS.renameSync(`${file}.tmp`, file);
      }),
    remove: (handoffId) =>
      Effect.sync(() => NodeFS.rmSync(of(handoffId), { recursive: true, force: true })),
    kept: Effect.sync(() => (NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder) : [])),
  };
};

const mebibytes = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const commits = (count: number) => (count === 1 ? "1 commit" : `${count} commits`);
const files = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/** What moving sends, said before anything is sent. */
export const sendsLine = (input: {
  readonly machine: string;
  readonly place: Place;
  readonly disclosure: Disclosure;
  readonly conversation: Conversation;
  readonly carried: Carried;
}) => {
  const { disclosure, conversation, carried, machine } = input;
  const count = conversation.messages.length;
  const attached = carried.files.length;
  const attachedBytes = carried.files.reduce((sum, file) => sum + file.size, 0);
  const messages = `${count} ${count === 1 ? "message" : "messages"}${conversation.cut ? ", the newest; older ones stay here" : ""}${
    attached === 0
      ? ""
      : `, with ${attached === 1 ? "its newest attachment" : `its newest ${attached} attachments`} of ${mebibytes(attachedBytes)}, fewer when the work leaves less room`
  }`;
  const work = [
    disclosure.remotes === 0
      ? `its whole history (${commits(disclosure.commits)})`
      : disclosure.commits === 0
        ? undefined
        : disclosure.base === null
          ? `${commits(disclosure.commits)} no remote has`
          : `${commits(disclosure.commits)} ${disclosure.base} doesn't have`,
    disclosure.staged > 0 ? `staged changes to ${files(disclosure.staged)}` : undefined,
    disclosure.unstaged > 0 ? `unstaged changes to ${files(disclosure.unstaged)}` : undefined,
    disclosure.untracked > 0
      ? `${files(disclosure.untracked)} Git doesn't track or ignore`
      : undefined,
    disclosure.ignoredTracked > 0
      ? `${files(disclosure.ignoredTracked)} Git tracks though an ignore rule matches`
      : undefined,
  ].filter((part) => part !== undefined);
  return `Moving sends ${machine} this thread's conversation (${messages}) and its work in ${input.place.name}: ${
    work.length === 0 ? "nothing its remote lacks" : work.join(", ")
  }. ${machine}'s owner can read all of it.`;
};

export const STAYS =
  "Stays here: untracked files Git ignores, such as .env and node_modules, and the thread's checkpoints.";

/** What stays here, with the attachments a move leaves behind, each named in its message there. */
export const staysLine = (carried: Carried) =>
  carried.left.length === 0
    ? STAYS
    : `${STAYS.slice(0, -1)}, and ${carried.left.length === 1 ? "this attachment" : `these ${carried.left.length} attachments`}, named in their messages there: ${carried.left.join(", ")}.`;

/**
 * What the two said, in order, with each answer to a question once, as the question holds it.
 * `since` leaves out the answers older than the messages that move.
 */
const withAnswers = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  since: DateTime.Utc | undefined,
) => {
  const answers = items.flatMap((item) => {
    const answer = item.type === "user_input_request" ? answerTo(item) : undefined;
    return item.type !== "user_input_request" ||
      answer === undefined ||
      (since !== undefined && DateTime.isLessThan(answer.at, since))
      ? []
      : [{ ...answer, id: answerMessageId(item), role: "user" as const, createdAt: answer.at }];
  });
  const answered = new Set<string>(answers.map(({ id }) => id));
  const said = messages.filter(
    (message) =>
      !message.streaming &&
      message.notification === undefined &&
      message.delegatedCompletion === undefined &&
      message.text.trim() !== "" &&
      !answered.has(message.id),
  );
  return [...said, ...answers].toSorted((a, b) => DateTime.Order(a.createdAt, b.createdAt));
};

/** A moved message names the files it carried that do not move with it. */
export const withAttachmentNames = (
  text: string,
  attachments: ReadonlyArray<{ readonly name: string }>,
) =>
  attachments.length === 0
    ? text
    : `${text}\n\n[Attached on the machine this thread moved from, and not moved with it: ${attachments.map((attachment) => attachment.name).join(", ")}]`.slice(
        0,
        MESSAGE_CHARACTERS_MAX,
      );

/**
 * The newest of the conversation's attachments that fit in `room` bytes, at most
 * MOVE_ATTACHMENTS_MAX, each one the other machine keeps as it keeps a local upload; every other
 * attachment is left here and named in its message's text.
 */
export const carry = (conversation: Conversation, room: number): Carried => {
  const chosen = new Set<string>();
  let used = 0;
  let index = conversation.files.length;
  for (const message of conversation.messages.toReversed()) {
    const attachments = message.attachments ?? [];
    for (let at = attachments.length - 1; at >= 0; at -= 1) {
      index -= 1;
      const attachment = attachments[at]!;
      const file = conversation.files[index]!;
      if (
        chosen.size < MOVE_ATTACHMENTS_MAX &&
        used + file.size <= room &&
        attachmentRecord({ ...attachment, size: file.size })._tag === "Kept"
      ) {
        chosen.add(file.path);
        used += file.size;
      }
    }
  }
  const messages: Array<OrchestratorMcpImportedMessage> = [];
  const moved: Array<AttachedFile> = [];
  const left: Array<string> = [];
  index = 0;
  for (const message of conversation.messages) {
    if (message.attachments === undefined) {
      messages.push(message);
      continue;
    }
    const moving: Array<ChatAttachment> = [];
    const staying: Array<ChatAttachment> = [];
    for (const attachment of message.attachments) {
      const file = conversation.files[index++]!;
      if (chosen.has(file.path)) {
        moving.push(attachment);
        moved.push(file);
      } else {
        staying.push(attachment);
        left.push(attachment.name);
      }
    }
    const { attachments: _all, ...rest } = message;
    messages.push({
      ...rest,
      text: withAttachmentNames(message.text, staying),
      ...(moving.length === 0 ? {} : { attachments: moving }),
    });
  }
  return { messages, files: moved, left };
};

export const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread with `un run threads.adopt` before it can move on.";

export interface HandoffOption {
  readonly machine: string;
  readonly label: string;
  readonly level: string;
  readonly usable: boolean;
  readonly reason?: string;
  readonly targets: ReadonlyArray<Target>;
  /** The repository the machine has no checkout of, and where it can clone it from. */
  readonly missing?: { readonly repository: string; readonly url: string };
  readonly sends: string;
  readonly stays: string;
}

export interface MovesOptions {
  readonly threads: Threads;
  readonly destination: Destination;
  readonly outbox: Outbox;
  /** This machine's id, sent as the move's source; the other machine sets its own. */
  readonly environmentId: EnvironmentId;
  readonly newId?: () => string;
}

type Reached =
  | { readonly _tag: "Departed"; readonly threadId: ThreadId }
  | { readonly _tag: "Failed"; readonly error: string }
  | { readonly _tag: "Waiting" };

/** Calls again after a lost answer or a call not sent; while `progressAt` is recent, a busy link waits. */
export const retrying = <A>(call: () => Effect.Effect<A, CallError>, progressAt?: () => number) =>
  Effect.gen(function* () {
    for (let attempt = 0; ;) {
      const result = yield* Effect.result(call());
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      if (
        progressAt !== undefined &&
        error._tag === "NotSent" &&
        error.busy === true &&
        (yield* Clock.currentTimeMillis) - progressAt() < PATIENCE_MS
      ) {
        yield* Effect.sleep(BUSY_WAIT);
        continue;
      }
      const again =
        error._tag === "Unknown" || (error._tag === "NotSent" && error.transient === true);
      const delay = RETRY_DELAYS[attempt++];
      if (!again || delay === undefined) return yield* Effect.fail(error);
      yield* Effect.sleep(delay);
    }
  });

const linkProblem = (link: Link) =>
  link.problem ??
  (levelRank(link.level) < levelRank("auto-accept-edits")
    ? `${link.name}'s link is ${link.level} there, so nothing can be moved over it.`
    : undefined);

const noTarget = (
  link: Link,
  place: { readonly repository: string; readonly url: string | null },
) => {
  const url = place.url ?? "<its URL>";
  return link.level === "full-access"
    ? `${link.name} has no checkout of ${place.repository}. Clone it there with \`un run machines.call --input '${JSON.stringify({ machine: link.name, command: "threads.clone", input: { url } })}'\`, then move the thread again.`
    : `${link.name} has no checkout of ${place.repository} in a folder this link may use, and a link below full access can't clone there. A person there can run \`un run threads.clone --input '${JSON.stringify({ url, folder: "<a folder listed in threads.linkFolders>" })}'\`, or link to ${link.name} again at full access.`;
};

const INTERNAL_ERROR =
  "An internal error stopped the move before anything was imported, so the thread stays here. Move it again; the kernel's log has the details.";

const cannotKnow = (label: string) =>
  `${label} isn't answering, so Unblock can't tell whether this thread arrived there. It stays read-only here until ${label} answers; cancel again then. To keep working here now, cancel with force: if it did arrive, there will be two copies.`;

/**
 * Moves threads to linked machines: options, start, cancel, and the moves a restart or a lost
 * answer left in flight, each on its own fiber. Until the import may have been sent every
 * failure releases the thread; after it, only the other machine's answer or a forced cancel does.
 */
export const make = Effect.fnUntraced(function* (options: MovesOptions) {
  const { threads, destination, outbox } = options;
  const newId = options.newId ?? (() => NodeCrypto.randomBytes(16).toString("hex"));
  const scope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const cancels = yield* KeyedLock.make<ThreadId>();
  const fibers = yield* FiberMap.make<string>();
  /** Moves confirming an import that a later tick should ask about again. */
  const recovering = new Map<ThreadId, string>();
  const cancelling = new Set<string>();
  const inFlight = new Map<string, Semaphore.Semaphore>();
  const permitsFor = (machine: string) => {
    const found = inFlight.get(machine);
    if (found !== undefined) return found;
    const made = Semaphore.makeUnsafe(CHUNKS_IN_FLIGHT_PER_LINK);
    inFlight.set(machine, made);
    return made;
  };

  /** Runs `change` on the thread's handoff when it is still `handoffId` in the phase `phase`. */
  const transition = (
    threadId: ThreadId,
    handoffId: string,
    phase: "sending" | "confirming" | "departing" | "failed",
    next: Handoff | null,
    step: string,
  ) =>
    locks.withLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* threads.handoff(threadId);
        if (current === null || current.handoffId !== handoffId) return false;
        const matches =
          phase === "failed"
            ? current.state === "failed"
            : current.state === "departing" &&
              (phase === "departing" ||
                (phase === "confirming") === (current.confirmingImport === true));
        if (!matches) return false;
        yield* threads.update({ threadId, handoffId, expected: current.state, next, step });
        return true;
      }),
    );

  const upload = (machine: string, outgoing: Outgoing, kind: UploadKind) =>
    Effect.gen(function* () {
      const meta =
        kind === "bundle"
          ? outgoing.bundle
          : kind === "history"
            ? outgoing.history
            : (outgoing.attachments ?? { size: 0, sha256: "" });
      const file =
        kind === "bundle"
          ? outgoing.bundle.file
          : kind === "history"
            ? HISTORY_FILE
            : ATTACHMENTS_FILE;
      const permits = permitsFor(machine);
      let progressAt = yield* Clock.currentTimeMillis;
      const patience = () => progressAt;
      const once = Effect.gen(function* () {
        const begun = yield* retrying(
          () =>
            destination.uploadBegin(machine, {
              handoffId: outgoing.handoffId,
              kind,
              size: meta.size,
              sha256: meta.sha256,
            }),
          patience,
        );
        if (begun.finished) return begun.uploadId;
        yield* Effect.forEach(
          begun.missing,
          (index) =>
            permits.withPermit(
              Effect.gen(function* () {
                const bytes = yield* outbox.slice(
                  outgoing.handoffId,
                  file,
                  index * CHUNK_BYTES,
                  Math.min(meta.size, (index + 1) * CHUNK_BYTES),
                );
                const data = Buffer.from(bytes).toString("base64");
                yield* retrying(
                  () => destination.uploadChunk(machine, { uploadId: begun.uploadId, index, data }),
                  patience,
                );
                progressAt = yield* Clock.currentTimeMillis;
                yield* Effect.logDebug("threads.move.chunk", {
                  handoffId: outgoing.handoffId,
                  kind,
                  index,
                });
              }),
            ),
          { concurrency: CHUNKS_IN_FLIGHT_PER_LINK, discard: true },
        );
        const finished = yield* retrying(
          () => destination.uploadFinish(machine, { uploadId: begun.uploadId }),
          patience,
        );
        return finished.finished
          ? begun.uploadId
          : yield* new Refused({ reason: `Parts of the ${kind} never arrived.` });
      });
      return yield* once.pipe(Effect.catchTag("Refused", () => once));
    });

  const uploadAll = (machine: string, outgoing: Outgoing) =>
    Effect.gen(function* () {
      const bundle = yield* upload(machine, outgoing, "bundle");
      const history = yield* upload(machine, outgoing, "history");
      const attachments =
        outgoing.attachments === undefined
          ? undefined
          : yield* upload(machine, outgoing, "attachments");
      const sent = { bundle, history, ...(attachments === undefined ? {} : { attachments }) };
      if (
        outgoing.sent?.bundle !== bundle ||
        outgoing.sent.history !== history ||
        outgoing.sent.attachments !== attachments
      ) {
        yield* outbox.save({ ...outgoing, sent });
      }
      return { ...outgoing, sent };
    });

  /** The move's packed files: kept from before a restart, or packed now, the record last. */
  const packed = (threadId: ThreadId, handoff: Departing) =>
    Effect.gen(function* () {
      const kept = yield* outbox.state(handoff.handoffId);
      if (kept !== null) return kept;
      const place = yield* threads.place(threadId);
      if (place === null) {
        return yield* refuse(
          "This thread's folder is not a Git repository with a commit, so it cannot move.",
        );
      }
      if (place.repository === null) {
        return yield* refuse(
          "This thread's repository has no remote, so no other machine can find its checkout.",
        );
      }
      const folder = yield* outbox.fresh(handoff.handoffId);
      const bundle = yield* threads.pack({ handoffId: handoff.handoffId, cwd: place.cwd, folder });
      const conversation = yield* threads.conversation(threadId);
      const bundleMeta = yield* outbox.digest(handoff.handoffId, bundle.file);
      const carried = carry(conversation, MOVE_BYTES_MAX - bundleMeta.size);
      yield* outbox.write(
        handoff.handoffId,
        HISTORY_FILE,
        new TextEncoder().encode(encodeHistory(carried.messages)),
      );
      if (carried.files.length > 0) {
        yield* outbox.gather(
          handoff.handoffId,
          ATTACHMENTS_FILE,
          carried.files.map((file) => file.path),
        );
      }
      const outgoing: Outgoing = {
        version: 1,
        threadId,
        handoffId: handoff.handoffId,
        machine: handoff.environmentId,
        repository: place.repository,
        folderInRepository: place.folderInRepository,
        bundle: { ...bundleMeta, ...bundle },
        history: {
          ...(yield* outbox.digest(handoff.handoffId, HISTORY_FILE)),
          messages: carried.messages.length,
        },
        ...(conversation.resumesLastMessage ? { resumesLastMessage: true } : {}),
        ...(carried.files.length === 0
          ? {}
          : {
              attachments: {
                ...(yield* outbox.digest(handoff.handoffId, ATTACHMENTS_FILE)),
                count: carried.files.length,
              },
            }),
      };
      yield* outbox.save(outgoing);
      return outgoing;
    });

  const importRequest = (threadId: ThreadId, handoff: Departing, outgoing: Outgoing) =>
    Effect.gen(function* () {
      const subject = yield* threads.subject(threadId);
      const links = yield* destination.links.pipe(Effect.orElseSucceed(() => []));
      const link = links.find((each) => each.machine === handoff.environmentId);
      const sent = outgoing.sent;
      if (sent === undefined || handoff.projectId === undefined) {
        return yield* refuse("The move lost track of what it sent.");
      }
      const continuation = handoff.continuationPrompt ?? DEFAULT_CONTINUATION;
      const lfs = outgoing.bundle.lfs
        ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
        : "";
      return {
        ...(subject.group === null || subject.group === undefined ? {} : { group: subject.group }),
        source: { environmentId: options.environmentId, threadId, handoffId: handoff.handoffId },
        projectId: handoff.projectId,
        title: subject.title,
        modelSelection: subject.modelSelection,
        runtimeMode:
          link === undefined ? subject.runtimeMode : lowerMode(subject.runtimeMode, link.level),
        ...(subject.interactionMode === undefined
          ? {}
          : { interactionMode: subject.interactionMode }),
        continuationPrompt: continuation.slice(0, 100_000 - lfs.length) + lfs,
        repository: outgoing.repository,
        folderInRepository: outgoing.folderInRepository,
        bundle: {
          uploadId: sent.bundle,
          branch: outgoing.bundle.branch,
          tip: outgoing.bundle.tip,
          snapshot: outgoing.bundle.snapshot,
        },
        history: { uploadId: sent.history },
        ...(sent.attachments === undefined ? {} : { attachments: { uploadId: sent.attachments } }),
        ...(outgoing.resumesLastMessage === true ? { resumesLastMessage: true } : {}),
      } satisfies ImportRequest;
    });

  const departed = (threadId: ThreadId, handoff: Departing, arrived: ThreadId) =>
    Effect.gen(function* () {
      const applied = yield* transition(
        threadId,
        handoff.handoffId,
        "confirming",
        {
          state: "departed",
          handoffId: handoff.handoffId,
          environmentId: handoff.environmentId,
          label: handoff.label,
          threadId: arrived,
        },
        "departed",
      );
      if (!applied) return false;
      yield* outbox.remove(handoff.handoffId);
      recovering.delete(threadId);
      yield* Effect.logInfo("threads.move.departed", {
        threadId,
        handoffId: handoff.handoffId,
        arrived,
      });
      return true;
    });

  const failed =
    (threadId: ThreadId, handoff: Departing, phase: "sending" | "confirming") =>
    (error: string, step = "failed") =>
      Effect.gen(function* () {
        const applied = yield* transition(
          threadId,
          handoff.handoffId,
          phase,
          {
            state: "failed",
            handoffId: handoff.handoffId,
            environmentId: handoff.environmentId,
            label: handoff.label,
            lastError: error,
          },
          step,
        );
        if (!applied) return false;
        yield* destination
          .uploadCancel(handoff.environmentId, { handoffId: handoff.handoffId })
          .pipe(Effect.ignore, Effect.forkIn(scope));
        yield* outbox.remove(handoff.handoffId);
        recovering.delete(threadId);
        yield* Effect.logInfo("threads.move.failed", { threadId, handoffId: handoff.handoffId });
        return true;
      });

  /** Asks the other machine to name the thread the move made or refuse it forever. */
  const settleThere = (threadId: ThreadId, handoff: Departing, why: string) =>
    Effect.gen(function* () {
      const answer = yield* Effect.result(
        destination.importCancel(handoff.environmentId, {
          threadId,
          handoffId: handoff.handoffId,
        }),
      );
      if (answer._tag === "Failure") return false;
      if ("arrived" in answer.success) {
        yield* departed(threadId, handoff, answer.success.arrived);
      } else {
        yield* failed(threadId, handoff, "confirming")(why, "settled");
      }
      return true;
    });

  /** The move from `departing`: pack, upload, confirm, import, then departed or failed. */
  const departOnce = (threadId: ThreadId, handoff: Departing) =>
    Effect.gen(function* () {
      let uncertain = handoff.confirmingImport === true;
      let outgoing: Outgoing | null;
      if (!uncertain) {
        const sending = yield* Effect.result(
          Effect.gen(function* () {
            const kept = yield* packed(threadId, handoff);
            const uploaded = yield* uploadAll(handoff.environmentId, kept).pipe(
              Effect.mapError((error) =>
                error._tag === "MoveRefused"
                  ? error
                  : new MoveRefused({
                      reason:
                        error._tag === "Refused"
                          ? error.reason
                          : error._tag === "Unknown"
                            ? `${handoff.label} stopped answering mid-upload: its answers were lost each time the move sent a part again.`
                            : `${handoff.label} stopped answering mid-upload. ${error.reason}`,
                    }),
              ),
            );
            const sent = uploaded.sent;
            const confirmed = yield* transition(
              threadId,
              handoff.handoffId,
              "sending",
              {
                ...handoff,
                confirmingImport: true,
                sentBundle: {
                  attachmentId: sent.bundle,
                  branch: uploaded.bundle.branch,
                  tip: uploaded.bundle.tip,
                  snapshot: uploaded.bundle.snapshot,
                },
              },
              "confirming-import",
            ).pipe(Effect.uninterruptible);
            return confirmed ? uploaded : null;
          }),
        );
        if (sending._tag === "Failure") {
          yield* failed(threadId, handoff, "sending")(sending.failure.reason);
          return { _tag: "Failed", error: sending.failure.reason } satisfies Reached;
        }
        if (sending.success === null) return { _tag: "Waiting" } satisfies Reached;
        outgoing = sending.success;
        recovering.set(threadId, handoff.handoffId);
      } else {
        recovering.set(threadId, handoff.handoffId);
        outgoing = yield* outbox.state(handoff.handoffId);
      }
      if (outgoing === null) {
        yield* Effect.logWarning("threads.move.record-lost", {
          threadId,
          handoffId: handoff.handoffId,
        });
        return { _tag: "Waiting" } satisfies Reached;
      }
      let sent: Outgoing = outgoing;
      const request = yield* Effect.result(importRequest(threadId, handoff, sent));
      if (request._tag === "Failure") return { _tag: "Waiting" } satisfies Reached;
      const base = request.success;
      let uploads: Outgoing["sent"] & {} = {
        bundle: base.bundle.uploadId,
        history: base.history.uploadId,
        ...(base.attachments === undefined ? {} : { attachments: base.attachments.uploadId }),
      };
      let reuploaded = false;
      let retriedLost = false;
      let notSentTries = 0;
      for (;;) {
        const reply = yield* Effect.result(
          destination.importThread(handoff.environmentId, {
            ...base,
            bundle: { ...base.bundle, uploadId: uploads.bundle },
            history: { uploadId: uploads.history },
            ...(uploads.attachments === undefined
              ? {}
              : { attachments: { uploadId: uploads.attachments } }),
          }),
        );
        if (reply._tag === "Success") {
          yield* departed(threadId, handoff, reply.success.threadId);
          return { _tag: "Departed", threadId: reply.success.threadId } satisfies Reached;
        }
        const error = reply.failure;
        if (error._tag === "Unknown") {
          uncertain = true;
          if (!retriedLost) {
            retriedLost = true;
            continue;
          }
          return { _tag: "Waiting" } satisfies Reached;
        }
        if (error._tag === "NotSent") {
          const delay = RETRY_DELAYS[notSentTries++];
          if (!uncertain && error.transient && delay !== undefined) {
            yield* Effect.sleep(delay);
            continue;
          }
          if (uncertain) return { _tag: "Waiting" } satisfies Reached;
          yield* failed(threadId, handoff, "confirming")(error.reason);
          return { _tag: "Failed", error: error.reason } satisfies Reached;
        }
        if (!reuploaded && /upload/i.test(error.reason)) {
          reuploaded = true;
          const again = yield* Effect.result(uploadAll(handoff.environmentId, sent));
          if (again._tag === "Success") {
            sent = again.success;
            uploads = again.success.sent;
            continue;
          }
          if (again.failure._tag !== "Refused") return { _tag: "Waiting" } satisfies Reached;
        }
        const settled = yield* settleThere(threadId, handoff, error.reason);
        if (!settled) return { _tag: "Waiting" } satisfies Reached;
        const now = yield* threads.handoff(threadId);
        return now?.state === "departed"
          ? ({ _tag: "Departed", threadId: now.threadId } satisfies Reached)
          : ({ _tag: "Failed", error: error.reason } satisfies Reached);
      }
    });

  const depart = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const handoff = yield* threads.handoff(threadId);
      if (handoff?.state !== "departing") {
        recovering.delete(threadId);
        return;
      }
      if (cancelling.has(handoff.handoffId)) return;
      yield* departOnce(threadId, handoff).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.gen(function* () {
                yield* Effect.logWarning("threads.move.internal-error", { threadId, cause });
                const now = yield* threads.handoff(threadId);
                if (now?.state !== "departing" || now.handoffId !== handoff.handoffId) return;
                if (now.confirmingImport === true) {
                  recovering.set(threadId, handoff.handoffId);
                  return;
                }
                yield* failed(threadId, handoff, "sending")(INTERNAL_ERROR);
              }),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("threads.move.stalled", { threadId, cause }),
      ),
    );

  /** Starts the thread's move on its own fiber, unless one is already running. */
  const launch = (threadId: ThreadId, handoffId: string) =>
    cancelling.has(handoffId)
      ? Effect.void
      : FiberMap.run(fibers, handoffId, depart(threadId), { onlyIfMissing: true }).pipe(
          Effect.asVoid,
        );

  const findLink = (machine: string) =>
    Effect.gen(function* () {
      const links = yield* destination.links.pipe(
        Effect.mapError((error) => new MoveRefused({ reason: error.reason })),
      );
      const link = links.find((each) => each.name === machine || each.machine === machine);
      if (link === undefined) {
        return yield* refuse(
          `No machine named ${machine} is linked here. Linking needs a person: run \`un link <its address>\` here, with a code from \`un pair --link\` there.`,
        );
      }
      return link;
    });

  const notGit = "This thread's folder is not a Git repository with a commit, so it cannot move.";
  const noRemote =
    "This thread's repository has no remote, so no other machine can find its checkout. Add a remote, then move it.";

  const disclosed = (threadId: ThreadId, place: Place) =>
    Effect.gen(function* () {
      const conversation = yield* threads.conversation(threadId);
      const disclosure = yield* threads.disclose(place);
      const carried = carry(conversation, MOVE_BYTES_MAX);
      return {
        sends: (machine: string) =>
          sendsLine({ machine, place, disclosure, conversation, carried }),
        stays: staysLine(carried),
      };
    });

  const targetsAt = (
    link: Link,
    place: Place & { readonly repository: string },
    subject: Subject,
  ) =>
    destination
      .targets(link.machine, {
        repository: place.repository,
        folderInRepository: place.folderInRepository,
        agent: subject.modelSelection.instanceId,
        model: subject.modelSelection.model,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new MoveRefused({
              reason:
                error._tag === "Refused"
                  ? error.reason
                  : `${link.name} isn't answering now. ${error.reason}`,
            }),
        ),
      );

  /** Where the thread can go: every link, and with `machine`, that machine's checkouts. */
  const handoffOptions = (input: { readonly threadId: ThreadId; readonly machine?: string }) =>
    Effect.gen(function* () {
      const subject = yield* threads.subject(input.threadId);
      const place = yield* threads.place(input.threadId);
      const { sends, stays } =
        place === null
          ? { sends: () => "", stays: STAYS }
          : yield* disclosed(input.threadId, place);
      const all = yield* destination.links.pipe(
        Effect.mapError((error) => new MoveRefused({ reason: error.reason })),
      );
      const links = input.machine === undefined ? all : [yield* findLink(input.machine)];
      const moving = subject.handoff;
      const moved =
        moving?.state === "departed"
          ? `This thread moved to ${moving.label}, where it continues as ${moving.threadId}.`
          : moving?.state === "departing"
            ? `This thread is moving to ${moving.label}.`
            : undefined;
      const reasonHere = subject.fenced
        ? STILL_FENCED
        : place === null
          ? notGit
          : place.repository === null
            ? noRemote
            : undefined;
      return yield* Effect.forEach(links, (link) =>
        Effect.gen(function* () {
          const base = {
            machine: link.name,
            label: link.label,
            level: link.level,
            targets: [],
            sends: sends(link.name),
            stays,
          };
          const reason = moved ?? linkProblem(link) ?? reasonHere;
          if (reason !== undefined) return { ...base, usable: false, reason };
          if (input.machine === undefined || place === null || place.repository === null) {
            return { ...base, usable: true };
          }
          const answer = yield* Effect.result(
            targetsAt(link, { ...place, repository: place.repository }, subject),
          );
          if (answer._tag === "Failure") {
            return { ...base, usable: false, reason: answer.failure.reason };
          }
          const { targets, agent } = answer.success;
          const why = !agent.available
            ? (agent.reason ?? `${link.name} doesn't offer this thread's agent.`)
            : targets.length === 0
              ? noTarget(link, { ...place, repository: place.repository })
              : undefined;
          return {
            ...base,
            targets,
            usable: why === undefined,
            ...(why === undefined ? {} : { reason: why }),
            ...(targets.length === 0 && place.url !== null
              ? { missing: { repository: place.repository, url: place.url } }
              : {}),
          };
        }),
      );
    });

  /** Starts moving `threadId` to `machine`, after every refusal that needs nothing moved. */
  const start = (input: {
    readonly threadId: ThreadId;
    readonly machine: string;
    readonly project?: ProjectId | undefined;
  }) =>
    Effect.gen(function* () {
      const { threadId } = input;
      const subject = yield* threads.subject(threadId);
      if (subject.fenced) return yield* refuse(STILL_FENCED);
      const current = subject.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* refuse(`This thread's move is already ${current}.`);
      }
      const link = yield* findLink(input.machine);
      const problem = linkProblem(link);
      if (problem !== undefined) return yield* refuse(problem);
      const place = yield* threads.place(threadId);
      if (place === null) return yield* refuse(notGit);
      if (subject.busy !== null) return yield* refuse(subject.busy);
      if (place.repository === null) return yield* refuse(noRemote);
      const repository = place.repository;
      const sends = (yield* disclosed(threadId, place)).sends(link.name);
      const { targets, agent } = yield* targetsAt(link, { ...place, repository }, subject);
      if (!agent.available) {
        return yield* refuse(
          agent.reason ?? `${link.name} doesn't offer this thread's agent, so it stays here.`,
        );
      }
      const named =
        input.project === undefined
          ? undefined
          : targets.find((target) => target.projectId === input.project);
      if (input.project !== undefined && named === undefined) {
        return yield* refuse(
          `${input.project} is not a checkout of ${repository} on ${link.name}. Pick one of threads.handoffOptions' targets.`,
        );
      }
      if (named === undefined && targets.length !== 1) {
        return yield* refuse(
          targets.length === 0
            ? noTarget(link, { repository, url: place.url })
            : `Several checkouts on ${link.name} have this repository (${repository}); pick one as project: ${targets.map((target) => target.projectId).join(", ")}.`,
        );
      }
      const projectId = (named ?? targets[0])!.projectId;
      const handoffId = newId();
      const moving: Handoff = {
        state: "departing",
        handoffId,
        environmentId: EnvironmentId.make(link.machine),
        label: link.name,
        projectId,
      };
      yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const now = yield* threads.handoff(threadId);
          if ((now?.state ?? null) !== current) {
            return yield* refuse(`This thread's move is already ${now?.state ?? "cleared"}.`);
          }
          yield* threads.update({
            threadId,
            handoffId,
            expected: current,
            next: moving,
            step: "departing",
          });
        }),
      );
      yield* Effect.logInfo("threads.move.departing", { threadId, handoffId, to: link.name });
      yield* launch(threadId, handoffId);
      return { handoffId, sends };
    });

  /** Waits up to `seconds` for the move to depart or fail, and says where it is. */
  const settled = (threadId: ThreadId, handoffId: string, seconds: number) =>
    Effect.gen(function* () {
      const fiber = yield* FiberMap.get(fibers, handoffId);
      if (fiber._tag === "Some" && seconds > 0) {
        yield* Fiber.await(fiber.value).pipe(Effect.timeoutOption(`${seconds} seconds`));
      }
      return yield* threads.handoff(threadId);
    });

  /** What a cancel of the move `handoffId` reports, read from the state its change produced. */
  const outcomeOf = (threadId: ThreadId, handoffId: string) =>
    Effect.gen(function* () {
      const now = yield* threads.handoff(threadId);
      if (now?.handoffId !== handoffId) return { outcome: "released" as const };
      switch (now.state) {
        case "departed":
          return { outcome: "departed" as const, threadId: now.threadId };
        case "departing":
          return yield* refuse("This thread's move changed while it was cancelled. Cancel again.");
        default:
          return { outcome: "released" as const };
      }
    });

  /** Ends the thread's move: releases it, dismisses a failed one, or learns it departed. */
  const cancel = (input: { readonly threadId: ThreadId; readonly force?: boolean | undefined }) =>
    Effect.gen(function* () {
      const { threadId } = input;
      const seen = yield* threads.handoff(threadId);
      return yield* cancels
        .withLock(
          threadId,
          Effect.gen(function* () {
            const handoff = yield* threads.handoff(threadId);
            if (
              seen !== null &&
              (handoff?.handoffId !== seen.handoffId || handoff.state !== seen.state)
            ) {
              return yield* outcomeOf(threadId, seen.handoffId);
            }
            if (handoff === null) return yield* refuse("This thread has no move to cancel.");
            if (handoff.state === "departed") {
              return yield* refuse(`This thread moved to ${handoff.label}. Continue it there.`);
            }
            if (handoff.state === "failed" || handoff.state === "pending") {
              yield* transition(
                threadId,
                handoff.handoffId,
                handoff.state === "failed" ? "failed" : "departing",
                null,
                "dismiss",
              );
              return { outcome: "dismissed" as const };
            }
            const { handoffId } = handoff;
            cancelling.add(handoffId);
            return yield* Effect.gen(function* () {
              yield* FiberMap.remove(fibers, handoffId);
              const now = yield* threads.handoff(threadId);
              if (now?.handoffId !== handoffId || now.state !== "departing") {
                return yield* outcomeOf(threadId, handoffId);
              }
              if (now.confirmingImport !== true) {
                if (yield* transition(threadId, handoffId, "sending", null, "cancel")) {
                  yield* destination
                    .uploadCancel(now.environmentId, { handoffId })
                    .pipe(Effect.ignore, Effect.forkIn(scope));
                  yield* outbox.remove(handoffId);
                  recovering.delete(threadId);
                }
                return yield* outcomeOf(threadId, handoffId);
              }
              const answer = yield* Effect.result(
                destination.importCancel(now.environmentId, { threadId, handoffId }),
              );
              if (answer._tag === "Success" && "arrived" in answer.success) {
                yield* departed(threadId, now, answer.success.arrived);
                return yield* outcomeOf(threadId, handoffId);
              }
              if (answer._tag === "Success") {
                if (yield* transition(threadId, handoffId, "confirming", null, "released")) {
                  yield* outbox.remove(handoffId);
                  recovering.delete(threadId);
                }
                return yield* outcomeOf(threadId, handoffId);
              }
              if (input.force !== true) return yield* refuse(cannotKnow(now.label));
              yield* failed(
                threadId,
                now,
                "confirming",
              )(`Cancelled without word from ${now.label}; it may hold a copy.`, "forced");
              return yield* outcomeOf(threadId, handoffId);
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  cancelling.delete(handoffId);
                  const after = yield* threads
                    .handoff(threadId)
                    .pipe(Effect.orElseSucceed(() => null));
                  if (after?.state === "departing" && after.handoffId === handoffId) {
                    yield* launch(threadId, handoffId);
                  }
                }),
              ),
            );
          }),
        )
        .pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));
    });

  /**
   * Runs `effect`, which deletes, rolls back or settles the threads `threadIds`, while none of
   * them can start departing, refused when one is departing already.
   */
  const guard = <A, E, R>(
    threadIds: ReadonlyArray<ThreadId>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | MoveRefused, R> => {
    const ids = [...new Set(threadIds)].toSorted();
    const checked = Effect.gen(function* () {
      for (const threadId of ids) {
        const handoff = yield* threads.handoff(threadId).pipe(Effect.orElseSucceed(() => null));
        if (handoff?.state === "departing") {
          return yield* refuse(
            threadId === threadIds[0]
              ? `This thread is moving to ${handoff.label}. Cancel the move first.`
              : `Thread ${threadId} is moving to ${handoff.label}. Cancel its move first.`,
          );
        }
      }
      return yield* effect;
    });
    return ids.reduce<Effect.Effect<A, E | MoveRefused, R>>(
      (inner, threadId) => locks.withLock(threadId, inner),
      checked,
    );
  };

  const sweep = Effect.gen(function* () {
    const kept = yield* outbox.kept;
    const live = new Set<string>();
    for (const threadId of yield* threads.departing) {
      const handoff = yield* threads.handoff(threadId).pipe(Effect.orElseSucceed(() => null));
      if (handoff?.state !== "departing") continue;
      live.add(handoff.handoffId);
      yield* launch(threadId, handoff.handoffId);
    }
    for (const handoffId of kept) {
      if (!live.has(handoffId)) yield* outbox.remove(handoffId);
    }
  });

  yield* sweep.pipe(Effect.forkIn(scope));
  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(RECOVERY_TICK);
      for (const [threadId, handoffId] of recovering) yield* launch(threadId, handoffId);
    }),
  ).pipe(Effect.forkIn(scope));

  return { handoffOptions, start, settled, cancel, guard, family: threads.family };
});

export type ThreadMoves = Effect.Success<ReturnType<typeof make>>;

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const UNFINISHED = new Set(["interrupted", "failed"]);

const STILL_WORKING_SUBAGENTS =
  "Background subagents are still working in this thread. Move it once they finish, or stop them, then move it.";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve) =>
        NodeChildProcess.execFile(
          "git",
          ["--no-optional-locks", ...args],
          { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
          (error, stdout) => resolve(error === null ? stdout : ""),
        ),
      ),
  );

const realOrNull = (folder: string) =>
  Effect.try({ try: () => NodeFS.realpathSync(folder), catch: () => null });

const lines = (text: string) => text.split("\n").filter((line) => line !== "").length;

/** The remote a move's bundle builds on, as `HandoffGit.pack` picks it: `origin`, else the branch's. */
const baseRemoteAt = (cwd: string) =>
  Effect.gen(function* () {
    if ((yield* git(cwd, ["remote", "get-url", "origin"])).trim() !== "") return "origin";
    const branch = (yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
    if (branch === "") return null;
    const configured = (yield* git(cwd, ["config", "--get", `branch.${branch}.remote`])).trim();
    if (configured === "") return null;
    return (yield* git(cwd, ["remote", "get-url", configured])).trim() === "" ? null : configured;
  });

/** What a move sends of the checkout at `cwd`, counted with read-only Git calls. */
const discloseAt = (cwd: string) =>
  Effect.gen(function* () {
    const status = yield* git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    const entries = status.split("\0");
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (entry.length < 3) continue;
      const [x, y] = [entry[0], entry[1]];
      if (x === "?" && y === "?") {
        untracked++;
        continue;
      }
      if (x !== " ") staged++;
      if (y !== " ") unstaged++;
      if (x === "R" || x === "C") index++;
    }
    const remotes = lines(yield* git(cwd, ["remote"]));
    const base = yield* baseRemoteAt(cwd);
    return {
      commits:
        Number(
          (yield* git(cwd, [
            "rev-list",
            "--count",
            "HEAD",
            "--not",
            base === null ? "--remotes" : `--remotes=${base}`,
          ])).trim(),
        ) || 0,
      base,
      remotes,
      staged,
      unstaged,
      untracked,
      ignoredTracked: lines(
        yield* git(cwd, ["ls-files", "--cached", "--ignored", "--exclude-standard"]),
      ),
    } satisfies Disclosure;
  });

const isInside = (folder: string, parent: string) => {
  const relative = NodePath.relative(parent, folder);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

const SSH_URL = /^ssh:\/\/(?:(?<user>[^@/]*)@)?(?<name>[^:/@]+)(?::(?<port>\d+))?(?<path>\/.*)$/su;
const SCP_URL = /^(?:(?<user>[^@/:]*)@)?(?<name>[^:/@]+):(?<path>.*)$/su;

/**
 * The remote another machine clones the repository from. An SSH host alias, which means nothing
 * there, is replaced by the host the identity resolved it to, with the user and port `ssh -G`
 * says the alias stands for.
 */
export const portableUrl = Effect.fnUntraced(function* (
  identity: RepositoryIdentity,
  runner: ProcessRunner.ProcessRunner["Service"],
) {
  const url = identity.locator.remoteUrl;
  const alias = parseGitRemoteHost(url)?.hostname;
  const host = identity.canonicalKey.split("/")[0];
  const parts = (SSH_URL.exec(url) ?? SCP_URL.exec(url))?.groups;
  if (
    !isSshRemoteUrl(url) ||
    alias === undefined ||
    host === undefined ||
    parts === undefined ||
    alias.toLowerCase() === host ||
    sourceControlDefinitions.findByPublicHost(alias) !== undefined
  ) {
    return url;
  }
  const { user, name = "", port, path = "" } = parts;
  const config = yield* runner
    .run({
      command: "ssh",
      args: ["-G", user === undefined ? name : `${user}@${name}`],
      timeout: "5 seconds",
      maxOutputBytes: 64_000,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.map((result) => (result.code === 0 ? result.stdout.split("\n") : [])),
      Effect.orElseSucceed(() => []),
    );
  const said = (key: string) =>
    config
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1)
      .trim() || undefined;
  const login = user ?? said("user");
  const at = login === undefined ? "" : `${login}@`;
  const sshPort = port ?? said("port");
  if (sshPort !== undefined && sshPort !== "22") {
    return `ssh://${at}${host}:${sshPort}/${path.replace(/^\//, "")}`;
  }
  return url.startsWith("ssh://") ? `ssh://${at}${host}${path}` : `${at}${host}:${path}`;
});

/** The `Threads` a kernel's orchestration runtime gives a move. */
export const threadsFrom = (services: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly workspaces: ThreadWorkspaces.ThreadWorkspaces["Service"];
  readonly git: HandoffGit.HandoffGit["Service"];
  readonly identities: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly attachmentsDir: string;
}): Threads => {
  const { threads, projections, workspaces, identities } = services;
  /** The attachment's file here and its size, or null when it is gone. */
  const fileOf = (attachment: ChatAttachment) => {
    const path = resolveAttachmentPath({ attachmentsDir: services.attachmentsDir, attachment });
    if (path === null) return null;
    try {
      const stat = NodeFS.statSync(path);
      return stat.isFile() && stat.size > 0 ? { path, size: stat.size } : null;
    } catch {
      return null;
    }
  };
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((shell) =>
        shell === null || shell.deletedAt !== null
          ? refuse(`There is no thread ${threadId}.`)
          : Effect.succeed(shell),
      ),
    );
  return {
    subject: (threadId) =>
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        const { runs } = yield* threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
        const busy =
          runs.some((run) => ACTIVE.has(run.status)) || shell.pendingRuntimeRequest !== null
            ? "The thread is running a turn. Stop it, then move it."
            : (shell.pendingBackgroundTasks ?? []).some((task) => task.kind === "subagent")
              ? STILL_WORKING_SUBAGENTS
              : null;
        return {
          handoff: shell.handoff ?? null,
          fenced: shell.linkOrigin !== undefined && linkOriginIsFenced(shell.linkOrigin),
          busy,
          title: shell.title,
          modelSelection: shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          group: shell.group ?? null,
        };
      }),
    handoff: (threadId) => Effect.map(shellOf(threadId), (shell) => shell.handoff ?? null),
    update: ({ threadId, handoffId, expected, next, step }) =>
      threads
        .dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make(`command:handoff:${threadId}:${handoffId}:${step}`),
          threadId,
          expected,
          handoff: next,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError((error) => new MoveRefused({ reason: error.message })),
        ),
    departing: threads.getShellSnapshot().pipe(
      Effect.map((snapshot) =>
        [...snapshot.threads, ...snapshot.archivedThreads].flatMap((shell) =>
          shell.handoff?.state === "departing" ? [shell.id] : [],
        ),
      ),
      Effect.orElseSucceed(() => []),
    ),
    family: (threadId) =>
      projections.listLiveNestedThreads(threadId).pipe(
        Effect.orElseSucceed(() => []),
        Effect.map((nested) => {
          const family = new Set<ThreadId>([threadId]);
          for (let grew = true; grew;) {
            grew = false;
            for (const child of nested) {
              if (family.has(child.parentThreadId) && !family.has(child.threadId)) {
                family.add(child.threadId);
                grew = true;
              }
            }
          }
          return [...family];
        }),
      ),
    place: (threadId) =>
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        const cwd = yield* workspaces.agentFolder(shell);
        if (!(yield* services.git.canPack(cwd))) return null;
        const root = yield* workspaces.repositoryRoot(cwd);
        if (root === null) return null;
        const realRoot = yield* realOrNull(root);
        const realCwd = yield* realOrNull(cwd);
        const identity = yield* identities.resolve(cwd);
        return {
          cwd,
          repository: identity?.canonicalKey ?? null,
          url: identity === null ? null : yield* portableUrl(identity, services.runner),
          folderInRepository: isInside(realCwd, realRoot)
            ? NodePath.relative(realRoot, realCwd).split(NodePath.sep).join("/")
            : "",
          name: identity?.displayName ?? NodePath.basename(realRoot),
        };
      }).pipe(Effect.orElseSucceed(() => null)),
    disclose: (place) => discloseAt(place.cwd),
    conversation: (threadId) =>
      threads
        .getThreadRecords(threadId, ["messages", "runs", "turnItems"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: HISTORY_MESSAGES_MAX,
          turnItemTypes: ["user_input_request"],
          turnItemStatuses: ["completed"],
        })
        .pipe(
          Effect.map((records) => {
            const messages: Array<{
              readonly message: OrchestratorMcpImportedMessage;
              readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
            }> = [];
            let bytes = 2;
            const wasCut = records.messages.length >= HISTORY_MESSAGES_MAX;
            const said = withAnswers(
              records.messages,
              records.turnItems,
              wasCut ? records.messages[0]?.createdAt : undefined,
            );
            let cut = wasCut || said.length > HISTORY_MESSAGES_MAX;
            for (const message of said.slice(-HISTORY_MESSAGES_MAX).toReversed()) {
              const found = message.attachments.map((attachment) => ({
                attachment,
                file: fileOf(attachment),
              }));
              const moving = found.flatMap(({ attachment, file }) =>
                file === null
                  ? []
                  : [{ attachment: { ...attachment, sizeBytes: file.size }, file }],
              );
              const gone = found.flatMap(({ attachment, file }) =>
                file === null ? [attachment] : [],
              );
              const imported: OrchestratorMcpImportedMessage = {
                role: message.role === "user" ? ("user" as const) : ("assistant" as const),
                text: withAttachmentNames(message.text, gone).slice(0, MESSAGE_CHARACTERS_MAX),
                createdAt: DateTime.formatIso(message.createdAt),
                ...(moving.length === 0
                  ? {}
                  : { attachments: moving.map((each) => each.attachment) }),
              };
              bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
              if (bytes > HISTORY_BYTES_MAX) {
                cut = true;
                break;
              }
              messages.push({ message: imported, files: moving.map((each) => each.file) });
            }
            const inOrder = messages.toReversed();
            const lastAsked = said.findLast((message) => message.role === "user");
            const lastRun = records.runs.reduce<(typeof records.runs)[number] | undefined>(
              (latest, run) =>
                latest === undefined || run.ordinal > latest.ordinal ? run : latest,
              undefined,
            );
            return {
              messages: inOrder.map((each) => each.message),
              cut,
              files: inOrder.flatMap((each) => each.files),
              resumesLastMessage:
                lastAsked !== undefined &&
                lastRun?.userMessageId === lastAsked.id &&
                UNFINISHED.has(lastRun.status),
            };
          }),
          Effect.mapError(() => new MoveRefused({ reason: "The conversation could not be read." })),
        ),
    pack: ({ handoffId, cwd, folder }) =>
      services.git.pack({ cwd, handoffId, outDir: folder, trackedFolders: [], extras: [] }).pipe(
        Effect.tap((packed) => Effect.sync(() => NodeFS.chmodSync(packed.bundlePath, 0o600))),
        Effect.map((packed) => ({
          file: NodePath.basename(packed.bundlePath),
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
          lfs: packed.lfs,
        })),
        Effect.mapError((error) => new MoveRefused({ reason: error.message })),
      ),
  };
};
