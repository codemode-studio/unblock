import {
  type SecretsNotDeclared,
  SecretField,
  type SettingControl,
  type SettingDescriptor,
  type SettingField,
  SettingId,
  SettingInvalid,
  type SettingLayer,
  type SettingNotAllowed,
  type SettingNotFound,
  type SettingOption,
  type SettingScope,
  type SettingsEvent,
  SettingsPageDescriptor,
  SettingsPageId,
  SettingsSectionDescriptor,
  type SettingsSectionSearchTerm,
  type SettingState,
  type SettingsUiSnapshot,
  type SettingsUnavailable,
  type SettingSummary,
  SettingUi,
} from "@unblock/contracts/setting";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as EffectStream from "effect/Stream";

import { ExtensionContext } from "./extension-context.ts";
import * as ExtensionPoint from "./extension-point.ts";
import * as I18n from "./i18n.ts";
import { jsonSchema } from "./json-schema.ts";
import type { Sequenced } from "./stream.ts";

export interface SettingOptionInput {
  readonly value: SettingOption["value"];
  readonly label?: string | undefined;
  readonly labelKey?: string | undefined;
  readonly warning?: boolean | undefined;
}

export interface SettingFieldInput {
  readonly key: string;
  readonly label?: string | undefined;
  readonly labelKey?: string | undefined;
  readonly type: SettingField["type"];
  readonly placeholder?: string | undefined;
  readonly placeholderKey?: string | undefined;
  readonly mono?: boolean | undefined;
  readonly required?: boolean | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly toggle?: boolean | undefined;
  readonly sensitive?: boolean | undefined;
  readonly sensitiveLabel?: string | undefined;
  readonly sensitiveLabelKey?: string | undefined;
}

export interface SettingUiInput {
  readonly page?: string | undefined;
  readonly section?: string | undefined;
  readonly sectionKey?: string | undefined;
  readonly sectionOrder?: number | undefined;
  readonly order?: number | undefined;
  readonly scopes?: ReadonlyArray<SettingScope> | undefined;
  readonly label?: string | undefined;
  readonly labelKey?: string | undefined;
  readonly hint?: string | undefined;
  readonly hintKey?: string | undefined;
  readonly searchTitle?: string | undefined;
  readonly searchTitleKey?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly placeholderKey?: string | undefined;
  readonly emptyLabel?: string | undefined;
  readonly emptyLabelKey?: string | undefined;
  readonly countKey?: string | undefined;
  readonly countOne?: string | undefined;
  readonly countOther?: string | undefined;
  readonly control?: SettingControl | undefined;
  /** The switch whose row holds this control, shown while that switch is on. */
  readonly beside?: string | undefined;
  readonly mono?: boolean | undefined;
  readonly options?: ReadonlyArray<SettingOptionInput> | undefined;
  readonly allowCustom?: "integer" | "number" | "string" | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly unit?: "seconds" | "days" | undefined;
  readonly zeroLabel?: string | undefined;
  readonly zeroLabelKey?: string | undefined;
  readonly fields?: ReadonlyArray<SettingFieldInput> | undefined;
  readonly summary?: SettingSummary | undefined;
  readonly sensitive?: boolean | undefined;
  readonly sensitiveLabel?: string | undefined;
  readonly sensitiveLabelKey?: string | undefined;
  readonly hidden?: boolean | undefined;
  /** Its default can change by itself, so choosing the value it has now is saved like any other. */
  readonly defaultChanges?: boolean | undefined;
}

export interface SettingsPageInput {
  readonly id: string;
  readonly title?: string | undefined;
  readonly titleKey?: string | undefined;
  readonly icon?: string | undefined;
  readonly navGroup?: string | undefined;
  readonly navGroupKey?: string | undefined;
  readonly order?: number | undefined;
  readonly scopes?: ReadonlyArray<SettingScope> | undefined;
  readonly view?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
}

export interface SettingsSectionSearchTermInput {
  readonly title?: string | undefined;
  readonly titleKey?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
}

