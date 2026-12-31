import * as NodeCrypto from "node:crypto";

import { type Caller, linkConnection, localPerson } from "@unblock/contracts/caller";
import { MachineId } from "@unblock/contracts/machine";
import type { Carrier, Key } from "@unblock/extension-threads/moving";
import { Command, type Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Engine from "./engine.ts";
import { Bot, BotId } from "./model.ts";
import { Destination, type Moves } from "./moves.ts";

const Home = Schema.String.annotate({ description: "The bot's machine: its id or link name." });
const BotAt = Schema.Struct({ machine: Home, bot: BotId });
const Empty = Schema.Struct({});

const Move = Command.make("bots.move", {
  title: "Move a bot to another machine",
  description:
    "Takes the bot there with its chat, notes and routines, then removes it from its machine. Answers once it is paused. Repeat the call to go on with a move whose machine is gone.",
  access: "write",
  expose: ["cli"],
  input: Schema.Struct({ ...BotAt.fields, to: Home }),
  output: Schema.Struct({ moveId: Schema.String }),
});
const CancelMove = Command.make("bots.cancelMove", {
  title: "Cancel moving a bot",
  description:
    "Puts the bot back to work where it was, or says that it arrived. Dismisses why the last move failed.",
  access: "write",
  expose: ["cli"],
  input: BotAt,
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literal("cancelled") }),
    Schema.Struct({ state: Schema.Literal("arrived"), machine: Schema.String, bot: Schema.String }),
  ]),
});
const RestoreMove = Command.make("bots.restoreMove", {
  title: "Restore a bot whose move has no answer",
  description:
    "Puts the paused bot back to work with its routines off, once this machine no longer links to where it was going.",
  access: "write",
  expose: ["cli"],
  input: BotAt,
  output: Schema.Struct({ bot: Bot }),
});
const isMachineId = Schema.is(MachineId);
/** Why a machine can't be asked, by a name a person knows. */
export const notLinked = (named: string, label?: string) =>
  label === undefined && !isMachineId(named)
    ? `No machine named ${named} is linked here.`
    : `${label ?? "That machine"} is no longer linked here.`;

export const Whereabouts = Command.make("bots.whereabouts", {
  title: "Find a bot that moved",
  description: "Whether the bot lives here, or which machine it moved to and what it is called.",
  access: "read",
  expose: ["cli", "link"],
  input: Schema.Struct({ bot: BotId }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(["here", "moving", "gone"]) }),
    Schema.Struct({ state: Schema.Literal("moved"), ...Destination.fields }),
  ]),
});
const EndMove = Command.make("bots.endMove", {
  title: "End what a move left on a bot",
  description: "Puts a paused bot back to work here, or dismisses why its last move failed.",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct({ bot: BotId }),
  output: Empty,
});

/** What is read of a bot at its home, which may run another version. */
const Read = Schema.Struct({
  bot: Schema.Struct({ id: BotId, name: Schema.String, moving: Bot.fields.moving }),
});

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const said = Effect.mapError((reason: string) => new Command.Failure({ reason }));
const explained = Effect.mapError(
  (error: { readonly message: string }) => new Command.Failure({ reason: error.message }),
);
const person = (caller: Caller) =>
  localPerson(caller) && caller.thread === undefined
    ? Effect.void
    : refuse("Only a person at this machine moves bots.");
const KERNEL: Caller = { who: "kernel", level: "full-access" };

const keyOf = (source: string, reference: string, moveId: string): Key => ({
  source,
  extension: "bots",
  reference,
  moveId,
});

