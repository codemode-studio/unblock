import { type Caller, linkConnection, localPerson } from "@unblock/contracts/caller";
import { type Calls, Command, Machine, Store, Stream } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Events from "effect/Stream";

import * as Engine from "./engine.ts";
import {
  actionBy,
  Assignment,
  Automation,
  AutomationId,
  Handoff,
  ModelSelection,
  Run,
  RunId,
} from "./model.ts";

const Computer = Schema.Struct({ machine: Schema.String, name: Schema.String });
const Partners = Schema.Struct({ machines: Schema.Array(Computer) });
const Scheduling = Command.make("automations.scheduling", {
  title: "Show which computer schedules an automation",
  access: "admin",
  expose: ["cli", "palette"],
  input: Schema.Struct({ automationId: AutomationId, inspect: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({
    ...Computer.fields,
    local: Schema.Boolean,
    synced: Schema.Boolean,
    targets: Schema.Array(Computer),
    reason: Schema.optional(Schema.String),
  }),
});
const Move = Command.make("automations.moveSchedule", {
  title: "Move a schedule to another computer",
  description:
    "Both computers must be online and have the same automation version. Use automations.scheduling with inspect to list destinations.",
  access: "admin",
  expose: ["cli", "palette"],
  input: Schema.Struct({ automationId: AutomationId, machine: Schema.String }),
  output: Schema.Struct({ automation: Automation }),
});

const Peer = Command.make("automations.schedulePeer", {
  title: "Coordinate one shared schedule",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct({
    automationId: AutomationId,
    revision: Schema.String,
    request: Schema.Union([
      Schema.TaggedStruct("Inspect", {}),
      Schema.TaggedStruct("Release", { ticket: Schema.String, generation: Schema.Int }),
      Schema.TaggedStruct("Acquire", { handoff: Handoff }),
      Schema.TaggedStruct("Run", { work: Assignment }),
    ]),
  }),
  output: Schema.Struct({
    owner: Schema.String,
    available: Schema.optional(Schema.Boolean),
    releasedTo: Schema.optional(Schema.String),
    ticket: Schema.optional(Schema.String),
    handoff: Schema.optional(Handoff),
  }),
});

const Result = Schema.Struct({ status: Run.fields.status, error: Run.fields.error });
const Outcome = Stream.make("automations.outcome", {
  title: "Result of an assigned automation run",
  access: "admin",
  acceptsLinks: true,
  input: Schema.Struct({ automationId: AutomationId, runId: RunId }),
  item: Result,
});
const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });
const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const mismatch = "Wait for the automation and its dependencies to sync on both computers.";
const person = (caller: Caller) =>
  localPerson(caller) && caller.thread === undefined
    ? Effect.void
    : refuse("Only a person on this computer can manage scheduling.");
const kernel = { who: "kernel", level: "full-access" } as const;
const as = { who: "automation", level: "full-access" } as const;
const Project = Schema.Struct({ project: Schema.Struct({ workspaceRoot: Schema.String }) });
const Bots = Schema.Struct({
  bots: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      modelSelection: ModelSelection,
      accessMode: Schema.String,
    }),
  ),
});
const Choice = Schema.Struct({ auto: Schema.NullOr(Schema.String) });

const portableRun = (automation: Automation) =>
  automation.enabled &&
  automation.accessMode === "full-access" &&
  actionBy(automation).who !== "agent" &&
  (automation.action?.kind === "command"
    ? automation.action.command === "bots.send"
    : automation.threadMode === "new");

