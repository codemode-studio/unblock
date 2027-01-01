import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type AccessLevel, type Caller, LINK_FENCED_MOST, rank } from "@unblock/contracts/caller";
import { ChatAttachment } from "@unblock/orchestration-contracts";
import * as KeyedLock from "@unblock/orchestration-shared/KeyedLock";
import * as AttachmentUploads from "@unblock/orchestration/host/attachment-uploads";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import { Collection, Command, Machine, Setting, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Attachments from "./attachments.ts";
import { ClientId, CreateInput, CreateOutput, type Drive, Message, refuse } from "./commands.ts";
import { TargetsOutput } from "./handoff.ts";
import * as Provider from "./provider.ts";

/** Whether Auto may choose a machine: more often, as often as its free room says, or never. */
const Weight = Schema.Literals(["prefer", "normal", "chosen"]);
type Weight = typeof Weight.Type;

export const HERE = "here";

/** The most work from here may do on a machine linked at `level`. */
export const grantedAt = (level: AccessLevel): AccessLevel =>
  level === "full-access" || rank(level) < rank(LINK_FENCED_MOST) ? level : LINK_FENCED_MOST;

export const Weights = Setting.make("threads.placement", {
  title: "Where Auto starts new threads",
  description:
    'For each machine, by its link name or "here": prefer, normal, or chosen for only when named. This machine is normal and linked machines are chosen until set.',
  schema: Schema.Record(Schema.String, Weight),
  default: {},
  ui: {
    page: "machines",
    sectionKey: "section.linkedMachines",
    sectionOrder: 20,
    order: 30,
    scopes: ["user", "machine"],
    labelKey: "setting.placement.label",
    hidden: true,
  },
});

const weightOf = (weights: Readonly<Record<string, Weight>>, machine: string) =>
  weights[machine] ?? (machine === HERE ? "normal" : "chosen");

const Candidate = Schema.Struct({
  /** "here", or the name of a link. */
  machine: Schema.String,
  label: Schema.String,
  weight: Weight,
  eligible: Schema.Boolean,
  /** Why it can't take the thread, or how busy it is. */
  reason: Schema.String,
  runs: Schema.optional(Schema.Int),
  cpus: Schema.optional(Schema.Int),
  /** Its checkout of the asked folder's repository, where a linked machine has one. */
  folder: Schema.optional(Schema.String),
});
type Candidate = typeof Candidate.Type;

const MachineChoice = Schema.String.check(Schema.isMaxLength(64)).annotate({
  description: "auto, here, or a link name.",
});

const Options = Command.make("threads.placeOptions", {
  title: "See where a new thread would run",
  description: "Show Auto’s choice and eligible machines. Starts nothing.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    machines: Schema.optional(Schema.Array(Schema.String)),
    folder: CreateInput.fields.folder,
    modelSelection: CreateInput.fields.modelSelection,
    accessMode: Schema.optional(CreateInput.fields.accessMode),
  }),
  output: Schema.Struct({
    /** The machine Auto would choose, or null when none can take it. */
    auto: Schema.NullOr(Schema.String),
    candidates: Schema.Array(Candidate),
  }),
});

const Place = Command.make("threads.place", {
  title: "Start a thread where it fits",
  description:
    "threads.create on machine, or with auto on the least busy machine Auto may use that has the repository and agent. Retry a lost answer with the same requestId: same machine, same thread.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    ...CreateInput.fields,
    machine: Schema.optional(MachineChoice),
    requestId: ClientId,
    /** Finished uploads here for the first message, copied to the machine it runs on. */
    attachments: Message.attachments,
  }),
  output: Schema.Struct({
    ...CreateOutput.fields,
    machine: Schema.String,
    reason: Schema.String,
    /** The uploads as that machine knows them, in their order, for `threads.send` there. */
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
  }),
});

/** A placement is sent to one machine once it is chosen, and only ever to that one. */
const Placement = Schema.Struct({
  id: Schema.String,
  machine: Schema.String,
  /** The key of the machine it went to, so a retry never follows its name to another one. */
  key: Schema.optional(Schema.String),
  /** The folder there it was sent with, so a retry sends the same input. */
  folder: Schema.NullOr(Schema.String),
  requestId: Schema.String,
  reason: Schema.String,
  /** The uploads here it was asked with, and what they are on that machine. */
  asked: Schema.optional(Schema.Array(Schema.String)),
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  at: Schema.Int,
});
const Placements = Collection.make("placements", { schema: Placement, key: "id" });

