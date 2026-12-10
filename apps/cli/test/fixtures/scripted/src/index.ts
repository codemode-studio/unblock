import * as Provider from "@ade/extension-threads/Provider";
import { CodexProviderCapabilitiesV2 } from "@ade/orchestration/orchestration-v2/Adapters/CodexAdapterV2";
import * as ScriptedProvider from "@ade/orchestration/host/testing/ScriptedProvider";
import { ProviderDriverKind, ProviderInstanceId } from "@ade/orchestration-contracts";
import { Command, Extension, ExtensionPoint } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

const Turn = Schema.Struct({ turn: Schema.Number });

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
      implementation: { adapter: provider.adapter },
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
        Schema.Struct({
          turn: Schema.Number,
          runId: Schema.String,
          text: Schema.String,
          instructions: Schema.String,
          mcp: Schema.optional(Schema.Struct({ url: Schema.String, authorization: Schema.String })),
        }),
      ),
      () =>
        Effect.map(Queue.take(provider.turns), (turn) => {
          turns.set(turns.size + 1, turn);
          return {
            turn: turns.size,
            runId: turn.input.runId,
            text: turn.input.message.text,
            instructions: turn.instructions,
            ...(turn.mcp === undefined
              ? {}
              : { mcp: { url: turn.mcp.endpoint, authorization: turn.mcp.authorizationHeader } }),
          };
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
