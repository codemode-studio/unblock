import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type AccessLevel, type Caller, LINK_FENCED_MOST, rank } from "@unblock/contracts/caller";
import { LinkChainRefused } from "@unblock/contracts/link";
import * as KeyedLock from "@unblock/orchestration-shared/KeyedLock";
import * as RepositoryIdentityResolver from "@unblock/orchestration/project/RepositoryIdentityResolver";
import { Collection, Command, Machine, Setting, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ownerOf } from "./attachments.ts";
import { ClientId, CreateInput, CreateOutput, type Drive, refuse } from "./commands.ts";
import * as Fence from "./fence.ts";
import { TargetsOutput } from "./handoff.ts";

/** Whether Auto may choose a machine: more often, as often as its free room says, or never. */
const Weight = Schema.Literals(["prefer", "normal", "chosen"]);
type Weight = typeof Weight.Type;

const HERE = "here";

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
});
type Candidate = typeof Candidate.Type;

const MachineChoice = Schema.String.check(Schema.isMaxLength(64)).annotate({
  description: "auto, here, or a link name.",
});

const Options = Command.make("threads.placeOptions", {
  title: "See where a new thread would run",
  description:
    "Which machines could start this thread, which one Auto picks and why. Starts nothing.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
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
  }),
  output: Schema.Struct({
    ...CreateOutput.fields,
    machine: Schema.String,
    reason: Schema.String,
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
  at: Schema.Int,
});
const Placements = Collection.make("placements", { schema: Placement, key: "id" });

type Model = typeof CreateInput.fields.modelSelection.Type;

/** What a new thread needs of a machine. */
interface Wanted {
  readonly folder: string | null;
  readonly model: Model;
  readonly accessMode?: AccessLevel | undefined;
}
/** As long as a dial waits for a machine that took the connection, such as one whose kernel SSH starts, and its answer. */
const ASK_DEADLINE = "12 seconds";
const decodeTargets = Schema.decodeUnknownEffect(TargetsOutput);
const decodeCreated = Schema.decodeUnknownEffect(CreateOutput);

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

/** The other machine said no before making anything, so the next one may take the thread. */
const declined = (error: { readonly _tag: string }) =>
  error._tag === "CallRefused" || error._tag === "CallFailed" || error._tag === "CallNotSent";

export const register = Effect.fnUntraced(function* (drive: Drive) {
  yield* Setting.declare(Weights);
  const links = yield* Machine.Links;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const placements = yield* Store.collection(Placements);
  const placing = yield* KeyedLock.make<string>();
  const weights = Setting.get(Weights).pipe(Effect.orElseSucceed(() => ({})));

  const here = (folder: string | null, model: Model) =>
    Effect.gen(function* () {
      const usable = yield* Effect.result(drive.checkModel(model));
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
    caller: Caller,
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
      const level = rank(caller.level) < rank(link.level) ? caller.level : link.level;
      const granted =
        level === "full-access" || rank(level) < rank(LINK_FENCED_MOST) ? level : LINK_FENCED_MOST;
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
          caller: Fence.askingFor(caller),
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
        },
        folder: target?.folder ?? null,
        key: link.machine,
      };
    });

  /**
   * The machines the caller could start this on, each with the folder it would use there. Auto
   * asks none it may not choose; `only` asks just that one.
   */
  const survey = (caller: Caller, wanted: Wanted, which: { auto: boolean; only?: string }) =>
    Effect.gen(function* () {
      const own = yield* here(wanted.folder, wanted.model);
      const staysHere =
        caller.device !== undefined || caller.askedFrom !== undefined || (yield* Machine.StaysHere);
      if (staysHere || which.only === HERE) return [own];
      const all = yield* weights;
      const linked = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).filter(
        (link) =>
          link.ended === undefined &&
          link.status !== "expired" &&
          (which.only === undefined || link.name === which.only) &&
          !(which.auto && weightOf(all, link.name) === "chosen"),
      );
      const asked = wanted.folder === null ? null : yield* repositoryOf(wanted.folder);
      const others = yield* Effect.forEach(
        linked,
        (link) => there(caller, link, weightOf(all, link.name), asked, wanted),
        { concurrency: "unbounded" },
      );
      return which.only === undefined ? [own, ...others] : others;
    });

  yield* Command.handle(Options, ({ folder, modelSelection, accessMode }, caller) =>
    Effect.map(
      survey(caller, { folder, model: modelSelection, accessMode }, { auto: false }),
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
      : links
          .call(chosen.machine, {
            command: "threads.create",
            input: { ...input, folder: chosen.folder },
            caller,
          })
          .pipe(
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

  yield* Command.handle(Place, ({ machine, requestId, ...rest }, caller) =>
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
      if (caller.askedFrom !== undefined && named !== undefined && named !== HERE) {
        const via = caller.askedFrom === "unknown" ? "unknown" : "asked";
        return yield* refuse(new LinkChainRefused({ via }).message);
      }
      const id = digest(ownerOf(caller), requestId);
      return yield* placing.withLock(id, place(id, named, rest, caller));
    }),
  );

  const place = (
    id: string,
    named: string | undefined,
    rest: typeof CreateInput.Type,
    caller: Caller,
  ) =>
    Effect.gen(function* () {
      const kept = Option.getOrUndefined(yield* Effect.orDie(placements.get(id)));
      if (kept !== undefined) {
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
        return { ...created, machine: now, reason: kept.reason };
      }
      const wanted = {
        folder: rest.folder,
        model: rest.modelSelection,
        accessMode: rest.accessMode,
      };
      const downstream = `place:${id}`;
      const attempt = (
        pick: { candidate: Candidate; folder: string | null; key?: string | undefined },
        reason: string,
      ) =>
        Effect.gen(function* () {
          yield* Effect.orDie(
            placements.put({
              id,
              machine: pick.candidate.machine,
              ...(pick.key === undefined ? {} : { key: pick.key }),
              folder: pick.folder,
              requestId: downstream,
              reason,
              at: Date.now(),
            }),
          );
          const created = yield* send({ ...rest, requestId: downstream }, caller, {
            machine: pick.candidate.machine,
            folder: pick.folder,
          });
          return { ...created, machine: pick.candidate.machine, reason };
        });
      if (named !== undefined) {
        const pick = (yield* survey(caller, wanted, { auto: false, only: named }))[0];
        if (pick === undefined) {
          return yield* refuse(`No machine named ${named} is linked here, so nothing was started.`);
        }
        if (!pick.candidate.eligible) {
          return yield* refuse(`${named} can't take this thread: ${pick.candidate.reason}.`);
        }
        return yield* attempt(pick, "chosen by name").pipe(Effect.mapError(explain(named)));
      }
      const found = yield* survey(caller, wanted, {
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
      yield* Effect.orDie(placements.delete(id));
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
});