type Model = typeof CreateInput.fields.modelSelection.Type;

/** What a new thread needs of a machine, and who asks for it. */
interface Wanted {
  readonly caller: Caller;
  readonly folder: string | null;
  readonly model: Model;
  readonly accessMode?: AccessLevel | undefined;
  readonly unattended?: boolean | undefined;
}
/** As long as a dial waits for a machine that took the connection, such as one whose kernel SSH starts, and its answer. */
const ASK_DEADLINE = "12 seconds";
const decodeTargets = Schema.decodeUnknownEffect(TargetsOutput);
const decodeCreated = Schema.decodeUnknownEffect(CreateOutput);
const decodeBegun = Schema.decodeUnknownEffect(Attachments.Begin.output);
const decodeFinished = Schema.decodeUnknownEffect(Attachments.Finish.output);

const digest = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 40);

const busy = (runs: number, cpus: number) => `${runs} of ${cpus} busy`;

/** Free room, weighted; a machine that didn't say how busy it is counts as half full. */
const score = (candidate: Candidate) => {
  const cpus = Math.max(candidate.cpus ?? 1, 1);
  const runs = candidate.runs ?? cpus / 2;
  return ((cpus - Math.min(runs, cpus)) / cpus) * (candidate.weight === "prefer" ? 2 : 1);
};

/** The machines Auto may choose, most free room first; ties keep their order, this machine first. */
const ranked = (candidates: ReadonlyArray<Candidate>) =>
  candidates
    .filter((candidate) => candidate.eligible && candidate.weight !== "chosen")
    .toSorted((a, b) => score(b) - score(a));

