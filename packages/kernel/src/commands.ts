import {
  type AccessLevel,
  type Caller,
  fenced,
  LINK_FENCED_MOST,
  linkConnection,
  rank,
} from "@unblock/contracts/caller";
import {
  type CommandAccess,
  type CommandDescriptor,
  type CommandExposure,
  type CommandFailed,
  CommandFenced,
  type CommandInputInvalid,
  CommandNotAllowed,
  CommandNotExposed,
  CommandNotFound,
  levelNeeded,
  LinkGone,
} from "@unblock/contracts/command";
import { Command, Registry } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";

import { Devices } from "./devices.ts";

export { rank };

export const needs = levelNeeded;

const lower = (a: AccessLevel, b: AccessLevel) => (rank(a) < rank(b) ? a : b);

/**
 * `caller` as it stands now: one that came through a link is held to the link
 * device's current level, below full access to `LINK_FENCED_MOST`, and is gone
 * once that device is.
 */
export const capped = Effect.fnUntraced(function* (
  linkLevelOf: Devices["Service"]["linkLevelOf"],
  caller: Caller,
) {
  if (caller.origin === undefined) return caller;
  const linked = yield* linkLevelOf(caller.origin.link);
  if (linked === undefined) return yield* new LinkGone({ link: caller.origin.label });
  const level = lower(linked, caller.level);
  const most = level === "full-access" ? level : lower(level, LINK_FENCED_MOST);
  return most === caller.level ? caller : { ...caller, level: most };
});

/**
 * What `sent` may see of `all` at its link's level now: a fenced caller sees
 * only what accepts links and its level reaches, and one whose link is gone
 * sees nothing. `command.list` and `stream.list` both list through it.
 */
export const listedFor = <
  D extends { readonly access: CommandAccess; readonly acceptsLinks?: boolean | undefined },
>(
  linkLevelOf: Devices["Service"]["linkLevelOf"],
  sent: Caller,
  all: Effect.Effect<ReadonlyArray<D>>,
) =>
  capped(linkLevelOf, sent).pipe(
    Effect.flatMap((caller) =>
      fenced(caller)
        ? Effect.map(all, (each) =>
            each.filter(
              (descriptor) =>
                descriptor.acceptsLinks === true &&
                rank(caller.level) >= rank(needs[descriptor.access]),
            ),
          )
        : all,
    ),
    Effect.catchTag("LinkGone", () => Effect.succeed([])),
  );

const linkOnly = (expose: ReadonlyArray<CommandExposure>) =>
  expose.includes("link") && expose.every((each) => each === "link");

/** Whether `caller` may reach a command exposed to `expose`, or the refusal if not. */
const exposureRefusal = (id: string, caller: Caller, expose: ReadonlyArray<CommandExposure>) => {
  if (linkConnection(caller) && expose.includes("link")) return undefined;
  if (linkOnly(expose)) return new CommandNotExposed({ id, only: "link" });
  if (caller.who === "agent" && !expose.includes("agent")) return new CommandNotExposed({ id });
  return undefined;
};

/** Who a log line is about: never what they sent or got back. */
const callerAnnotations = (caller: Caller) => ({
  caller: caller.who ?? "person",
  level: caller.level,
  ...(caller.thread === undefined ? {} : { thread: caller.thread }),
  ...(caller.device === undefined ? {} : { device: caller.device }),
  ...(caller.origin === undefined ? {} : { link: caller.origin.link.slice(0, 16) }),
});

const outcomeOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isSuccess(exit)
    ? "ok"
    : exit.cause.reasons.every((reason) => reason._tag === "Interrupt")
      ? "interrupted"
      : (exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ?? "defect");