export interface SettingsSectionInput {
  readonly id: string;
  readonly page: string;
  readonly title?: string | undefined;
  readonly titleKey?: string | undefined;
  readonly description?: string | undefined;
  readonly descriptionKey?: string | undefined;
  readonly sectionOrder?: number | undefined;
  readonly order?: number | undefined;
  readonly scopes?: ReadonlyArray<SettingScope> | undefined;
  readonly view: string;
  readonly settings?: ReadonlyArray<string> | undefined;
  readonly searchTerms?: ReadonlyArray<SettingsSectionSearchTermInput> | undefined;
  readonly props?: Readonly<Record<string, unknown>> | undefined;
}

export interface Setting<A> {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly schema: Schema.Codec<A, unknown>;
  readonly default: A;
  /**
   * A value saved for this setting may go to the person's other computers. Without it, it never
   * leaves this one. It is sent and shown as it is, so the setting must have no place for a secret.
   * Refused on a setting with secrets or with `machine` among its scopes.
   */
  readonly sync?: boolean | undefined;
  /**
   * For a record whose extension reads both layers and lets the space's keys win one by one. The
   * layers become one when a single space is left, and the keys only one of them has are all kept.
   */
  readonly mergesKeys?: boolean | undefined;
  readonly ui?: SettingUiInput | undefined;
}

export interface Implementation {
  /** Checks a JSON value against the setting's Schema and returns it in its stored form. */
  readonly normalize: (value: unknown) => Effect.Effect<unknown, SettingInvalid>;
  readonly mergesKeys?: boolean | undefined;
}

export const point = ExtensionPoint.make<SettingDescriptor, Implementation>("setting");
export const pagePoint = ExtensionPoint.make<SettingsPageDescriptor, {}>("settings/page");
export const sectionPoint = ExtensionPoint.make<SettingsSectionDescriptor, {}>("settings/section");

const SECRET = "unblock/secret";

/** A field whose value is a secret: stored apart from the settings file and never shown. */
export const Secret = Schema.String.annotate({ [SECRET]: true });

const isSecret = (ast: SchemaAST.AST) =>
  ast.annotations?.[SECRET] === true || SchemaAST.resolve(ast)?.[SECRET] === true;

/**
 * The nodes directly under `ast`, found in every field it holds rather than
 * by kind, so a kind the walk was not written for cannot hide a secret.
 */
const childrenOf = (ast: SchemaAST.AST) => {
  const children: Array<SchemaAST.AST> = SchemaAST.isSuspend(ast) ? [ast.thunk()] : [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (SchemaAST.isAST(value)) children.push(value);
    else if (typeof value === "object" && value !== null && !seen.has(value)) {
      seen.add(value);
      for (const field of Object.values(value)) visit(field);
    }
  };
  for (const [key, value] of Object.entries(ast)) {
    if (key !== "annotations") visit(value);
  }
  return children;
};

const containsSecret = (ast: SchemaAST.AST, seen = new Set<SchemaAST.AST>()): boolean => {
  if (seen.has(ast)) return false;
  seen.add(ast);
  return isSecret(ast) || childrenOf(ast).some((child) => containsSecret(child, seen));
};

const isPlainSecret = (ast: SchemaAST.AST) => isSecret(ast) && ast.encoding === undefined;

/** A secret, optionally null or missing. */
const isSecretField = (ast: SchemaAST.AST): boolean =>
  isPlainSecret(ast) ||
  (SchemaAST.isUnion(ast) &&
    ast.encoding === undefined &&
    ast.types.some(isSecretField) &&
    ast.types.every(
      (member) =>
        isSecretField(member) || SchemaAST.isNull(member) || SchemaAST.isUndefined(member),
    ));

const isSecretName = Schema.is(SecretField);

const notKeptApart =
  "a secret must be a field of the setting's struct, itself a Setting.Secret that may be optional or null";

