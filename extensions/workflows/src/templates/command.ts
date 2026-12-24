import * as Workflow from "@unblock/extension-workflows/workflow";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Runs one of Unblock's commands and gives `answer`, the part of its result that is needed. */
export const run = <A>(command: string, input: object, answer: Schema.Codec<A, unknown>) =>
  Workflow.call(command, input).pipe(
    Effect.mapError((error) => new Error(error.message.replace(`${command} failed: `, ""))),
    Effect.flatMap(Schema.decodeUnknownEffect(answer)),
  );
