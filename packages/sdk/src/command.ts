import type { Caller } from "@unblock/contracts/caller";
import {
  CommandAccess,
  type CommandDescriptor,
  CommandExposure,
  CommandFailed,
  CommandId,
  CommandInputInvalid,
} from "@unblock/contracts/command";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { ExtensionContext } from "./extension-context.ts";
import { crashed } from "./crash.ts";
import * as ExtensionPoint from "./extension-point.ts";
import { jsonSchema } from "./json-schema.ts";

export interface Command<Input, Output> {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly access: CommandAccess;
  readonly expose: ReadonlyArray<CommandExposure>;
  /**
   * The handler checks `caller.origin` itself. A fenced caller (one from a
   * link below full access) reaches only commands and streams that say this.
   */
  readonly acceptsLinks?: boolean | undefined;
  /**
   * An automation's command action may run it: running it unattended, on a
   * schedule and again and again, is the point and is safe. Every other command
   * is refused to an automation's action.
   */
  readonly acceptsAutomations?: boolean | undefined;
  /**
   * An agent that can't search tools itself gets this command in its tool list
   * up front and finds every other one exposed to agents with `searchTools`, so
   * mark only what a thread's agent needs in nearly every thread.
   */
  readonly listedToAgents?: boolean | undefined;
}

export interface Implementation {
  readonly run: (
    input: unknown,
    caller: Caller,
  ) => Effect.Effect<unknown, CommandInputInvalid | CommandFailed>;
}

export const point = ExtensionPoint.make<CommandDescriptor, Implementation>("command");

/** The MCP tool a command exposed to agents is served as: its id with each `.` as `_`. */
export const toolName = (id: string) => id.replaceAll(".", "_");

/** The MCP tools of the commands exposed to agents that a caller with read-only access may run. */
export const readOnlyTools = Effect.map(ExtensionPoint.descriptors(point), (all) =>
  all.flatMap(({ descriptor }) =>
    descriptor.access === "read" && descriptor.expose.includes("agent")
      ? [toolName(descriptor.id)]
      : [],
  ),
);

export class Failure extends Schema.TaggedError<Failure>()("CommandFailure", {
  reason: Schema.String,
  /** The work went to another machine and its answer was lost, so it may have run there. */
  mayHaveRun: Schema.optional(Schema.Literal(true)),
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

const isAccess = Schema.is(CommandAccess);
const isExposure = Schema.is(Schema.Array(CommandExposure));

export const handle = Effect.fnUntraced(function* <Input, Output, R>(
  command: Command<Input, Output>,
  handler: (input: Input, caller: Caller) => Effect.Effect<Output, Failure, R>,
) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new CommandNotRegistered({ id: command.id, reason });

  if (!command.id.startsWith(`${extension.id}.`)) {
    return yield* notRegistered(`its id must start with "${extension.id}."`);
  }
  const id = yield* Schema.decodeUnknownEffect(CommandId)(command.id).pipe(
    Effect.mapError(() => notRegistered("its id must look like extension.name")),
  );
  if (!isAccess(command.access)) {
    return yield* notRegistered(`its access must be one of ${CommandAccess.literals.join(", ")}`);
  }
  if (!isExposure(command.expose)) {
    return yield* notRegistered(
      `its expose must list some of ${CommandExposure.literals.join(", ")}`,
    );
  }
  const takesObject = SchemaAST.isObjects(SchemaAST.toEncoded(command.input.ast));
  if (command.expose.includes("agent") || command.expose.includes("link")) {
    if (!takesObject) {
      return yield* notRegistered(
        "a command exposed to agents or links must take an object as input",
      );
    }
    if (id.length > 64) {
      return yield* notRegistered(
        "a command exposed to agents or links needs an id of 64 characters or less",
      );
    }
  }
  const existing = yield* ExtensionPoint.descriptors(point);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a command with this id is already registered");
  }

  const services = yield* Effect.context<R>();
  let decodeInput: ((input: unknown) => Input) | undefined;
  let encodeOutput: ((output: Output) => unknown) | undefined;
  let cachedInputSchema: unknown;
  let hasInputSchema = false;
  let cachedOutputSchema: unknown;
  let hasOutputSchema = false;

  const descriptor: CommandDescriptor = {
    id,
    extensionId: extension.id,
    title: command.title,
    ...(command.description === undefined ? {} : { description: command.description }),
    get input() {
      if (!hasInputSchema) {
        const schema = jsonSchema(command.input);
        cachedInputSchema = takesObject ? { type: "object", ...schema } : schema;
        hasInputSchema = true;
      }
      return cachedInputSchema;
    },
    get output() {
      if (!hasOutputSchema) {
        cachedOutputSchema = jsonSchema(command.output);
        hasOutputSchema = true;
      }
      return cachedOutputSchema;
    },
    access: command.access,
    expose: command.expose,
    ...(command.acceptsLinks === true ? { acceptsLinks: true } : {}),
    ...(command.acceptsAutomations === true ? { acceptsAutomations: true } : {}),
    ...(command.listedToAgents === true && command.expose.includes("agent")
      ? { listedToAgents: true }
      : {}),
  };

  yield* ExtensionPoint.contribute(point, {
    descriptor,
    implementation: {
      run: (input, caller) =>
        Effect.suspend((): Effect.Effect<unknown, CommandInputInvalid | CommandFailed> => {
          let decoded: Input;
          try {
            decodeInput ??= Schema.decodeUnknownSync(Schema.toCodecJson(command.input));
            decoded = decodeInput(input);
          } catch (error) {
            return Effect.fail(
              new CommandInputInvalid({
                id,
                issue: error instanceof Error ? error.message : String(error),
              }),
            );
          }
          return Effect.suspend(() => handler(decoded, caller)).pipe(
            Effect.map((output) => {
              encodeOutput ??= Schema.encodeUnknownSync(Schema.toCodecJson(command.output));
              return encodeOutput(output);
            }),
            Effect.provideContext(services),
            Effect.catchTag("CommandFailure", (failure) =>
              Effect.fail(
                new CommandFailed({
                  id,
                  reason: failure.reason,
                  ...(failure.mayHaveRun === undefined ? {} : { mayHaveRun: true }),
                }),
              ),
            ),
            Effect.catchDefect((defect) =>
              Effect.fail(new CommandFailed({ id, reason: crashed(id, defect) })),
            ),
          );
        }),
    },
  });
});
