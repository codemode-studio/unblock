import { ExtensionPoint } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Engine from "./engine.ts";
import { type Automation, Packed } from "./model.ts";
import type { Projects } from "./shared.ts";

export interface Bot {
  readonly id: string;
  readonly name: string;
  readonly memoryProjectId?: string | null | undefined;
}
/** A bot that moved here, and what a move changed about it. */
export interface Arrived extends Bot {
  readonly projectId: string;
  readonly moveId: string;
  /** What its chat was called where it lived, and what it is called here. */
  readonly chat?: { readonly from: string; readonly to: string } | undefined;
}

/** What happens to the automations that run a bot as it moves. Each may be asked again. */
export interface Routines {
  /** Stops them, or refuses while one works. */
  readonly stop: (bot: Bot) => Effect.Effect<void, string>;
  /** Puts back those that were stopped, or leaves them off. */
  readonly start: (bot: Bot, isOff: boolean) => Effect.Effect<void, string>;
  readonly pack: (bot: Bot) => Effect.Effect<Schema.Json, string>;
  /** Makes them here, and answers the id each has here by the one it had. */
  readonly take: (
    bot: Arrived,
    packed: Schema.Json,
  ) => Effect.Effect<ReadonlyMap<string, string>, string>;
  /** Removes those that were stopped. */
  readonly remove: (bot: Bot) => Effect.Effect<void, string>;
}
export const routines = ExtensionPoint.make<{ readonly title: string }, Routines>(
  "automations/bot-routines",
);

const All = Schema.toCodecJson(
  Schema.Struct({
    automations: Schema.Array(Packed),
    /** The project of the bot's notes, which it has wherever it lives. */
    own: Schema.optional(Schema.String),
    /** The other projects they name, by id, and the repository of each. */
    repositories: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  }),
);
type All = typeof All.Type;
const encode = Schema.encodeEffect(All);
const decode = Schema.decodeUnknownEffect(All);

type Fields = Readonly<Record<string, Schema.Json>>;
const renamedIn = (value: Schema.Json, rename: (text: string) => string): Schema.Json => {
  if (typeof value === "string") return rename(value);
  if (value === null || typeof value !== "object") return value;
  return isList(value) ? value.map((each) => renamedIn(each, rename)) : renamed(value, rename);
};
const isList = (value: object): value is ReadonlyArray<Schema.Json> => Array.isArray(value);
const renamed = (fields: Fields, rename: (text: string) => string): Fields =>
  Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [name, renamedIn(value, rename)]),
  );

/** `automation` with `rename` applied to each text its triggers and its command go by. */
const rebound = (automation: Automation, rename: (text: string) => string): Automation => {
  const { action } = automation;
  return {
    ...automation,
    triggers: automation.triggers.map(({ id, kind, ...fields }) => ({
      ...renamed(fields, rename),
      id,
      kind,
    })),
    ...(action?.kind === "command" && {
      action: { ...action, input: renamed(action.input, rename) },
    }),
  };
};

const named = (bot: Bot, automations: ReadonlyArray<Packed>, projects: Projects): All => {
  const repositories: Record<string, string | null> = {};
  const note = (text: string) => {
    if (text !== bot.memoryProjectId && projects.all.has(text)) {
      repositories[text] = projects.ids.get(text) ?? null;
    }
    return text;
  };
  for (const { automation } of automations) {
    note(automation.projectId);
    rebound(automation, note);
  }
  return { automations, own: bot.memoryProjectId ?? undefined, repositories };
};

/** Puts them on the projects of this machine. One that needs a project missing here is off. */
const settled = (bot: Arrived, { automations, own, repositories }: All, projects: Projects) => {
  const here = (id: string) =>
    id === own ? bot.projectId : (projects.names.get(repositories[id] ?? "") ?? undefined);
  return automations.map((packed) => {
    let isMissing = false;
    const automation = rebound(packed.automation, (text) => {
      if (text !== own && !Object.hasOwn(repositories, text)) return text;
      const found = here(text);
      isMissing ||= found === undefined;
      return found ?? text;
    });
    const projectId = here(automation.projectId);
    const isItsProjectNeeded = automation.triggers.some(
      ({ kind, project, repository }) =>
        kind === "inbox.item" && project === undefined && repository === undefined,
    );
    isMissing ||= isItsProjectNeeded && projectId === undefined;
    return {
      ...packed,
      automation: {
        ...automation,
        projectId: projectId ?? bot.projectId,
        enabled: automation.enabled && !isMissing,
      },
    };
  });
};

export const offer = (
  engine: Deferred.Deferred<Engine.Engine>,
  projects: Effect.Effect<Projects, { readonly message: string }>,
) => {
  const ask = <A>(use: (ready: Engine.Engine) => Effect.Effect<A, { readonly message: string }>) =>
    Deferred.await(engine).pipe(
      Effect.flatMap(use),
      Effect.mapError(({ message }) => message),
    );
  return ExtensionPoint.offer(routines, {
    descriptor: { title: "Automations" },
    implementation: {
      stop: (bot) => ask((ready) => ready.stopFor(bot)),
      start: (bot, isOff) => ask((ready) => ready.startFor(bot, isOff)),
      pack: (bot) =>
        ask((ready) =>
          Effect.gen(function* () {
            const automations = yield* ready.packFor(bot);
            return yield* encode(named(bot, automations, yield* projects));
          }),
        ),
      take: (bot, packed) =>
        ask((ready) =>
          Effect.gen(function* () {
            const all = yield* decode(packed);
            return yield* ready.takeFor(bot, settled(bot, all, yield* projects));
          }),
        ),
      remove: (bot) => ask((ready) => ready.removeFor(bot)),
    },
  });
};
