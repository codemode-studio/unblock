// Stand-in for T3 Code's packages/effect-acp/src/errors.ts at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Upstream's errors.ts imports the 10,000-line generated ACP schema, so only AcpRequestError's shape is here until an ACP adapter brings the real package.

import * as Schema from "effect/Schema";

export const AcpRequestId = Schema.Union([Schema.String, Schema.Number]);
export type AcpRequestId = typeof AcpRequestId.Type;

export class AcpRequestError extends Schema.TaggedError<AcpRequestError>()("AcpRequestError", {
  code: Schema.Number,
  errorMessage: Schema.String,
  data: Schema.optional(Schema.Unknown),
  method: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(AcpRequestId),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return this.errorMessage;
  }
}
