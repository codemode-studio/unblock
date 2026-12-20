import * as Provider from "@unblock/extension-threads/provider";
import {
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Extensions,
  Setting,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { type Chosen, chosen, Custom, KNOWN, locate } from "./agents.ts";

const Programs = Setting.make("agent-acp.programs", {
  title: "ACP agent programs",
  description: `Each known agent's program path, by its id (${KNOWN.map((agent) => agent.id).join(", ")}), when it is not on PATH.`,
  schema: Schema.Record(Schema.String, Schema.String),
  default: {},
  ui: {
    page: "providers",
    sectionKey: "section.acp",
    sectionOrder: 30,
    order: 20,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.programs.label",
    control: "string-record",
    emptyLabelKey: "setting.programs.empty",
    countKey: "setting.programs.count",
  },
});

const Enabled = Setting.make("agent-acp.enabled", {
  title: "ACP agents turned on",
  description: `The known agents Unblock may start, by id (${KNOWN.map((agent) => agent.id).join(", ")}). Unblock starts no agent's program until it is on; your own agents in agent-acp.agents are always on.`,
  schema: Schema.Array(Schema.String),
  default: [],
  ui: {
    page: "providers",
    sectionKey: "section.acp",
    sectionOrder: 30,
    order: 10,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.enabled.label",
    hintKey: "setting.enabled.hint",
    control: "string-list",
    emptyLabelKey: "setting.enabled.empty",
    countKey: "setting.enabled.count",
  },
});

const Agents = Setting.make("agent-acp.agents", {
  title: "Your ACP agents",
  description:
    "Agents that speak ACP, each with an id, a name, its program and its arguments. One with a known agent's id replaces it.",
  schema: Custom,
  default: [],
  ui: {
    page: "providers",
    sectionKey: "section.acp",
    sectionOrder: 30,
    order: 30,
    scopes: ["user", "space", "machine"],
    labelKey: "setting.agents.label",
    control: "json",
    emptyLabelKey: "setting.agents.empty",
    countKey: "setting.agents.count",
  },
});

const Refresh = Command.make("agent-acp.refresh", {
  title: "Check ACP agents again",
  description:
    "Looks for each ACP agent's program again, checks the sign-in of those turned on, and offers those that can run to threads.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: Schema.Array(Provider.Descriptor),
});

const loadAcp = () => import("./acp.ts");

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Programs);
    yield* Setting.declare(Enabled);
    yield* Setting.declare(Agents);

    const context = yield* Effect.context<Extension.Services>();
    const folder = (yield* DataDirectory).path;
    const outer = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const offered = new Map<string, { readonly key: string; readonly scope: Scope.Closeable }>();

    const offer = (agent: Chosen, descriptor: Provider.Descriptor) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ agent, descriptor });
        const current = offered.get(agent.id);
        if (current?.key === key) return descriptor;
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        const scope = yield* Scope.fork(outer);
        offered.set(agent.id, { key, scope });
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: Effect.flatMap(Effect.promise(loadAcp), (acp) =>
              acp.adapterFor(agent, descriptor),
            ),
          },
        }).pipe(Scope.provide(scope));
        return descriptor;
      });

    const withdraw = (id: string) =>
      Effect.gen(function* () {
        const current = offered.get(id);
        if (current === undefined) return;
        offered.delete(id);
        yield* Scope.close(current.scope, Exit.void);
      });

    const refresh = Effect.gen(function* () {
      const programs = yield* Setting.get(Programs);
      const agents = chosen(
        programs,
        yield* Setting.get(Enabled),
        yield* Setting.get(Agents),
      ).filter(
        (agent) =>
          !agent.known ||
          Boolean(programs[agent.id]?.trim()) ||
          locate(agent.program) !== undefined,
      );
      for (const id of offered.keys()) {
        if (!agents.some((agent) => agent.id === id)) yield* withdraw(id);
      }
      if (agents.length === 0) return [];
      const acp = yield* Effect.promise(loadAcp);
      return yield* Effect.forEach(
        agents,
        (agent) =>
          (agent.on
            ? acp.probe(agent, folder).pipe(
                Effect.map((provider) => acp.descriptorFor(agent, provider)),
                Effect.catchCause(() =>
                  Effect.succeed({
                    ...acp.descriptorFor(agent, undefined),
                    reason: `${agent.name} could not be checked.`,
                  }),
                ),
              )
            : Effect.succeed(acp.offDescriptor(agent))
          ).pipe(Effect.flatMap((descriptor) => offer(agent, descriptor))),
        { concurrency: 4 },
      );
    }).pipe(Semaphore.withPermit(lock), Effect.provideContext(context));

    const { started } = yield* Extensions.Extensions;
    yield* Effect.andThen(started, refresh).pipe(Effect.ignore, Effect.forkScoped);
    yield* Command.handle(Refresh, (_, caller) =>
      refresh.pipe(
        Effect.map(Provider.listFor(caller)),
        Effect.mapError((cause) => new Command.Failure({ reason: cause.message })),
      ),
    );
    yield* Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-acp."),
      ),
      Stream.runForEach(() => refresh.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