/** The struct fields whose values are secrets, or why the kernel could not keep one apart. */
const secretFields = (schema: Schema.Top): ReadonlyArray<string> | { readonly problem: string } => {
  const { ast } = schema;
  if (!containsSecret(ast)) return [];
  if (!SchemaAST.isObjects(ast) || ast.encoding !== undefined) return { problem: notKeptApart };
  if (ast.indexSignatures.some((index) => containsSecret(index.type))) {
    return { problem: notKeptApart };
  }
  const names: Array<string> = [];
  for (const field of ast.propertySignatures) {
    if (isSecretField(field.type)) {
      if (!isSecretName(field.name)) {
        return {
          problem: `the secret field ${String(field.name)} must be a plain name such as token`,
        };
      }
      names.push(field.name);
    } else if (containsSecret(field.type)) {
      return { problem: notKeptApart };
    }
  }
  return names;
};

const withoutSecrets = (value: unknown, secrets: ReadonlyArray<string>) => {
  if (secrets.length === 0 || !Predicate.isObject(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const field of secrets) delete copy[field];
  return copy;
};

/**
 * Every client and extension reaches settings through this service. Values
 * are JSON in their stored form, and a secret shows as "stored".
 */
export class Settings extends Context.Service<
  Settings,
  {
    readonly list: Effect.Effect<ReadonlyArray<SettingState>, SettingsUnavailable>;
    readonly ui: Effect.Effect<SettingsUiSnapshot, SettingsUnavailable>;
    /** Every setting once for each layer, as that layer alone has it, from one read of the files. */
    readonly layered: Effect.Effect<
      ReadonlyArray<{ readonly layer: SettingLayer; readonly state: SettingState }>,
      SettingsUnavailable
    >;
    /**
     * The setting as it is in force. With `layer`, as that layer alone has it: its saved value,
     * or the default with `layer` "default" when it saves none.
     */
    readonly inspect: (
      id: string,
      layer?: SettingLayer,
    ) => Effect.Effect<SettingState, SettingNotFound | SettingNotAllowed | SettingsUnavailable>;
    readonly set: (
      id: string,
      value: unknown,
      layer: SettingLayer,
    ) => Effect.Effect<
      SettingState,
      SettingNotFound | SettingNotAllowed | SettingInvalid | SettingsUnavailable
    >;
    /** Atomically edit one key of a non-secret record. Undefined removes the key and resets an empty layer. */
    readonly setEntry: (
      id: string,
      layer: SettingLayer,
      key: string,
      value: unknown,
    ) => Effect.Effect<
      SettingState,
      SettingNotFound | SettingNotAllowed | SettingInvalid | SettingsUnavailable
    >;
    readonly reset: (
      id: string,
      layer: SettingLayer,
    ) => Effect.Effect<SettingState, SettingNotFound | SettingNotAllowed | SettingsUnavailable>;
    /**
     * Saves `value` only while the layer still saves `expected`, undefined being nothing saved.
     * Answers "changed" when it saves something else, and "unreadable" when this version would
     * refuse `value` or drop a part of it.
     */
    readonly replace: (
      id: string,
      layer: SettingLayer,
      expected: unknown,
      value: unknown,
    ) => Effect.Effect<
      "saved" | "changed" | "unreadable",
      SettingNotFound | SettingNotAllowed | SettingInvalid | SettingsUnavailable
    >;
    /**
     * Every setting, then each change. Resuming after the latest sequence sends
     * only what is new; after any other, a fresh snapshot first.
     */
    readonly changes: (
      after: number | undefined,
    ) => EffectStream.Stream<Sequenced<SettingsEvent>, SettingsUnavailable>;
    /**
     * The saved value with its secrets in place, for the extension that
     * declares the setting. A secret with nothing stored is left out.
     */
    readonly read: (
      id: string,
    ) => Effect.Effect<
      unknown,
      SettingNotFound | SettingNotAllowed | SecretsNotDeclared | SettingsUnavailable
    >;
  }
>()("unblock/sdk/Settings") {}

export class SettingNotRegistered extends Schema.TaggedError<SettingNotRegistered>()(
  "SettingNotRegistered",
  { id: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Cannot register ${this.id}: ${this.reason}`;
  }
}

export const make = <A>(id: string, options: Omit<Setting<A>, "id">): Setting<A> => ({
  id,
  ...options,
});

const resolveText = (
  locales: ExtensionContext["Service"]["locales"],
  key: string | undefined,
  literal: string | undefined,
): string | undefined => {
  if (key !== undefined) return I18n.format(locales, key, { fallback: literal });
  return literal;
};

const resolveUi = (
  locales: ExtensionContext["Service"]["locales"],
  input: SettingUiInput,
): Record<string, unknown> => {
  const section = resolveText(locales, input.sectionKey, input.section);
  const label = resolveText(locales, input.labelKey, input.label);
  const hint = resolveText(locales, input.hintKey, input.hint);
  const searchTitle = resolveText(locales, input.searchTitleKey, input.searchTitle);
  const placeholder = resolveText(locales, input.placeholderKey, input.placeholder);
  const emptyLabel = resolveText(locales, input.emptyLabelKey, input.emptyLabel);
  const zeroLabel = resolveText(locales, input.zeroLabelKey, input.zeroLabel);
  const sensitiveLabel = resolveText(locales, input.sensitiveLabelKey, input.sensitiveLabel);
  const countOne =
    input.countKey !== undefined
      ? (I18n.lookup(locales, `${input.countKey}.one`) ?? input.countOne)
      : input.countOne;
  const countOther =
    input.countKey !== undefined
      ? (I18n.lookup(locales, `${input.countKey}.other`) ?? input.countOther)
      : input.countOther;
  const options = input.options?.map((opt) => ({
    value: opt.value,
    label: resolveText(locales, opt.labelKey, opt.label) ?? String(opt.value),
    ...(opt.warning === undefined ? {} : { warning: opt.warning }),
  }));
  const fields = input.fields?.map((field) => {
    const fieldLabel = resolveText(locales, field.labelKey, field.label) ?? field.key;
    const fieldPlaceholder = resolveText(locales, field.placeholderKey, field.placeholder);
    const fieldSensitiveLabel = resolveText(locales, field.sensitiveLabelKey, field.sensitiveLabel);
    return {
      key: field.key,
      label: fieldLabel,
      type: field.type,
      ...(fieldPlaceholder === undefined ? {} : { placeholder: fieldPlaceholder }),
      ...(field.mono === undefined ? {} : { mono: field.mono }),
      ...(field.required === undefined ? {} : { required: field.required }),
      ...(field.min === undefined ? {} : { min: field.min }),
      ...(field.max === undefined ? {} : { max: field.max }),
      ...(field.toggle === undefined ? {} : { toggle: field.toggle }),
      ...(field.sensitive === undefined ? {} : { sensitive: field.sensitive }),
      ...(fieldSensitiveLabel === undefined ? {} : { sensitiveLabel: fieldSensitiveLabel }),
    };
  });
  return {
    ...(input.page === undefined ? {} : { page: input.page }),
    ...(section === undefined ? {} : { section }),
    ...(input.sectionOrder === undefined ? {} : { sectionOrder: input.sectionOrder }),
    ...(input.order === undefined ? {} : { order: input.order }),
    ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
    ...(label === undefined ? {} : { label }),
    ...(hint === undefined ? {} : { hint }),
    ...(searchTitle === undefined ? {} : { searchTitle }),
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(emptyLabel === undefined ? {} : { emptyLabel }),
    ...(countOne === undefined ? {} : { countOne }),
    ...(countOther === undefined ? {} : { countOther }),
    ...(input.control === undefined ? {} : { control: input.control }),
    ...(input.beside === undefined ? {} : { beside: SettingId.make(input.beside) }),
    ...(input.mono === undefined ? {} : { mono: input.mono }),
    ...(options === undefined ? {} : { options }),
    ...(input.allowCustom === undefined ? {} : { allowCustom: input.allowCustom }),
    ...(input.min === undefined ? {} : { min: input.min }),
    ...(input.max === undefined ? {} : { max: input.max }),
    ...(input.unit === undefined ? {} : { unit: input.unit }),
    ...(zeroLabel === undefined ? {} : { zeroLabel }),
    ...(fields === undefined ? {} : { fields }),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.sensitive === undefined ? {} : { sensitive: input.sensitive }),
    ...(sensitiveLabel === undefined ? {} : { sensitiveLabel }),
    ...(input.hidden === undefined ? {} : { hidden: input.hidden }),
    ...(input.defaultChanges === undefined ? {} : { defaultChanges: input.defaultChanges }),
  };
};

export const declare = Effect.fnUntraced(function* <A>(
  setting: Setting<A>,
  uiOverride?: SettingUiInput,
) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new SettingNotRegistered({ id: setting.id, reason });

  if (!setting.id.startsWith(`${extension.id}.`)) {
    return yield* notRegistered(`its id must start with "${extension.id}."`);
  }
  const id = yield* Schema.decodeUnknownEffect(SettingId)(setting.id).pipe(
    Effect.mapError(() => notRegistered("its id must look like extension.name")),
  );
  const existing = yield* ExtensionPoint.descriptors(point);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a setting with this id is already registered");
  }

  const json = Schema.toCodecJson(setting.schema);
  const decode = Schema.decodeUnknownEffect(json);
  const encode = Schema.encodeUnknownEffect(json);
  const secrets = secretFields(setting.schema);
  if ("problem" in secrets) return yield* notRegistered(secrets.problem);
  const defaultValue = yield* encode(setting.default).pipe(
    Effect.mapError((error) => notRegistered(`its default is invalid: ${error.message}`)),
  );

  const mergedUi =
    setting.ui === undefined && uiOverride === undefined
      ? undefined
      : { ...setting.ui, ...uiOverride };
  let ui: SettingUi | undefined;
  if (mergedUi !== undefined) {
    ui = yield* Schema.decodeUnknownEffect(SettingUi)(resolveUi(extension.locales, mergedUi)).pipe(
      Effect.mapError((error) => notRegistered(`its ui metadata is invalid: ${error.message}`)),
    );
    if (ui.options !== undefined) {
      for (const option of ui.options) {
        yield* decode(option.value).pipe(
          Effect.mapError((error) =>
            notRegistered(`ui option ${JSON.stringify(option.value)} is invalid: ${error.message}`),
          ),
        );
      }
    }
  }

  if (setting.sync === true && (secrets.length > 0 || ui?.scopes?.includes("machine"))) {
    return yield* notRegistered("a setting with secrets or for one machine can't sync");
  }

  yield* ExtensionPoint.contribute(point, {
    descriptor: {
      id,
      extensionId: extension.id,
      title: setting.title,
      ...(setting.description === undefined ? {} : { description: setting.description }),
      schema: jsonSchema(setting.schema),
      default: withoutSecrets(defaultValue, secrets),
      secrets,
      ...(setting.sync === true ? { sync: true } : {}),
      ...(ui === undefined ? {} : { ui }),
    },
    implementation: {
      mergesKeys: setting.mergesKeys,
      normalize: (value) =>
        decode(value).pipe(
          Effect.flatMap(encode),
          Effect.mapError((error) => new SettingInvalid({ id, issue: error.message })),
        ),
    },
  });
});

export const declarePage = Effect.fnUntraced(function* (page: SettingsPageInput) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new SettingNotRegistered({ id: page.id, reason });

  const id = yield* Schema.decodeUnknownEffect(SettingsPageId)(page.id).pipe(
    Effect.mapError(() => notRegistered("its page id must be kebab-case")),
  );
  const existing = yield* ExtensionPoint.descriptors(pagePoint);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a settings page with this id is already registered");
  }
  const title = resolveText(extension.locales, page.titleKey, page.title);
  if (title === undefined || title.trim() === "") {
    return yield* notRegistered("a settings page must have a title or titleKey");
  }
  const navGroup = resolveText(extension.locales, page.navGroupKey, page.navGroup);
  const descriptor = yield* Schema.decodeUnknownEffect(SettingsPageDescriptor)({
    id,
    extensionId: extension.id,
    title,
    ...(page.icon === undefined ? {} : { icon: page.icon }),
    ...(navGroup === undefined ? {} : { navGroup }),
    ...(page.order === undefined ? {} : { order: page.order }),
    ...(page.scopes === undefined ? {} : { scopes: page.scopes }),
    ...(page.view === undefined ? {} : { view: page.view }),
    ...(page.keywords === undefined ? {} : { keywords: page.keywords }),
  }).pipe(Effect.mapError((error) => notRegistered(`its descriptor is invalid: ${error.message}`)));

  yield* ExtensionPoint.contribute(pagePoint, { descriptor, implementation: {} });
});

export const declareSection = Effect.fnUntraced(function* (section: SettingsSectionInput) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new SettingNotRegistered({ id: section.id, reason });

  if (!section.id.startsWith(`${extension.id}.`)) {
    return yield* notRegistered(`its id must start with "${extension.id}."`);
  }
  const id = yield* Schema.decodeUnknownEffect(SettingId)(section.id).pipe(
    Effect.mapError(() => notRegistered("its id must look like extension.name")),
  );
  const page = yield* Schema.decodeUnknownEffect(SettingsPageId)(section.page).pipe(
    Effect.mapError(() => notRegistered("its target page must be kebab-case")),
  );
  const existing = yield* ExtensionPoint.descriptors(sectionPoint);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a settings section with this id is already registered");
  }
  const title = resolveText(extension.locales, section.titleKey, section.title);
  if (title === undefined || title.trim() === "") {
    return yield* notRegistered("a settings section must have a title or titleKey");
  }
  const description = resolveText(extension.locales, section.descriptionKey, section.description);
  const searchTerms: ReadonlyArray<SettingsSectionSearchTerm> | undefined =
    section.searchTerms?.map((term) => ({
      title: resolveText(extension.locales, term.titleKey, term.title) ?? title,
      ...(term.keywords === undefined ? {} : { keywords: term.keywords }),
    }));
  const descriptor = yield* Schema.decodeUnknownEffect(SettingsSectionDescriptor)({
    id,
    extensionId: extension.id,
    page,
    title,
    ...(description === undefined ? {} : { description }),
    ...(section.sectionOrder === undefined ? {} : { sectionOrder: section.sectionOrder }),
    ...(section.order === undefined ? {} : { order: section.order }),
    ...(section.scopes === undefined ? {} : { scopes: section.scopes }),
    view: section.view,
    ...(section.settings === undefined ? {} : { settings: section.settings }),
    ...(searchTerms === undefined ? {} : { searchTerms }),
    ...(section.props === undefined ? {} : { props: section.props }),
  }).pipe(Effect.mapError((error) => notRegistered(`its descriptor is invalid: ${error.message}`)));

  yield* ExtensionPoint.contribute(sectionPoint, { descriptor, implementation: {} });
});

/**
 * The current value of a setting, its secrets included when the caller may
 * read them. A secret with nothing stored takes its value from the default.
 */
export const get = <A>(setting: Setting<A>) =>
  Effect.gen(function* () {
    const json = Schema.toCodecJson(setting.schema);
    const invalid = (error: { readonly message: string }) =>
      new SettingInvalid({ id: setting.id, issue: error.message });
    const stored = yield* Settings.use((settings) => settings.read(setting.id));
    const secrets = secretFields(setting.schema);
    let value = stored;
    if (!("problem" in secrets) && secrets.length > 0 && Predicate.isObject(stored)) {
      const fallback = yield* Effect.mapError(
        Schema.encodeUnknownEffect(json)(setting.default),
        invalid,
      );
      const filled: Record<string, unknown> = { ...stored };
      for (const field of secrets) {
        if (!Object.hasOwn(filled, field) && Predicate.hasProperty(fallback, field)) {
          filled[field] = fallback[field];
        }
      }
      value = filled;
    }
    return yield* Effect.mapError(Schema.decodeUnknownEffect(json)(value), invalid);
  });

export const list = Settings.use((settings) => settings.list);

export const ui = Settings.use((settings) => settings.ui);

export const inspect = (id: string, layer?: SettingLayer) =>
  Settings.use((settings) => settings.inspect(id, layer));

export const set = (id: string, value: unknown, layer: SettingLayer) =>
  Settings.use((settings) => settings.set(id, value, layer));

export const reset = (id: string, layer: SettingLayer) =>
  Settings.use((settings) => settings.reset(id, layer));

export const changes = (after?: number) => Settings.useSync((settings) => settings.changes(after));
