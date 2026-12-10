import * as Provider from "@ade/extension-threads/Provider";
import { CodexProviderCapabilitiesV2 } from "@ade/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import * as ScriptedProvider from "@ade/orchestration/host/testing/ScriptedProvider";
import { ProviderDriverKind, ProviderInstanceId } from "@ade/orchestration-contracts";
import { Command, Extension, ExtensionPoint } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const Turn = Schema.Struct({ turn: Schema.Number });

type Adapter = ScriptedProvider.ScriptedProvider["adapter"];
type AdapterEvent = Stream.Success<Effect.Success<ReturnType<Adapter["openSession"]>>["events"]>;

/**
 * Keeps each item's position and start time from its first update, as a
 * real agent does, so its later text arrives as deltas on `threads.thread`.
 */
const firstSeen = <A>() => {
  const seen = new Map<string, A>();
  return (key: string, value: A) => {
    const earlier = seen.get(key);
    if (earlier !== undefined) return earlier;
    seen.set(key, value);
    return value;
  };
};

const steady = (adapter: Adapter): Adapter => ({
  ...adapter,
  openSession: (input) =>
    Effect.map(adapter.openSession(input), (session) => {
      const messages = firstSeen<Extract<AdapterEvent, { type: "message.updated" }>["message"]>();
      const items = firstSeen<Extract<AdapterEvent, { type: "turn_item.updated" }>["turnItem"]>();
      const nodes = firstSeen<Extract<AdapterEvent, { type: "node.updated" }>["node"]>();
      return {
        ...session,
        events: Stream.map(session.events, (event): AdapterEvent => {
          switch (event.type) {
            case "message.updated": {
              const { createdAt } = messages(event.message.id, event.message);
              return { ...event, message: { ...event.message, createdAt } };
            }
            case "turn_item.updated": {
              const { ordinal, startedAt } = items(event.turnItem.id, event.turnItem);
              return { ...event, turnItem: { ...event.turnItem, ordinal, startedAt } };
            }
            case "node.updated": {
              const { startedAt } = nodes(event.node.id, event.node);
              return { ...event, node: { ...event.node, startedAt } };
            }
            default:
              return event;
          }
        }),
      };
    }),
});

const command = <I, O>(
  name: string,
  input: Schema.Codec<I, unknown>,
  output: Schema.Codec<O, unknown>,
) =>
  Command.make(`scripted.${name}`, { title: name, access: "read", expose: ["cli"], input, output });

export default Extension.make({
  activate: Effect.gen(function* () {
    const id = ProviderInstanceId.make("scripted");
    const driver = ProviderDriverKind.make("scripted");
    const provider = yield* ScriptedProvider.make({
      instanceId: id,
      driver,
      capabilities: CodexProviderCapabilitiesV2,
    });
    yield* ExtensionPoint.contribute(Provider.point, {
      descriptor: {
        id,
        name: "Scripted agent",
        driver,
        capabilities: CodexProviderCapabilitiesV2,
        available: true,
      },
      implementation: { adapter: steady(provider.adapter) },
    });

    const turns = new Map<number, ScriptedProvider.ScriptedTurn>();
    const turnOf = ({ turn }: { readonly turn: number }) => {
      const found = turns.get(turn);
      return found === undefined
        ? Effect.fail(new Command.Failure({ reason: `No turn ${turn}.` }))
        : Effect.succeed(found);
    };

    yield* Command.handle(
      command(
        "next-turn",
        Schema.Struct({}),
        Schema.Struct({ turn: Schema.Number, runId: Schema.String, text: Schema.String }),
      ),
      () =>
        Effect.map(Queue.take(provider.turns), (turn) => {
          turns.set(turns.size + 1, turn);
          return { turn: turns.size, runId: turn.input.runId, text: turn.input.message.text };
        }),
    );
    yield* Command.handle(
      command(
        "text",
        Schema.Struct({
          ...Turn.fields,
          itemId: Schema.String,
          text: Schema.String,
          completed: Schema.Boolean,
        }),
        Schema.Struct({}),
      ),
      (input) =>
        Effect.flatMap(turnOf(input), (turn) => turn.assistantText(input)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "tool",
        Schema.Struct({
          ...Turn.fields,
          itemId: Schema.String,
          command: Schema.String,
          output: Schema.optionalKey(Schema.String),
          completed: Schema.Boolean,
        }),
        Schema.Struct({}),
      ),
      (input) => Effect.flatMap(turnOf(input), (turn) => turn.command(input)).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "approval",
        Schema.Struct({ ...Turn.fields, nativeId: Schema.String }),
        Schema.Struct({ requestId: Schema.String }),
      ),
      (input) =>
        Effect.flatMap(turnOf(input), (turn) => turn.requestApproval(input.nativeId)).pipe(
          Effect.map((requestId) => ({ requestId })),
        ),
    );
    yield* Command.handle(command("complete", Turn, Schema.Struct({})), (input) =>
      Effect.flatMap(turnOf(input), (turn) => turn.complete).pipe(Effect.as({})),
    );
    yield* Command.handle(
      command(
        "next-steer",
        Schema.Struct({}),
        Schema.Struct({ runId: Schema.String, text: Schema.String }),
      ),
      () =>
        Effect.map(Queue.take(provider.steers), (steer) => ({
          runId: steer.runId,
          text: steer.message.text,
        })),
    );
    yield* Command.handle(
      command(
        "next-response",
        Schema.Struct({}),
        Schema.Struct({ requestId: Schema.String, decision: Schema.optional(Schema.String) }),
      ),
      () =>
        Effect.map(Queue.take(provider.responses), (response) => ({
          requestId: response.requestId,
          ...(response.decision === undefined ? {} : { decision: response.decision }),
        })),
    );
  }),
});
