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

/** Scopes a setting or Settings UI contribution applies to. */
export const SettingScope = Schema.Literals(["user", "space", "project", "machine"]);
export type SettingScope = typeof SettingScope.Type;

export const SettingControl = Schema.Literals([
  "auto",
  "switch",
  "segmented",
  "select",
  "sound",
  "text",
  "integer",
  "number",
  "string-list",
  "string-record",
  "fields",
  "json",
]);
export type SettingControl = typeof SettingControl.Type;

export const SettingOption = Schema.Struct({
  value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
  label: Schema.String,
  warning: Schema.optional(Schema.Boolean),
});
export type SettingOption = typeof SettingOption.Type;

export const SettingField = Schema.Struct({
  key: Schema.NonEmptyString,
  label: Schema.String,
  type: Schema.Literals(["string", "integer", "boolean"]),
  placeholder: Schema.optional(Schema.String),
  mono: Schema.optional(Schema.Boolean),
  required: Schema.optional(Schema.Boolean),
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  toggle: Schema.optional(Schema.Boolean),
  sensitive: Schema.optional(Schema.Boolean),
  sensitiveLabel: Schema.optional(Schema.String),
});
export type SettingField = typeof SettingField.Type;

export const SettingSummary = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("template"),
    template: Schema.NonEmptyString,
  }),
  Schema.Struct({
    mode: Schema.Literal("pair"),
    keys: Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]),
    titleCase: Schema.optional(Schema.Boolean),
  }),
]);
export type SettingSummary = typeof SettingSummary.Type;

export const SettingsPageId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  Schema.brand("SettingsPageId"),
);
export type SettingsPageId = typeof SettingsPageId.Type;

export const SettingUi = Schema.Struct({
  page: Schema.optional(SettingsPageId),
  section: Schema.optional(Schema.NonEmptyString),
  sectionOrder: Schema.optional(Schema.Number),
  order: Schema.optional(Schema.Number),
  scopes: Schema.optional(Schema.Array(SettingScope)),
  label: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
  searchTitle: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  emptyLabel: Schema.optional(Schema.String),
  countOne: Schema.optional(Schema.String),
  countOther: Schema.optional(Schema.String),
  control: Schema.optional(SettingControl),
  /** The switch whose row holds this control, shown while that switch is on. */
  beside: Schema.optional(SettingId),
  mono: Schema.optional(Schema.Boolean),
  options: Schema.optional(Schema.Array(SettingOption)),
  allowCustom: Schema.optional(Schema.Literals(["integer", "number", "string"])),
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  unit: Schema.optional(Schema.Literals(["seconds", "days"])),
  zeroLabel: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(SettingField)),
  summary: Schema.optional(SettingSummary),
  sensitive: Schema.optional(Schema.Boolean),
  sensitiveLabel: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean),
  /** Its default can change by itself, so choosing the value it has now is saved like any other. */
  defaultChanges: Schema.optional(Schema.Boolean),
});
export type SettingUi = typeof SettingUi.Type;

export const SettingsPageDescriptor = Schema.Struct({
  id: SettingsPageId,
  extensionId: ExtensionId,
  title: Schema.String,
  icon: Schema.optional(Schema.String),
  navGroup: Schema.optional(Schema.String),
  order: Schema.optional(Schema.Number),
  scopes: Schema.optional(Schema.Array(SettingScope)),
  view: Schema.optional(Schema.NonEmptyString),
  keywords: Schema.optional(Schema.Array(Schema.String)),
});
export type SettingsPageDescriptor = typeof SettingsPageDescriptor.Type;

export const SettingsSectionSearchTerm = Schema.Struct({
  title: Schema.String,
  keywords: Schema.optional(Schema.Array(Schema.String)),
});
export type SettingsSectionSearchTerm = typeof SettingsSectionSearchTerm.Type;

export const SettingsSectionDescriptor = Schema.Struct({
  id: SettingId,
  extensionId: ExtensionId,
  page: SettingsPageId,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  sectionOrder: Schema.optional(Schema.Number),
  order: Schema.optional(Schema.Number),
  scopes: Schema.optional(Schema.Array(SettingScope)),
  view: Schema.NonEmptyString,
  settings: Schema.optional(Schema.Array(SettingId)),
  searchTerms: Schema.optional(Schema.Array(SettingsSectionSearchTerm)),
  props: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type SettingsSectionDescriptor = typeof SettingsSectionDescriptor.Type;

export const SettingsUiSnapshot = Schema.Struct({
  pages: Schema.Array(SettingsPageDescriptor),
  sections: Schema.Array(SettingsSectionDescriptor),
});
export type SettingsUiSnapshot = typeof SettingsUiSnapshot.Type;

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
  /** Whether a saved value may go to the person's other computers. */
  sync: Schema.optional(Schema.Boolean),
  /** Optional declarative UI presentation metadata owned by the declaring extension. */
  ui: Schema.optional(SettingUi),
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
  Schema.TaggedStruct("Snapshot", {
    settings: Schema.Array(SettingState),
    pages: Schema.optional(Schema.Array(SettingsPageDescriptor)),
    sections: Schema.optional(Schema.Array(SettingsSectionDescriptor)),
  }),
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
