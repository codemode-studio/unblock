import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import { Worker } from "node:worker_threads";

import { type Caller, linkConnection } from "@unblock/contracts/caller";
import {
  Collection,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Store,
  Stream,
} from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as History from "./history.ts";
import { Period, PERIODS, Read } from "./model.ts";
import * as Saved from "./saved.ts";
import type { Scan, ScanInput } from "./scan.ts";

const FRESH_MS = 60 * 1000;

const Answers = Collection.make("answers", {
  schema: Schema.Struct({ agent: Schema.String, allowed: Schema.Boolean }),
  key: "agent",
});

const Agents = Schema.Struct({
  /** The zone days are counted in, unless `usage.read` is given another. */
  timeZone: Schema.String,
  agents: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      folders: Schema.Array(Schema.String),
      /** Missing until a person answers. */
      allowed: Schema.optional(Schema.Boolean),
    }),
  ),
});

const AgentsStream = Stream.make("usage.agents", {
  title: "Agents with a history",
  description:
    "The agents that saved sessions on this machine, where, and whether a person lets Unblock count them.",
  access: "read",
  input: Schema.Struct({}),
  item: Agents,
});

const ReadUsage = Command.make("usage.read", {
  title: "Read usage",
  description:
    "Tokens and API-price cost by hour or day, agent and model, from the sessions the agents on this machine saved. Counts only the agents a person allowed.",
  access: "read",
  expose: ["cli", "agent"],
  input: Schema.Struct({
    period: Period,
    timeZone: Schema.optional(Schema.NonEmptyString),
    fresh: Schema.optional(
      Schema.Boolean.annotate({ description: "Read the files again, however recent the last." }),
    ),
  }),
  output: Read,
});

const Allow = Command.make("usage.allow", {
  title: "Count an agent's history",
  description:
    "Lets Unblock read the sessions these agents saved on this machine, or stops it and deletes what it read. Only a person can.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    agents: Schema.Array(Schema.NonEmptyString),
    allowed: Schema.Boolean,
  }),
  output: Schema.Struct({}),
});

const mayAnswer = (caller: Caller) =>
  caller.level === "full-access" &&
  caller.thread === undefined &&
  (linkConnection(caller) ||
    (caller.origin === undefined && (caller.who ?? "person") === "person"));

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const isZone = (timeZone: string) => {
  try {
    return Intl.DateTimeFormat("en", { timeZone }) !== undefined;
  } catch {
    return false;
  }
};

const shortened = (folder: string) => {
  const home = NodeOS.homedir();
  return folder === home || folder.startsWith(`${home}/`)
    ? `~${folder.slice(home.length)}`
    : folder;
};

/** Away from the kernel's own thread, which a long history would hold up. */
const scanApart = (input: ScanInput) =>
  Effect.callback<Scan, Command.Failure>((resume) => {
    const worker = new Worker(new URL("./scan-worker.ts", import.meta.url), { workerData: input });
    const failed = (reason: string) =>
      resume(
        Effect.fail(
          new Command.Failure({ reason: `The agents' history could not be read: ${reason}` }),
        ),
      );
    worker.once("message", (scan: Scan) => resume(Effect.succeed(scan)));
    worker.once("error", (error) => failed(error.message));
    worker.once("exit", (code) => failed(`the reader stopped with code ${code}.`));
    return Effect.promise(() => worker.terminate());
  });

/** Two agents on the same folder have one history, which counts for the first. */
const owned = (
  contributions: ReadonlyArray<ExtensionPoint.Listed<History.Descriptor>>,
): ReadonlyArray<History.Descriptor> => {
  const taken = new Set<string>();
  return contributions.map(({ descriptor }) => {
    const folders = descriptor.folders.filter((folder) => !taken.has(folder));
    for (const folder of folders) taken.add(folder);
    return { ...descriptor, folders };
  });
};

