import {
  CommandDescriptor,
  CommandFailed,
  CommandId,
  CommandInputInvalid,
} from "@ade/contracts/command";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ExtensionContext } from "./ExtensionContext.ts";
import * as ExtensionPoint from "./ExtensionPoint.ts";

export interface Command<Input, Output> {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
}

export interface Implementation {
  readonly run: (input: unknown) => Effect.Effect<unknown, CommandInputInvalid | CommandFailed>;
}

export const point = ExtensionPoint.make<CommandDescriptor, Implementation>("command");

export class Failure extends Schema.TaggedError<Failure>()("CommandFailure", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export class CommandNotRegistered extends Schema.TaggedError<CommandNotRegistered>()(
  "CommandNotRegistered",
  { id: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Cannot register ${this.id}: ${this.reason}`;
  }
}

export const make = <Input, Output>(
  id: string,
  options: Omit<Command<Input, Output>, "id">,
): Command<Input, Output> => ({ id, ...options });

const jsonSchema = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema);
  return Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions };
};

export const handle = Effect.fnUntraced(function* <Input, Output, R>(
  command: Command<Input, Output>,
  handler: (input: Input) => Effect.Effect<Output, Failure, R>,
) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new CommandNotRegistered({ id: command.id, reason });

  if (!command.id.startsWith(`${extension.id}.`)) {
    return yield* notRegistered(`its id must start with "${extension.id}."`);
  }
  const id = yield* Schema.decodeUnknownEffect(CommandId)(command.id).pipe(
    Effect.mapError(() => notRegistered("its id must look like extension.name")),
  );
  const existing = yield* ExtensionPoint.contributions(point);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a command with this id is already registered");
  }

  const services = yield* Effect.context<R>();
  const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(command.input));
  const encodeOutput = Schema.encodeUnknownEffect(Schema.toCodecJson(command.output));

  yield* ExtensionPoint.contribute(point, {
    descriptor: {
      id,
      extensionId: extension.id,
      title: command.title,
      ...(command.description === undefined ? {} : { description: command.description }),
      input: jsonSchema(command.input),
      output: jsonSchema(command.output),
    },
    implementation: {
      run: (input) =>
        decodeInput(input).pipe(
          Effect.mapError((error) => new CommandInputInvalid({ id, issue: error.message })),
          Effect.flatMap((decoded) =>
            handler(decoded).pipe(
              Effect.flatMap((output) => Effect.orDie(encodeOutput(output))),
              Effect.provideContext(services),
              Effect.catchTag("CommandFailure", (failure) =>
                Effect.fail(new CommandFailed({ id, reason: failure.reason })),
              ),
              Effect.catchDefect((defect) =>
                Effect.fail(new CommandFailed({ id, reason: `it crashed: ${String(defect)}` })),
              ),
            ),
          ),
        ),
    },
  });
});
