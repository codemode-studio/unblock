import * as Schema from "effect/Schema";

import { ExtensionId } from "./extension.ts";

export const SettingId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("SettingId"),
);
export type SettingId = typeof SettingId.Type;

/** Where a value is saved, broadest first. The narrowest layer that has a value wins. */
export const SettingLayer = Schema.Literals(["user", "space"]);
export type SettingLayer = typeof SettingLayer.Type;

/** What a client sees in place of a secret's value. */
export const STORED = "stored";

/** A secret field's name, which also names the file its value is kept in. */
export const SecretField = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)),
);

export const SettingDescriptor = Schema.Struct({
  id: SettingId,
  extensionId: ExtensionId,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  schema: Schema.Unknown,
  default: Schema.Unknown,
  /** The fields whose values are secrets. */
  secrets: Schema.Array(SecretField),
});
export type SettingDescriptor = typeof SettingDescriptor.Type;

export const SettingState = Schema.Struct({
  ...SettingDescriptor.fields,
  value: Schema.Unknown,
  layer: Schema.Union([SettingLayer, Schema.Literal("default")]),
  /** Why a saved value was ignored, when one was. */
  issue: Schema.optional(Schema.String),
});
export type SettingState = typeof SettingState.Type;

/** What a settings stream sends: every setting once, then each change. */
export const SettingsEvent = Schema.Union([
  Schema.TaggedStruct("Snapshot", { settings: Schema.Array(SettingState) }),
  Schema.TaggedStruct("Changed", { setting: SettingState }),
]);
export type SettingsEvent = typeof SettingsEvent.Type;

export class SettingNotFound extends Schema.TaggedError<SettingNotFound>()("SettingNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No setting named ${this.id}.`;
  }
}

export class SettingInvalid extends Schema.TaggedError<SettingInvalid>()("SettingInvalid", {
  id: Schema.String,
  issue: Schema.String,
}) {
  override get message() {
    return `That value for ${this.id} is invalid: ${this.issue}`;
  }
}

export class SettingsUnavailable extends Schema.TaggedError<SettingsUnavailable>()(
  "SettingsUnavailable",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

export class SecretsNotDeclared extends Schema.TaggedError<SecretsNotDeclared>()(
  "SecretsNotDeclared",
  { id: Schema.String },
) {
  override get message() {
    return `${this.id} holds a secret. Only the extension that declares it can read it, and only with "capabilities": ["secrets"] in its extension.json.`;
  }
}

export class SettingNotAllowed extends Schema.TaggedError<SettingNotAllowed>()(
  "SettingNotAllowed",
  { id: Schema.String },
) {
  override get message() {
    return `${this.id} belongs to another extension. Reaching other extensions' settings takes "capabilities": ["settings"] in extension.json.`;
  }
}

export const SettingError = Schema.Union([
  SettingNotFound,
  SettingNotAllowed,
  SettingInvalid,
  SettingsUnavailable,
  SecretsNotDeclared,
]);
export type SettingError = typeof SettingError.Type;
