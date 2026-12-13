import {
  type SecretsNotDeclared,
  SecretField,
  type SettingDescriptor,
  SettingId,
  SettingInvalid,
  type SettingLayer,
  type SettingNotAllowed,
  type SettingNotFound,
  type SettingsEvent,
  type SettingState,
  type SettingsUnavailable,
} from "@unblock/contracts/setting";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as EffectStream from "effect/Stream";

import { ExtensionContext } from "./extension-context.ts";
import * as ExtensionPoint from "./extension-point.ts";
import { jsonSchema } from "./json-schema.ts";
import type { Sequenced } from "./stream.ts";

export interface Setting<A> {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly schema: Schema.Codec<A, unknown>;
  readonly default: A;
}

export interface Implementation {
  /** Checks a JSON value against the setting's Schema and returns it in its stored form. */
  readonly normalize: (value: unknown) => Effect.Effect<unknown, SettingInvalid>;
}

export const point = ExtensionPoint.make<SettingDescriptor, Implementation>("setting");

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
    readonly inspect: (
      id: string,
    ) => Effect.Effect<SettingState, SettingNotFound | SettingNotAllowed | SettingsUnavailable>;
    readonly set: (
      id: string,
      value: unknown,
      layer: SettingLayer,
    ) => Effect.Effect<
      SettingState,
      SettingNotFound | SettingNotAllowed | SettingInvalid | SettingsUnavailable
    >;
    readonly reset: (
      id: string,
      layer: SettingLayer,
    ) => Effect.Effect<SettingState, SettingNotFound | SettingNotAllowed | SettingsUnavailable>;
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

export const declare = Effect.fnUntraced(function* <A>(setting: Setting<A>) {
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

  yield* ExtensionPoint.contribute(point, {
    descriptor: {
      id,
      extensionId: extension.id,
      title: setting.title,
      ...(setting.description === undefined ? {} : { description: setting.description }),
      schema: jsonSchema(setting.schema),
      default: withoutSecrets(defaultValue, secrets),
      secrets,
    },
    implementation: {
      normalize: (value) =>
        decode(value).pipe(
          Effect.flatMap(encode),
          Effect.mapError((error) => new SettingInvalid({ id, issue: error.message })),
        ),
    },
  });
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

export const inspect = (id: string) => Settings.use((settings) => settings.inspect(id));

export const set = (id: string, value: unknown, layer: SettingLayer) =>
  Settings.use((settings) => settings.set(id, value, layer));

export const reset = (id: string, layer: SettingLayer) =>
  Settings.use((settings) => settings.reset(id, layer));

export const changes = (after?: number) => Settings.useSync((settings) => settings.changes(after));
