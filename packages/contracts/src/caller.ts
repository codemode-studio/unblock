import * as Schema from "effect/Schema";

import { DeviceId } from "./key.ts";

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
  /** The machine the work runs on. */
  machine: Schema.optional(Schema.String),
  /** The paired device a remote connection proved it is. */
  device: Schema.optional(DeviceId),
});
export type Caller = typeof Caller.Type;
