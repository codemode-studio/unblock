import * as Schema from "effect/Schema";

export const AccessLevel = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AccessLevel = typeof AccessLevel.Type;

export const CallerKind = Schema.Literals([
  "person",
  "agent",
  "extension",
  "automation",
  "bot",
  "kernel",
]);
export type CallerKind = typeof CallerKind.Type;

export const Caller = Schema.Struct({
  level: AccessLevel,
  who: Schema.optional(CallerKind),
  space: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  machine: Schema.optional(Schema.String),
});
export type Caller = typeof Caller.Type;