/** Logs a command's start and end at debug level, with its id, caller, outcome and duration. */
const logged = <A, E extends { readonly _tag: string }, R>(
  id: string,
  caller: Caller,
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.withFiber((fiber) => {
    const level = fiber.getRef(References.MinimumLogLevel);
    if (level !== "Debug" && level !== "Trace" && level !== "All") return self;
    return Effect.gen(function* () {
      yield* Effect.logDebug("Command started");
      const start = yield* Clock.currentTimeMillis;
      return yield* Effect.onExit(self, (exit) =>
        Effect.flatMap(Clock.currentTimeMillis, (end) =>
          Effect.logDebug("Command ended").pipe(
            Effect.annotateLogs({ outcome: outcomeOf(exit), durationMs: end - start }),
          ),
        ),
      );
    }).pipe(Effect.annotateLogs({ command: id, ...callerAnnotations(caller) }));
  });

export class Commands extends Context.Service<
  Commands,
  {
    readonly list: Effect.Effect<ReadonlyArray<CommandDescriptor>>;
    /**
     * The commands `caller` may reach at all, at its link's level now: work from a link sees only
     * those exposed to it, a fenced caller only those that also accept links and its level reaches,
     * and one whose link is gone sees none.
     */
    readonly listFor: (caller: Caller) => Effect.Effect<ReadonlyArray<CommandDescriptor>>;
    readonly invoke: (
      id: string,
      input: unknown,
      caller: Caller,
    ) => Effect.Effect<
      unknown,
      | CommandNotFound
      | CommandInputInvalid
      | CommandNotAllowed
      | CommandNotExposed
      | CommandFailed
      | CommandFenced
      | LinkGone
    >;
  }
>()("unblock/kernel/Commands") {}

export const layer = Layer.effect(
  Commands,
  Effect.gen(function* () {
    const registry = yield* Registry;
    const devices = yield* Devices;
    const contributions = registry.contributions(Command.point);

    type CommandContribution = Effect.Success<typeof contributions>[number];
    let cachedSource: ReadonlyArray<CommandContribution> | undefined;
    let cachedById = new Map<string, CommandContribution>();
    let cachedDescriptors: ReadonlyArray<CommandDescriptor> = [];
    let cachedNonLink: ReadonlyArray<CommandDescriptor> = [];

    const indexOf = (all: ReadonlyArray<CommandContribution>) => {
      if (all !== cachedSource) {
        cachedSource = all;
        const map = new Map<string, CommandContribution>();
        const descriptors: Array<CommandDescriptor> = [];
        const nonLink: Array<CommandDescriptor> = [];
        for (let i = 0; i < all.length; i++) {
          const entry = all[i]!;
          map.set(entry.descriptor.id, entry);
          descriptors.push(entry.descriptor);
          if (!linkOnly(entry.descriptor.expose)) nonLink.push(entry.descriptor);
        }
        cachedById = map;
        cachedDescriptors = descriptors;
        cachedNonLink = nonLink;
      }
      return { byId: cachedById, descriptors: cachedDescriptors, nonLink: cachedNonLink };
    };

    const invoke = Effect.fnUntraced(function* (id: string, input: unknown, sent: Caller) {
      const caller = sent.origin === undefined ? sent : yield* capped(devices.linkLevelOf, sent);
      const command = indexOf(yield* contributions).byId.get(id);
      if (command === undefined) return yield* new CommandNotFound({ id });
      const refusal = exposureRefusal(id, caller, command.descriptor.expose);
      if (refusal !== undefined) return yield* refusal;
      const needed = needs[command.descriptor.access];
      if (rank(caller.level) < rank(needed)) {
        return yield* new CommandNotAllowed({ id, level: caller.level, needs: needed });
      }
      if (fenced(caller) && command.descriptor.acceptsLinks !== true) {
        return yield* new CommandFenced({ id, link: caller.origin.label });
      }
      return yield* command.implementation.run(input, caller);
    });

    const list = Effect.map(contributions, (all) => indexOf(all).descriptors);

    return Commands.of({
      list,
      listFor: (sent) =>
        sent.origin === undefined
          ? Effect.map(contributions, (all) => {
              const idx = indexOf(all);
              return linkConnection(sent) ? idx.descriptors : idx.nonLink;
            })
          : listedFor(devices.linkLevelOf, sent, list).pipe(
              Effect.map((all) =>
                all.filter(({ id, expose }) => exposureRefusal(id, sent, expose) === undefined),
              ),
            ),
      invoke: (id, input, caller) => logged(id, caller, invoke(id, input, caller)),
    });
  }),
);