export const register = Effect.fnUntraced(function* (
  self: string,
  calls: Calls.Calls["Service"],
  ready: Deferred.Deferred<Engine.Engine>,
  fingerprint: (automation: Automation) => Effect.Effect<string | undefined>,
) {
  const links = yield* Machine.Links;
  const engine = Deferred.await(ready);
  const partners = calls.run("sync.partners", {}, as).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Partners)),
    Effect.map((result) => result.machines),
    Effect.orElseSucceed(() => []),
  );
  const admitted = Effect.fnUntraced(function* (caller: Caller) {
    if (
      !linkConnection(caller) ||
      caller.level !== "full-access" ||
      !(yield* partners).some((peer) => peer.machine === caller.origin.link)
    ) {
      return yield* refuse(
        "Only a computer syncing over a full-access link can coordinate a schedule.",
      );
    }
    return String(caller.origin.link);
  });
  const outgoing = Effect.fnUntraced(function* (peers: typeof Partners.Type.machines) {
    const all = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    return all.filter(
      (link) =>
        link.level === "full-access" &&
        link.ended === undefined &&
        link.status !== "expired" &&
        peers.some((peer) => peer.machine === link.machine),
    );
  });
  const ask = (
    machine: string,
    automationId: AutomationId,
    revision: string,
    request: (typeof Peer.input.Type)["request"],
  ) =>
    links
      .call(machine, {
        command: Peer.id,
        input: { automationId, revision, request },
        caller: kernel,
      })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(Peer.output))));

  const inspectPeer = (machine: string, id: AutomationId, revision: string) =>
    ask(machine, id, revision, { _tag: "Inspect" }).pipe(Effect.timeout("12 seconds"));

  yield* Command.handle(Peer, ({ automationId, revision, request }, caller) =>
    Effect.gen(function* () {
      const source = yield* admitted(caller);
      const current = yield* engine;
      const automation = yield* current.get(automationId);
      if (revision !== (yield* fingerprint(automation))) return yield* refuse(mismatch);
      switch (request._tag) {
        case "Inspect":
          return {
            owner: automation.machine,
            ticket: automation.ticket,
            available: yield* current.available(automation.id),
            releasedTo: automation.released?.ticket,
          };
        case "Release": {
          if (automation.threadMode === "continue" && automation.threadId !== null)
            return yield* refuse("This schedule continues a conversation here.");
          if (automation.machine === self && request.generation !== (automation.generation ?? 0))
            return yield* refuse("The schedule has already moved. Check its owner again.");
          const saved =
            automation.machine === source && automation.released?.ticket === request.ticket
              ? automation
              : yield* current.release(automation, source, request.ticket, revision);
          if (saved.released?.revision !== revision) return yield* refuse(mismatch);
          return { owner: saved.machine, handoff: saved.released };
        }
        case "Acquire": {
          if (request.handoff.revision !== revision) return yield* refuse(mismatch);
          const saved = yield* current.acquire(automation, source, request.handoff);
          return { owner: saved.machine };
        }
        case "Run": {
          const { work } = request;
          if (
            !portableRun(automation) ||
            automation.machine !== source ||
            work.revision !== revision ||
            !(
              work.triggerKind === "manual" ||
              (work.triggerKind === "schedule" &&
                automation.triggers.some(
                  (trigger) => trigger.kind === work.triggerKind && trigger.id === work.triggerId,
                ))
            )
          )
            return yield* refuse("This run must stay on its scheduler.");
          yield* current.accept(automation, source, work);
          return { owner: source };
        }
      }
    }).pipe(Effect.mapError(failure)),
  );

  yield* Stream.handle(Outcome, ({ automationId, runId }, { caller }) =>
    Events.unwrap(
      Effect.gen(function* () {
        const source = yield* admitted(caller);
        const automation = yield* (yield* engine).get(automationId);
        if (automation.machine !== source)
          return yield* refuse("Only the scheduler can follow its assigned run.");
        const runs = yield* Store.collection(Engine.Runs);
        return runs.watch({ where: { automationId } }).pipe(
          Events.map(({ sequence, item }) => {
            if (
              (item._tag === "Put" && item.document.id !== runId) ||
              (item._tag === "Deleted" && item.key !== runId)
            )
              return undefined;
            const found =
              item._tag === "Snapshot"
                ? item.documents.find((run) => run.id === runId)
                : item._tag === "Put"
                  ? item.document
                  : undefined;
            return {
              sequence,
              item:
                found?.machine === self
                  ? { status: found.status, error: found.error }
                  : {
                      status: "failed" as const,
                      error:
                        "The worker has no receipt for this run. Check its history before retrying.",
                    },
            };
          }),
          Events.filter((item) => item !== undefined),
        );
      }),
    ).pipe(Events.mapError(failure)),
  );

  const follow: Engine.Dispatch["follow"] = (machine, automationId, runId) =>
    links
      .watch(machine, { stream: Outcome.id, input: { automationId, runId }, caller: kernel })
      .pipe(
        Events.filter((item) => "item" in item),
        Events.mapEffect(({ item }) => Schema.decodeUnknownEffect(Result)(item)),
        Events.filter((result) => result.status !== "running" && result.status !== "pending"),
        Events.runHead,
        Effect.mapError((error) => new Engine.RunFailed({ message: error.message })),
        Effect.flatMap((result) =>
          Option.isSome(result)
            ? Effect.succeed(result.value)
            : Effect.fail(
                new Engine.RunFailed({
                  message: "The worker stopped reporting this run. Check it before retrying.",
                }),
              ),
        ),
      );

  const requirements = Effect.fnUntraced(function* (automation: Automation) {
    if (automation.action?.kind === "command") {
      const id = automation.action.input.bot;
      const { bots } = yield* calls
        .run("bots.list", {}, as)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Bots)));
      const bot = bots.find((each) => each.id === id);
      if (!bot || bot.threadId !== null || bot.accessMode !== "full-access") return undefined;
      return { folder: null, modelSelection: bot.modelSelection };
    }
    const { project } = yield* calls
      .run("projects.get", { projectId: automation.projectId }, as)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Project)));
    return { folder: project.workspaceRoot, modelSelection: automation.modelSelection };
  });

  const choose = Effect.fnUntraced(function* (automation: Automation) {
    const peers = yield* partners;
    if (peers.length === 0) return;
    const linked = yield* outgoing(peers);
    if (!linked.length) return;
    const needs = yield* requirements(automation);
    if (!needs) return;
    const revision = yield* fingerprint(automation);
    if (!revision) return;
    const offers = yield* Effect.forEach(
      linked,
      (link) =>
        inspectPeer(link.machine, automation.id, revision).pipe(
          Effect.map((reply) =>
            reply.available && reply.owner === self && reply.ticket !== undefined
              ? { link, ticket: reply.ticket, revision }
              : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        ),
      { concurrency: "unbounded" },
    );
    const eligible = offers.filter((offer) => offer !== undefined);
    if (!eligible.length) return;
    const { auto } = yield* calls
      .run(
        "threads.placeOptions",
        {
          ...needs,
          accessMode: automation.accessMode,
          machines: eligible.map(({ link }) => link.machine),
        },
        as,
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Choice)));
    return eligible.find(({ link }) => link.name === auto);
  });

  const assign: Engine.Dispatch["assign"] = Effect.fnUntraced(function* (automation, run, pin) {
    if (
      automation.action?.kind !== "command" ||
      !portableRun(automation) ||
      run.stayLocal ||
      run.fromEvent ||
      run.data !== undefined ||
      run.retryOf !== undefined ||
      !["manual", "schedule"].includes(run.triggerKind)
    )
      return;
    const choice = yield* choose(automation).pipe(Effect.orElseSucceed(() => undefined));
    if (!choice) return;
    const { link, revision, ticket } = choice;
    const { id, triggerId, triggerKind, createdAt, scheduledFor, depth } = run;
    yield* pin(link.machine, link.label);
    yield* ask(link.machine, automation.id, revision, {
      _tag: "Run",
      work: { id, triggerId, triggerKind, createdAt, scheduledFor, depth, revision, ticket },
    }).pipe(
      Effect.catchTag("CallOutcomeUnknown", () => Effect.void),
      Effect.mapError((error) => new Engine.RunFailed({ message: error.message })),
    );
    return yield* follow(link.machine, automation.id, id);
  });

  yield* Command.handle(Scheduling, ({ automationId, inspect }, caller) =>
    Effect.gen(function* () {
      yield* person(caller);
      const automation = yield* (yield* engine).get(automationId);
      const { machine } = automation;
      const peers = yield* partners;
      const local = machine === self;
      const here = { machine: self, name: "This computer" };
      const name = local
        ? here.name
        : (peers.find((peer) => peer.machine === machine)?.name ?? "Another computer");
      const info = { local, machine, name, synced: !local || peers.length > 0 };
      if (!inspect) return { ...info, targets: [] };
      const revision = yield* fingerprint(automation);
      if (!revision || (automation.threadMode === "continue" && automation.threadId !== null))
        return {
          ...info,
          targets: [],
          reason: !revision ? mismatch : "This schedule continues a conversation here.",
        };
      const linked = yield* outgoing(peers);
      const answers = yield* Effect.forEach(
        linked.filter((link) => local || link.machine === machine),
        (link) =>
          inspectPeer(link.machine, automationId, revision).pipe(
            Effect.map((reply) => {
              if (
                reply.owner === self &&
                reply.ticket &&
                (local || automation.released?.ticket === reply.ticket)
              )
                return { machine: link.machine, name: link.label };
              if (
                !local &&
                (reply.owner === machine ||
                  (automation.ticket && reply.releasedTo === automation.ticket))
              )
                return here;
              return undefined;
            }),
            Effect.orElseSucceed(() => undefined),
          ),
        { concurrency: "unbounded" },
      );
      const targets = answers.filter((answer) => answer !== undefined);
      return {
        ...info,
        targets,
        ...(targets.length
          ? {}
          : { reason: "Connect both computers and wait for the automation to sync." }),
      };
    }).pipe(Effect.mapError(failure)),
  );

  yield* Command.handle(Move, ({ automationId, machine }, caller) =>
    Effect.gen(function* () {
      yield* person(caller);
      const current = yield* engine;
      const before = yield* current.get(automationId);
      const revision = yield* fingerprint(before);
      if (!revision) return yield* refuse(mismatch);
      if (machine === self && before.machine === self) return { automation: before };
      const destination = machine === self ? before.machine : machine;
      const linked = yield* outgoing(yield* partners);
      if (!linked.some((link) => link.machine === destination))
        return yield* refuse("Connect to the other computer with a full-access sync link first.");
      if (machine === self) {
        if (!before.ticket)
          return yield* refuse("This computer already schedules this automation.");
        const { handoff } = yield* ask(destination, automationId, revision, {
          _tag: "Release",
          ticket: before.ticket,
          generation: before.generation ?? 0,
        });
        if (handoff?.revision !== revision) return yield* refuse(mismatch);
        return { automation: yield* current.acquire(before, destination, handoff) };
      }
      if (before.threadMode === "continue" && before.threadId !== null)
        return yield* refuse("This schedule continues a conversation here.");
      const other = yield* inspectPeer(machine, automationId, revision);
      if (other.owner === machine && before.machine === machine) return { automation: before };
      if (other.owner !== self || !other.ticket) return yield* refuse(mismatch);
      const automation =
        before.machine === machine && before.released?.ticket === other.ticket
          ? before
          : yield* current.release(before, machine, other.ticket, revision);
      const handoff = automation.released;
      if (handoff?.revision !== revision) return yield* refuse(mismatch);
      yield* ask(machine, automationId, revision, { _tag: "Acquire", handoff });
      return { automation };
    }).pipe(Effect.mapError(failure)),
  );

  return { assign, follow };
});
