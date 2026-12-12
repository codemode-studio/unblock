// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/runOutput.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { parseGoalCommand } from "@unblock/orchestration-contracts";
import { splitsSurrogatePair } from "@unblock/orchestration-shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

type OutputSchema = Readonly<Record<string, Schema.Json>>;

// A schema built from JSON Schema needs no services, which its `Schema.Top` type cannot say.
// It is run once, since a `$ref` cycle compiles and then overflows the stack on every value.
const compile = (schema: OutputSchema) =>
  Result.try(() => {
    const compiled = SchemaRepresentation.fromJsonSchemaDocument(
      JsonSchema.fromSchemaDraft2020_12(schema),
    ) as Schema.Codec<unknown>;
    Schema.decodeUnknownExit(compiled)(null);
    return compiled;
  });

const PATTERNS_REFUSED = "Patterns may block validation";

const unusable = (cause: unknown) =>
  cause instanceof Error && cause.message.startsWith(PATTERNS_REFUSED)
    ? "The output schema is not usable: `pattern` is not supported, since a pattern can make checking a result hang."
    : "The output schema is not a usable JSON Schema.";

// The schema travels with the run to every client, and into the prompt of every turn that owes it.
const MAX_SCHEMA_CHARS = 32_000;

/** Why a declared output schema cannot be used, or null when it can. */
const outputSchemaProblem = (schema: OutputSchema): string | null => {
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) {
    return `The output schema is larger than ${MAX_SCHEMA_CHARS} characters.`;
  }
  const compiled = compile(schema);
  return Result.isFailure(compiled) ? unusable(compiled.failure) : null;
};

/** Whether a message is a command its provider runs itself, which takes no appended instructions. */
export const isProviderCommand = (message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): boolean =>
  (message.attachments?.length ?? 0) === 0 &&
  (["/compact", "/logout"].includes(message.text.trim().toLowerCase()) ||
    parseGoalCommand(message) !== null);

/** Why a message cannot be asked for a result under this schema, or null when it can. */
export const outputRequestProblem = (
  schema: OutputSchema,
  message: { readonly text: string; readonly attachments?: ReadonlyArray<unknown> | undefined },
): string | null =>
  isProviderCommand(message)
    ? "A command cannot be asked for a result. Ask for it in a message."
    : outputSchemaProblem(schema);

/** Appended to the turn's prompt: the agent learns the shape and how to hand the result back. */
export const outputInstructions = (schema: OutputSchema): string =>
  [
    "A program reads the result of this turn, not a person.",
    "When the work is done, call the `threads_submitOutput` tool once with `json` set to JSON text matching this JSON Schema:",
    JSON.stringify(schema),
    "If you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.",
  ].join("\n");

/** Why a submission was turned down. What did not fit is in `cause`, never in the problem. */
export interface OutputRejection {
  readonly problem: string;
  readonly cause?: unknown;
}

/** The rejection as told to whoever wrote the value: the problem, then what in it did not fit. */
export const rejectionText = (rejection: OutputRejection): string => {
  if (!(rejection.cause instanceof Error)) return rejection.problem;
  const { message } = rejection.cause;
  return `${rejection.problem}\n${message.slice(0, splitsSurrogatePair(message, 2000) ? 1999 : 2000)}`;
};

/**
 * Checks what an agent submitted against the schema its run declared. The value is kept as
 * submitted. A schema that closes its object turns down keys it does not name; an open one keeps
 * them.
 */
export const checkOutput = Effect.fn("runOutput.checkOutput")(function* (
  schema: OutputSchema,
  json: string,
) {
  const parsed = Result.try(() => JSON.parse(json) as Schema.Json);
  if (Result.isFailure(parsed)) {
    return Result.fail<OutputRejection>({ problem: "`json` is not valid JSON text." });
  }
  const compiled = compile(schema);
  if (Result.isFailure(compiled)) {
    return Result.fail<OutputRejection>({ problem: unusable(compiled.failure) });
  }
  const outputSchema = compiled.success;
  const decoded = yield* Effect.suspend(() =>
    Schema.decodeEffect(outputSchema)(parsed.success, {
      errors: "all",
      onExcessProperty: "error",
    }),
  ).pipe(
    Effect.result,
    Effect.catchDefect(() => Effect.succeed(undefined)),
  );
  if (decoded === undefined) {
    return Result.fail<OutputRejection>({
      problem: "The output schema could not check this result: it refers back to itself without end.",
    });
  }
  return Result.isFailure(decoded)
    ? Result.fail<OutputRejection>({
        problem: "The result does not match the schema.",
        cause: decoded.failure,
      })
    : Result.succeed(parsed.success);
});