export const register = Effect.fnUntraced(function* (options: {
  readonly engine: Effect.Effect<Engine.Engine>;
  readonly moves: Effect.Effect<Moves>;
  readonly carrier: Effect.Effect<Carrier | undefined>;
  readonly machine: string;
  readonly links: Machine.Links["Service"];
}) {
  const { machine: here, links } = options;
  const carrier = Effect.flatMap(options.carrier, (found) =>
    found === undefined ? refuse("Threads is off here. Turn it on first.") : Effect.succeed(found),
  );
  const linked = (named: string) =>
    Effect.map(explained(links.list), (all) =>
      all.find((link) => link.machine === named || link.name === named),
    );
  const machineOf = (named: string, label?: string) =>
    named === here
      ? Effect.succeed(here)
      : Effect.flatMap(linked(named), (link) =>
          link === undefined ? refuse(notLinked(named, label)) : Effect.succeed(link.machine),
        );
  const ask = <Input, Output>(
    machine: string,
    command: Command.Command<Input, Output>,
    input: Input,
  ) =>
    links
      .call(machine, { command: command.id, input, caller: KERNEL })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(command.output)), explained);

  const whereaboutsAt = (machine: string, bot: BotId) =>
    machine === here
      ? Effect.flatMap(options.moves, (moves) => moves.whereabouts(bot))
      : ask(machine, Whereabouts, { bot });
  const endAt = (machine: string, bot: BotId) =>
    machine === here
      ? Effect.flatMap(options.moves, (moves) => said(moves.end(bot)))
      : Effect.asVoid(ask(machine, EndMove, { bot }));
  const read = (machine: string, bot: BotId) =>
    machine === here
      ? Effect.flatMap(options.engine, (engine) => explained(engine.find(bot)))
      : links.call(machine, { command: "bots.get", input: { bot }, caller: KERNEL }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Read)),
          Effect.map((answer) => answer.bot),
          explained,
        );

  yield* Command.handle(Move, (input, caller) =>
    Effect.gen(function* () {
      yield* person(caller);
      const source = yield* machineOf(input.machine);
      const bot = yield* read(source, input.bot);
      const known = bot.moving?.to;
      const to = yield* machineOf(input.to, known?.machine === input.to ? known.label : undefined);
      const { start, resume } = yield* carrier;
      if (bot.moving !== undefined) {
        if (bot.moving.to.machine !== to) {
          return yield* refuse(
            `${bot.name} is already moving to ${bot.moving.to.label}. Cancel that first.`,
          );
        }
        const { moveId } = bot.moving;
        yield* said(resume(keyOf(source, bot.id, moveId), to));
        return { moveId };
      }
      const moveId = NodeCrypto.randomBytes(16).toString("hex");
      yield* said(start(keyOf(source, bot.id, moveId), to));
      return { moveId };
    }),
  );

  yield* Command.handle(CancelMove, (input, caller) =>
    Effect.gen(function* () {
      yield* person(caller);
      const source = yield* machineOf(input.machine);
      const where = yield* whereaboutsAt(source, input.bot);
      if (where.state === "moved") {
        return { state: "arrived" as const, machine: where.machine, bot: where.bot };
      }
      if (where.state === "gone") return yield* refuse("There is no such bot there.");
      const { name, moving } = yield* read(source, input.bot);
      const isLinked =
        moving !== undefined &&
        (moving.to.machine === here || (yield* linked(moving.to.machine)) !== undefined);
      if (moving === undefined || (moving.stage === "sending" && !isLinked)) {
        yield* endAt(source, input.bot);
        return { state: "cancelled" as const };
      }
      if (!isLinked) {
        const { label } = moving.to;
        return yield* refuse(
          `${label} is no longer linked here, and it may have taken ${name} in. Link it again to ask, or restore ${name} here.`,
        );
      }
      const key = keyOf(source, input.bot, moving.moveId);
      const outcome = yield* said((yield* carrier).cancel(key, moving.to.machine));
      return outcome._tag === "Arrived"
        ? { state: "arrived" as const, machine: moving.to.machine, bot: outcome.reference }
        : { state: "cancelled" as const };
    }),
  );

  yield* Command.handle(RestoreMove, (input, caller) =>
    Effect.gen(function* () {
      yield* person(caller);
      const source = yield* machineOf(input.machine);
      const { name, moving } = yield* read(source, input.bot);
      if (moving?.stage !== "confirming") {
        return yield* refuse(`${name} waits for no answer. Cancel its move instead.`);
      }
      const { to } = moving;
      if (to.machine === here || (yield* linked(to.machine)) !== undefined) {
        return yield* refuse(
          `${to.label} may have taken ${name} in, and it can still say so. Cancel the move, or unlink ${to.label} here first.`,
        );
      }
      yield* endAt(source, input.bot);
      if (source === here) return { bot: yield* read(here, input.bot) };
      const answer = yield* links
        .call(source, { command: "bots.get", input: { bot: input.bot }, caller: KERNEL })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ bot: Bot }))), explained);
      return { bot: answer.bot };
    }),
  );

  yield* Command.handle(Whereabouts, ({ bot }) =>
    Effect.flatMap(options.moves, (moves) => moves.whereabouts(bot)),
  );
  yield* Command.handle(EndMove, ({ bot }, caller) =>
    linkConnection(caller) && caller.level === "full-access"
      ? Effect.as(endAt(here, bot), {})
      : refuse("Only a machine linked at full access ends a move."),
  );
});
