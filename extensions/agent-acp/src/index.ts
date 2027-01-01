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
  input: Provider.RefreshInput,
  output: Schema.Array(Provider.Descriptor),
});

const loadAcp = () => import("./acp.ts");

interface Checked {
  readonly descriptor: Provider.Descriptor;
  readonly offers: Provider.Offered;
}
const NOTHING: Provider.Offered = { skills: [], commands: [] };

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Programs);
    yield* Setting.declare(Enabled);
    yield* Setting.declare(Agents);

    const context = yield* Effect.context<Extension.Services>();
    const folder = (yield* DataDirectory).path;
    const outer = yield* Effect.scope;
    const offered = new Map<
      string,
      {
        readonly key: string;
        readonly scope: Scope.Closeable;
        readonly agent: Chosen;
        readonly descriptor: Provider.Descriptor;
        readonly probed: boolean;
        readonly offers: Provider.Offered;
      }
    >();

    let refreshAll: Effect.Effect<unknown, unknown> = Effect.void;
    const checkAgain = Effect.suspend(() => refreshAll);
    const offer = (
      agent: Chosen,
      descriptor: Provider.Descriptor,
      probed: boolean,
      offers: Provider.Offered = NOTHING,
    ) =>
      Effect.gen(function* () {
        const key = JSON.stringify({ agent, descriptor, offers });
        const current = offered.get(agent.id);
        if (current?.key === key) {
          if (current.probed !== probed) offered.set(agent.id, { ...current, probed });
          return descriptor;
        }
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
        const scope = yield* Scope.fork(outer);
        offered.set(agent.id, { key, scope, agent, descriptor, probed, offers });
        const { updates } = agent;
        yield* ExtensionPoint.contribute(Provider.point, {
          descriptor,
          implementation: {
            adapter: Effect.flatMap(Effect.promise(loadAcp), (acp) =>
              acp.adapterFor(agent, descriptor),
            ),
            offered: () => Effect.succeed(offers),
            ...(agent.on &&
              updates && {
                maintenance: {
                  make: ({ npmCacheDir }) =>
                    Effect.flatMap(
                      Effect.promise(() => import("./maintenance.ts")),
                      (loaded) =>
                        loaded.make({ ...agent, updates }, descriptor.version, npmCacheDir),
                    ),
                  checkAgain,
                },
              }),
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

    const readAgents = Effect.gen(function* () {
      const programs = yield* Setting.get(Programs);
      return chosen(programs, yield* Setting.get(Enabled), yield* Setting.get(Agents)).filter(
        (agent) =>
          !agent.known ||
          Boolean(programs[agent.id]?.trim()) ||
          locate(agent.program) !== undefined,
      );
    }).pipe(Effect.provideContext(context));

    /** Offers each agent that is on and not offered yet, so what needs it waits for its check. */
    const announce = (agents: ReadonlyArray<Chosen>) =>
      Effect.gen(function* () {
        const unseen = agents.filter((agent) => agent.on && !offered.has(agent.id));
        if (unseen.length === 0) return;
        const acp = yield* Effect.promise(loadAcp);
        for (const agent of unseen) {
          const descriptor = {
            ...acp.descriptorFor(agent, undefined),
            reason: `Checking whether ${agent.name} can run.`,
            checking: true,
          };
          yield* offer(agent, descriptor, false);
        }
      });

    const refresher = yield* Provider.makeRefresh({
      read: readAgents,
      signatureOf: (agents) => JSON.stringify(agents),
      run: (agents, mode) =>
        Effect.gen(function* () {
          for (const id of offered.keys()) {
            if (!agents.some((agent) => agent.id === id)) yield* withdraw(id);
          }
          if (agents.length === 0) return [];
          yield* announce(agents);
          const acp = yield* Effect.promise(loadAcp);
          return yield* Effect.forEach(
            agents,
            (agent) => {
              const current = offered.get(agent.id);
              if (
                mode === "changed" &&
                current !== undefined &&
                current.probed &&
                current.agent.on === agent.on &&
                current.agent.program === agent.program
              ) {
                return offer(
                  agent,
                  Provider.withIdentity(current.descriptor, agent),
                  true,
                  current.offers,
                );
              }
              return (
                agent.on
                  ? acp.probe(agent, folder).pipe(
                      Effect.map((provider): Checked => ({
                        descriptor: acp.descriptorFor(agent, provider),
                        offers: Provider.offeredFrom(provider),
                      })),
                      Effect.catchCause(() =>
                        Effect.succeed<Checked>({
                          descriptor: {
                            ...acp.descriptorFor(agent, undefined),
                            reason: `${agent.name} could not be checked.`,
                          },
                          offers: NOTHING,
                        }),
                      ),
                    )
                  : Effect.succeed<Checked>({
                      descriptor: acp.offDescriptor(agent),
                      offers: NOTHING,
                    })
              ).pipe(
                Effect.flatMap(({ descriptor, offers }) => offer(agent, descriptor, true, offers)),
              );
            },
            { concurrency: 4 },
          );
        }).pipe(Effect.provideContext(context)),
    });

    refreshAll = refresher.all;

    yield* announce(yield* readAgents);
    const { started } = yield* Extensions.Extensions;
    yield* Effect.andThen(started, refresher.all).pipe(Effect.ignore, Effect.forkScoped);
    yield* Command.handle(Refresh, (input, caller) =>
      (input.onlyChanged === true ? refresher.changed : refresher.full).pipe(
        Effect.map(Provider.listFor(caller)),
        Effect.mapError((cause) => new Command.Failure({ reason: cause.message })),
      ),
    );
    yield* Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) => item._tag === "Changed" && item.setting.id.startsWith("agent-acp."),
      ),
      Stream.runForEach(() => refresher.changed.pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  }),
});