const found = (agents: ReadonlyArray<History.Descriptor>) =>
  Effect.promise(async () => {
    const all = await Promise.all(
      agents.map(async (agent) => {
        const there = await Promise.all(
          agent.folders.map((folder) =>
            NodeFS.stat(folder).then(
              (stat) => stat.isDirectory(),
              () => false,
            ),
          ),
        );
        return { ...agent, folders: agent.folders.filter((_, index) => there[index]) };
      }),
    );
    return all.filter(({ folders }) => folders.length > 0);
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    const { path: saved } = yield* DataDirectory;
    const answers = yield* Store.collection(Answers);
    const context = yield* Effect.context<Extension.Services>();
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    let last: { readonly key: string; readonly at: number; readonly scan: Scan } | undefined;

    const offered = ExtensionPoint.descriptors(History.point).pipe(
      Effect.map(owned),
      Effect.provideContext(context),
    );
    const counted = Effect.gen(function* () {
      const yes = new Set(
        (yield* answers.query()).filter((answer) => answer.allowed).map(({ agent }) => agent),
      );
      return (yield* offered).filter(({ agent }) => yes.has(agent));
    }).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message })));

    const listed = Effect.gen(function* () {
      const answered = new Map(
        (yield* answers.query()).map(({ agent, allowed }) => [agent, allowed]),
      );
      return {
        timeZone: localZone(),
        agents: (yield* found(yield* offered)).map(({ agent, folders }) => {
          const answer = answered.get(agent);
          return {
            agent,
            folders: folders.map(shortened),
            ...(answer === undefined ? {} : { allowed: answer }),
          };
        }),
      };
    });

    yield* Stream.handle(AgentsStream, () =>
      EffectStream.merge(
        ExtensionPoint.watch(History.point).pipe(EffectStream.provideContext(context)),
        answers.watch({ changesOnly: true }),
      ).pipe(
        EffectStream.debounce("20 millis"),
        EffectStream.mapEffect(() => listed),
        EffectStream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, sequence]) => ({ sequence: sequence + 1, item })),
      ),
    );

    const read = (timeZone: string, askedAt: number, fresh: boolean) =>
      Effect.gen(function* () {
        const agents = yield* counted;
        const key = JSON.stringify([timeZone, agents]);
        const since = fresh ? askedAt : askedAt - FRESH_MS;
        if (last?.key === key && last.at >= since) return last;
        const now = yield* Clock.currentTimeMillis;
        const scan = yield* scanApart({ agents, saved, timeZone, now });
        last = { key, at: now, scan };
        return last;
      }).pipe(lock.withPermit);

    yield* Command.handle(ReadUsage, ({ period, timeZone = localZone(), fresh = false }) =>
      Effect.gen(function* () {
        if (!isZone(timeZone)) {
          return yield* new Command.Failure({
            reason: `${timeZone} is not a time zone. Use a name such as Europe/Lisbon.`,
          });
        }
        const askedAt = yield* Clock.currentTimeMillis;
        const { at, scan } = yield* read(timeZone, askedAt, fresh).pipe(
          Effect.forkIn(outer),
          Effect.flatMap(Fiber.join),
        );
        const { starts, rows } =
          period === "24h"
            ? scan.hours
            : {
                starts: scan.days.starts.slice(-PERIODS[period]),
                rows: scan.days.rows,
              };
        const first = starts[0] ?? "";
        return {
          readAt: at,
          starts,
          rows: rows.filter((row) => row.at >= first),
          agents: scan.agents,
          ...(scan.pricesAt === undefined ? {} : { pricesAt: scan.pricesAt }),
        };
      }),
    );

    yield* Command.handle(Allow, ({ agents, allowed }, caller) =>
      Effect.gen(function* () {
        if (!mayAnswer(caller)) {
          return yield* new Command.Failure({
            reason: "Only a person with full access can say whether an agent's history is counted.",
          });
        }
        const known = new Set((yield* offered).map(({ agent }) => agent));
        const unknown = agents.find((agent) => !known.has(agent));
        if (unknown !== undefined) {
          return yield* new Command.Failure({
            reason: `${unknown} saves no history Unblock can read.`,
          });
        }
        yield* Effect.forEach(agents, (agent) => answers.put({ agent, allowed })).pipe(
          Effect.mapError((error) => new Command.Failure({ reason: error.message })),
        );
        if (!allowed) {
          last = undefined;
          yield* Effect.promise(() =>
            Promise.all(
              agents.map((agent) => NodeFS.rm(Saved.pathOf(saved, agent), { force: true })),
            ),
          ).pipe(lock.withPermit);
        }
        return {};
      }),
    );
  }),
});