const explain = (machine: string) => (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "CallOutcomeUnknown"
    ? new Command.Failure({
        reason: `${machine} stopped answering after the thread was sent, so it may have started there. Run this again with the same requestId: it asks ${machine} again and never starts the thread anywhere else.`,
        mayHaveRun: true,
      })
    : error instanceof Command.Failure
      ? error
      : new Command.Failure({ reason: error.message });

class FilesNotCopied extends Schema.TaggedError<FilesNotCopied>()("FilesNotCopied", {
  machine: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `The attached files didn't reach ${this.machine}, so nothing was started there: ${this.detail}`;
  }
}

/** The other machine said no before making anything, so the next one may take the thread. */
const declined = (error: { readonly _tag: string }) =>
  error._tag === "CallRefused" ||
  error._tag === "CallFailed" ||
  error._tag === "CallNotSent" ||
  error._tag === "FilesNotCopied";

export const register = Effect.fnUntraced(function* (drive: Drive) {
  yield* Setting.declare(Weights);
  const links = yield* Machine.Links;
  const uploads = yield* AttachmentUploads.AttachmentUploads;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const placements = yield* Store.collection(Placements);
  const placing = yield* KeyedLock.make<string>();
  const weights = Setting.get(Weights).pipe(Effect.orElseSucceed(() => ({})));

  const here = ({ caller, folder, model, unattended }: Wanted) =>
    Effect.gen(function* () {
      const usable = yield* Effect.result(drive.checkModel(model, caller, unattended));
      const runs = yield* drive.runningCount.pipe(Effect.orElseSucceed(() => 0));
      const cpus = NodeOS.availableParallelism();
      return {
        candidate: {
          machine: HERE,
          label: NodeOS.hostname(),
          weight: weightOf(yield* weights, HERE),
          eligible: Result.isSuccess(usable),
          reason: Result.isSuccess(usable) ? busy(runs, cpus) : usable.failure.message,
          runs,
          cpus,
        },
        folder,
      };
    });

  /** Where the folder sits in its repository, which other machines know by its key. */
  const repositoryOf = (folder: string) =>
    identities.resolve(folder).pipe(
      Effect.map((identity) =>
        identity?.rootPath === undefined
          ? null
          : {
              repository: identity.canonicalKey,
              folderInRepository: NodePath.relative(identity.rootPath, folder)
                .split(NodePath.sep)
                .join("/"),
            },
      ),
      Effect.orElseSucceed(() => null),
    );

  const there = (
    link: {
      readonly name: string;
      readonly label: string;
      readonly level: AccessLevel;
      readonly machine: string;
    },
    weight: Weight,
    asked: { readonly repository: string; readonly folderInRepository: string } | null,
    wanted: Wanted,
  ) =>
    Effect.gen(function* () {
      const no = (reason: string) => ({
        candidate: { machine: link.name, label: link.label, weight, eligible: false, reason },
        folder: null,
        key: link.machine,
      });
      const granted = grantedAt(link.level);
      if (wanted.accessMode !== undefined && rank(granted) < rank(wanted.accessMode)) {
        return no(`work from here runs at most at ${granted} there`);
      }
      if (wanted.folder !== null && asked === null) {
        return no("this folder has no repository it can find");
      }
      const answer = yield* links
        .call(link.name, {
          command: "threads.importTargets",
          input: {
            repository: asked?.repository ?? "",
            folderInRepository: asked?.folderInRepository ?? "",
            agent: wanted.model.instanceId,
            model: wanted.model.model,
          },
          caller: { level: "full-access", who: "kernel" },
        })
        .pipe(
          Effect.timeoutOption(ASK_DEADLINE),
          Effect.flatMap((answered) =>
            Option.isNone(answered)
              ? Effect.succeed(undefined)
              : decodeTargets(answered.value).pipe(Effect.orElseSucceed(() => undefined)),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      if (answer === undefined) return no("not answering");
      if (!answer.agent.available) {
        return no(answer.agent.reason ?? `${wanted.model.instanceId} isn't available there`);
      }
      if (!answer.agent.modelListed) return no(`no model ${wanted.model.model} there`);
      const refused = Provider.refusesUnattended(
        yield* drive.isUnattended(wanted.caller, wanted.unattended),
        answer.agent,
      );
      if (refused !== undefined) return no(refused);
      const target = answer.targets[0];
      if (wanted.folder !== null && target === undefined) {
        return no(`no checkout of ${asked?.repository.split("/").at(-1) ?? "this repository"}`);
      }
      const { runs, cpus } = answer.load ?? {};
      return {
        candidate: {
          machine: link.name,
          label: link.label,
          weight,
          eligible: true,
          reason: runs === undefined || cpus === undefined ? "answering" : busy(runs, cpus),
          ...(runs === undefined ? {} : { runs }),
          ...(cpus === undefined ? {} : { cpus }),
          ...(target === undefined ? {} : { folder: target.folder }),
        },
        folder: target?.folder ?? null,
        key: link.machine,
      };
    });

  /**
   * The machines the caller could start this on, each with the folder it would use there. Auto
   * asks none it may not choose; `only` asks just that one. A caller held to this one gets no other.
   */
  const survey = (
    wanted: Wanted,
    which: { auto: boolean; only?: string; machines?: readonly string[] | undefined },
  ) =>
    Effect.gen(function* () {
      const own = yield* here(wanted);
      if (which.only === HERE || (yield* Machine.refusalOf(wanted.caller)) !== undefined)
        return [own];
      const all = yield* weights;
      const linked = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).filter(
        (link) =>
          link.ended === undefined &&
          link.status !== "expired" &&
          (which.machines === undefined || which.machines.includes(link.machine)) &&
          (which.only === undefined || link.name === which.only) &&
          !(which.auto && weightOf(all, link.name) === "chosen"),
      );
      const asked = wanted.folder === null ? null : yield* repositoryOf(wanted.folder);
      const others = yield* Effect.forEach(
        linked,
        (link) => there(link, weightOf(all, link.name), asked, wanted),
        { concurrency: "unbounded" },
      );
      return which.only === undefined ? [own, ...others] : others;
    });

  yield* Command.handle(Options, ({ folder, modelSelection, accessMode, machines }, caller) =>
    Effect.map(
      survey({ caller, folder, model: modelSelection, accessMode }, { auto: false, machines }),
      (found) => ({
        auto: ranked(found.map(({ candidate }) => candidate))[0]?.machine ?? null,
        candidates: found.map(({ candidate }) => candidate),
      }),
    ),
  );

  /** threads.create there, its link's error kept so Auto can tell a refusal from a lost answer. */
  const send = (
    input: typeof CreateInput.Type,
    caller: Caller,
    chosen: { readonly machine: string; readonly folder: string | null },
  ) =>
    chosen.machine === HERE
      ? drive.startThread(input, caller)
      : drive.isUnattended(caller, input.unattended).pipe(
          Effect.flatMap((unattended) =>
            links.call(chosen.machine, {
              command: "threads.create",
              input: { ...input, folder: chosen.folder, ...(unattended ? { unattended } : {}) },
              caller,
            }),
          ),
          Effect.flatMap((output) =>
            decodeCreated(output).pipe(
              Effect.mapError(
                () =>
                  new Command.Failure({
                    reason: `${chosen.machine} started the thread but answered in a way this machine can't read. Read it there with machines.call threads.list.`,
                  }),
              ),
            ),
          ),
        );

  /** The caller's uploads on `machine`, made as the caller does when it attaches a file there. */
  const uploadsOn = (machine: string, caller: Caller) => {
    const ask = (command: string, input: unknown) =>
      links.call(machine, { command, input, caller });
    return {
      begin: (input: unknown) => Effect.flatMap(ask(Attachments.Begin.id, input), decodeBegun),
      chunk: (input: unknown) => ask(Attachments.Chunk.id, input),
      finish: (input: unknown) => Effect.flatMap(ask(Attachments.Finish.id, input), decodeFinished),
      /** Tries once: a machine that can't be asked removes them itself after a day. */
      drop: (attachmentIds: ReadonlyArray<string>) =>
        attachmentIds.length === 0
          ? Effect.void
          : ask(Attachments.Drop.id, { attachmentIds }).pipe(
              Effect.timeoutOption(ASK_DEADLINE),
              Effect.ignore,
            ),
    };
  };

  const placeThread = ({ machine, requestId, ...rest }: typeof Place.input.Type, caller: Caller) =>
    Effect.gen(function* () {
      if (caller.origin !== undefined) {
        return yield* refuse(
          "Work that came through a link starts threads with threads.create: placement doesn't send it on to a third machine.",
        );
      }
      const named = machine === undefined || machine === "auto" ? undefined : machine;
      if (caller.device !== undefined && named !== undefined && named !== HERE) {
        return yield* refuse(
          `A paired device starts threads on the machine it is paired with, so nothing was started on ${named}. Pair with ${named} to start one there.`,
        );
      }
      const refusal = yield* Machine.refusalOf(caller);
      if (refusal !== undefined && named !== undefined && named !== HERE) {
        return yield* refuse(refusal.message);
      }
      const id = digest(Attachments.ownerOf(caller), requestId);
      return yield* placing.withLock(id, place(id, named, rest, caller));
    });
  yield* Command.handle(Place, placeThread);

  const place = (
    id: string,
    named: string | undefined,
    {
      attachments: attachmentIds = [],
      ...rest
    }: Omit<typeof Place.input.Type, "machine" | "requestId">,
    caller: Caller,
  ) =>
    Effect.gen(function* () {
      const owner = Attachments.ownerOf(caller);
      const answer = (
        created: typeof CreateOutput.Type,
        placed: Pick<typeof Placement.Type, "machine" | "reason" | "attachments">,
      ) =>
        Effect.as(placed.machine === HERE ? Effect.void : uploads.drop(owner, attachmentIds), {
          ...created,
          machine: placed.machine,
          reason: placed.reason,
          ...(placed.attachments === undefined ? {} : { attachments: placed.attachments }),
        });
      const kept = Option.getOrUndefined(yield* Effect.orDie(placements.get(id)));
      if (kept !== undefined) {
        if (!Equal.equals(kept.asked ?? [], attachmentIds)) {
          return yield* refuse(
            "This requestId already started a thread from different input. Use a new requestId for another thread.",
          );
        }
        const now =
          kept.key === undefined
            ? kept.machine
            : (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
                (link) => link.machine === kept.key,
              )?.name;
        if (now === undefined) {
          return yield* refuse(
            `This request went to ${kept.machine}, which is no longer linked here, so it wasn't sent again. Link it again to read the thread there, or start one with a new requestId.`,
          );
        }
        const created = yield* send({ ...rest, requestId: kept.requestId }, caller, {
          machine: now,
          folder: kept.folder,
        }).pipe(Effect.mapError(explain(now)));
        return yield* answer(created, { ...kept, machine: now });
      }
      const files = yield* uploads
        .finished(owner, attachmentIds)
        .pipe(Effect.catch(({ message }) => refuse(message)));
      const wanted = {
        caller,
        folder: rest.folder,
        model: rest.modelSelection,
        accessMode: rest.accessMode,
        unattended: rest.unattended,
      };
      const downstream = `place:${id}`;
      const attempt = (
        pick: { candidate: Candidate; folder: string | null; key?: string | undefined },
        reason: string,
      ) =>
        Effect.gen(function* () {
          const { machine } = pick.candidate;
          const target = uploadsOn(machine, caller);
          const attachments =
            files.length === 0
              ? undefined
              : machine === HERE
                ? files
                : yield* uploads
                    .copy(owner, attachmentIds, target)
                    .pipe(
                      Effect.mapError(
                        ({ message }) => new FilesNotCopied({ machine, detail: message }),
                      ),
                    );
          yield* Effect.orDie(
            placements.put({
              id,
              machine,
              ...(pick.key === undefined ? {} : { key: pick.key }),
              folder: pick.folder,
              requestId: downstream,
              reason,
              ...(attachments === undefined ? {} : { asked: attachmentIds, attachments }),
              at: Date.now(),
            }),
          );
          const created = yield* send({ ...rest, requestId: downstream }, caller, {
            machine,
            folder: pick.folder,
          }).pipe(
            Effect.tapError((error) =>
              machine !== HERE && declined(error)
                ? Effect.andThen(
                    Effect.orDie(placements.delete(id)),
                    target.drop((attachments ?? []).map((file) => file.id)),
                  )
                : Effect.void,
            ),
          );
          return yield* answer(created, { machine, reason, attachments });
        });
      if (named !== undefined) {
        const pick = (yield* survey(wanted, { auto: false, only: named }))[0];
        if (pick === undefined) {
          return yield* refuse(`No machine named ${named} is linked here, so nothing was started.`);
        }
        if (!pick.candidate.eligible) {
          return yield* refuse(
            `${named} can't take this thread: ${pick.candidate.reason.replace(/\.$/, "")}.`,
          );
        }
        return yield* attempt(pick, "chosen by name").pipe(Effect.mapError(explain(named)));
      }
      const found = yield* survey(wanted, {
        auto: true,
        ...(rest.groupId === undefined ? {} : { only: HERE }),
      });
      const order = ranked(found.map(({ candidate }) => candidate));
      const refusals: Array<string> = [];
      for (const candidate of order) {
        const pick = found.find((each) => each.candidate === candidate)!;
        const tried = yield* Effect.result(attempt(pick, `chosen by Auto: ${candidate.reason}`));
        if (Result.isSuccess(tried)) return tried.success;
        if (candidate.machine === HERE || !declined(tried.failure)) {
          return yield* Effect.fail(explain(candidate.machine)(tried.failure));
        }
        refusals.push(`${candidate.machine} refused: ${tried.failure.message}`);
      }
      return yield* refuse(
        `No machine Auto may use took this thread: ${[
          ...refusals,
          ...found
            .filter(({ candidate }) => !order.includes(candidate))
            .map(
              ({ candidate }) =>
                `${candidate.machine} (${candidate.weight === "chosen" ? "only when chosen" : candidate.reason})`,
            ),
        ].join("; ")}.`,
      );
    });

  const settings = yield* Setting.Settings;
  return {
    place: (input: typeof Place.input.Type, caller: Caller) =>
      placeThread(input, caller).pipe(Effect.provideService(Setting.Settings, settings)),
  };
});

export type Placement = Effect.Success<ReturnType<typeof register>>;
